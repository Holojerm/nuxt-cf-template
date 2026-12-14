// Entitlement writes — the money-critical half of billing.
//
// Every function here takes the Drizzle client as its first argument instead
// of reaching for the auto-imported `db`. That's deliberate: it lets the
// workerd vitest suite (layers/billing/test/entitlements.test.ts) drive this logic against a
// real D1 binding without booting Nitro, so refunds, stacking, and idempotency
// are covered by tests rather than by hope.
//
// Two entitlement shapes share the table, told apart by the Stripe ref stored
// in `billing_ref`:
//   - `sub_…` — auto-renewing subscription; Stripe's subscription status is the
//     source of truth.
//   - `pi_…` — one-time pass, keyed on its PaymentIntent; no lifecycle events
//     ever fire for it, so it grants access only while current_period_end is in
//     the future.

import { and, desc, eq, gt, inArray, isNotNull, or } from 'drizzle-orm'
import { z } from 'zod'
import * as tables from '../db/schema'
import type { Entitlement } from '../db/schema'
// The account table, for the existence check before a new row is written.
import { users } from '#server/db/schema'
// Explicit, not the Nitro auto-import: the workerd vitest suite loads this file
// directly and nothing is injected there.
import { likePrefix } from '#server/utils/sql'
import type { ExtensionDb } from '#server/utils/extensions'
import { SUBSCRIPTION_REF_PREFIX, isSubscriptionRef } from './billing-refs'
import { resolvePrice, type PriceCatalogue } from './stripe-prices'
import { logEvent } from '#server/utils/log'

/** The Drizzle client shape — matches the `db` NuxtHub auto-imports. */
export type EntitlementDb = ExtensionDb

/** Statuses that grant access. `past_due` is grace-period territory — excluded. */
export const ACTIVE_STATUSES = ['active', 'trialing']

/**
 * Days of access granted by a one-time pass purchase, and by one comp pass.
 *
 * 30 unless the app sets `runtimeConfig.billing.passDays` (applied once at
 * startup by setPassDays). A `let` export so every importer reads the
 * configured value, not the default it was bundled with. The plan copy an app
 * shows ("30 days") is its own file and has to move with it.
 */
export let PASS_DAYS = 30

/** Apply the app's pass length. Whole days, 1–366; anything else is ignored. */
export function setPassDays(days: number): boolean {
  if (!Number.isInteger(days) || days < 1 || days > 366) {
    logEvent('error', 'billing_pass_days_invalid', { days })
    return false
  }
  PASS_DAYS = days
  return true
}

// ── Which moment a pass stacks against ──────────────────────────────────────
// A pass bought while access is running starts where that access ends. "Running"
// is judged at the wall clock by default (when the webhook is processed). That
// is the same moment as the purchase unless delivery lagged, and when it lagged
// past the old pass's end the new one starts at its billing date and the
// overlap is lost. An app that wants the customer to keep those days sets
// `runtimeConfig.billing.stackAtBilledAt` and the lookup is made as of the
// purchase instead. Identical for every prompt delivery.
let stackAtBilled = false

/** Apply the app's choice of stacking moment. Called once at startup. */
export function setStackAtBilled(enabled: boolean): void {
  stackAtBilled = enabled
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * D1 timestamp columns hold epoch SECONDS — round-trips lose sub-second precision.
 *
 * Exported because every writer of an expiry date has to truncate the same way:
 * an untruncated value never equals what was stored, which makes the
 * "did this insert conflict?" comparison in grantPass — and in the referral
 * grants that copy its shape — read every write as a redelivery.
 */
export function toSeconds(date: Date): Date {
  return new Date(Math.floor(date.getTime() / 1000) * 1000)
}

/**
 * The stacking rule, as pure arithmetic: the end date of each of `passes`
 * consecutive passes laid end-to-end from `base`.
 *
 * Exported so admin-grants.ts can precompute a whole multi-pass comp and write
 * it in ONE atomic D1 batch, instead of looping N sequential inserts where a
 * failure at pass 3 of 5 leaves the account in a state no caller can describe.
 * Precomputing means the arithmetic exists outside grantPass — so it lives
 * here, once, and grantPass uses it too. A second copy of "how days stack"
 * would diverge from this one the first time PASS_DAYS moved, and the symptom
 * would be customers with the wrong expiry and no way to tell which path wrote
 * it.
 *
 * Whole seconds, because that is D1's resolution for a timestamp column: an
 * untruncated value never equals what was stored, which makes the redelivery
 * check in grantPass read every insert as a conflict.
 */
export function passEndDates(base: Date, passes: number): Date[] {
  return Array.from({ length: passes }, (_, index) =>
    toSeconds(new Date(base.getTime() + (index + 1) * PASS_DAYS * DAY_MS)),
  )
}

/**
 * The expiry a new grant should stack on top of, or null to start today.
 *
 * One line, extracted because it existed twice — here for referral grants and
 * in admin-grants.ts for comps — and "nobody loses days they already paid for"
 * is a rule that must not be able to differ between two ways of granting.
 * `passEndDates` above is the other half of the same arithmetic.
 *
 * The `> now` test is what makes an EXPIRED row stack from today rather than
 * from a date in the past, which would grant days that had already elapsed.
 */
export function stackingBase(
  granting: { currentPeriodEnd: Date | null } | null | undefined,
  now: Date,
): Date | null {
  const running = granting?.currentPeriodEnd
  return running && running > now ? running : null
}

/** Statuses we write when access is taken away for a money reason. */
export const REVOKED_STATUS = { refund: 'refunded', chargeback: 'chargeback' } as const

/**
 * Status written when a DERIVED entitlement is taken back — one whose existence
 * depended on another row's purchase (see `entitlements.earned_from_ref`).
 *
 * Deliberately the same word as admin-grants.ts's COMP_REVOKED_STATUS and NOT
 * one of REVOKED_STATUS's: `refunded` and `chargeback` describe money moving
 * back to a customer, and nobody ever paid for a derived row. /account renders
 * one `revoked` badge for both, and a second spelling would surface a status
 * word the UI has never seen. test/referral.test.ts pins the two together.
 *
 * Nothing has to learn this string to respect it: access is decided by the
 * ACTIVE_STATUSES allowlist, so any status outside it stops granting by
 * construction.
 */
export const DERIVED_REVOKED_STATUS = 'revoked'
/** Statuses only an adjustment may set — and only an adjustment may move a row out of. */
export const REVOKED_STATUSES: readonly string[] = [
  REVOKED_STATUS.refund,
  REVOKED_STATUS.chargeback,
]

/**
 * Statuses in which a `sub_` row will never charge a card again.
 *
 * ── Not the same question as ACTIVE_STATUSES, and the difference is money ────
 * ACTIVE_STATUSES answers "does this grant access right now" — an ACCESS rule,
 * which is why `past_due` is absent from it (a lapsed card should not keep the
 * product open). Whether Stripe will bill again is a different question with a
 * different answer for the same row: `past_due` and `paused` are precisely the
 * states that RESUME billing, one after a dunning retry succeeds and one when
 * the customer unpauses.
 *
 * Reading the access rule as the billing rule is how a deletion guard lets
 * someone delete an account out from under a subscription that then renews
 * against a card nobody can look up anymore. So the billing-liveness test is
 * stated as the complement: anything not terminal is live.
 */
export const BILLING_TERMINAL_STATUSES = [
  'canceled',
  REVOKED_STATUS.refund,
  REVOKED_STATUS.chargeback,
] as const

/** The two columns billing-liveness reads. Widened from `Entitlement` so callers
 *  can pass a projection instead of a whole row. */
export interface BillingLivenessRow {
  status: string
  scheduledChangeAction?: string | null
}

/**
 * Will Stripe ever bill this subscription row again?
 *
 * Two conditions, and the second is the one that reads as a bug when it is
 * missing. A status of `active` with `scheduled_change: { action: 'cancel' }`
 * is what a customer's cancel at period end leaves in the row for the entire notice period —
 * they keep access until the date, and the status does not move until then. So
 * "status is not terminal" alone reported a cancelled subscription as live for
 * up to a year, and the deletion guard told those customers to go and cancel a
 * subscription they had already cancelled.
 *
 * A scheduled `pause` still bills afterwards and a `resume` obviously does, so
 * only `cancel` counts. An unrecognised action is treated as still-live, which
 * is the safe direction: the failure it protects against is deleting an account
 * out from under a card that then gets charged.
 */
export function isBillingLive(row: BillingLivenessRow): boolean {
  if ((BILLING_TERMINAL_STATUSES as readonly string[]).includes(row.status)) return false
  if (row.scheduledChangeAction === 'cancel') return false
  return true
}

/**
 * The user's granting entitlement for a product, or null.
 *
 * `now` is when to judge a pass's expiry (`sub_` rows are status-driven and
 * ignore it). It defaults to the wall clock; pass a moment to ask "what was
 * running then", e.g. an app that meters usage against an entitlement.
 */
export async function findActiveEntitlement(
  db: EntitlementDb,
  userId: string,
  productKey = 'default',
  now: Date = new Date(),
): Promise<Entitlement | null> {
  const row = await db.query.entitlements.findFirst({
    where: and(
      eq(tables.entitlements.userId, userId),
      eq(tables.entitlements.productKey, productKey),
      inArray(tables.entitlements.status, ACTIVE_STATUSES),
      or(
        // Escaped, because `_` is a LIKE wildcard: the obvious
        // `like(col, 'sub_%')` also matches `subs_fake`, and the `sub_` branch
        // is the one that grants access WITHOUT checking the expiry date.
        likePrefix(tables.entitlements.billingRef, SUBSCRIPTION_REF_PREFIX),
        gt(tables.entitlements.currentPeriodEnd, now),
      ),
    ),
    orderBy: desc(tables.entitlements.currentPeriodEnd),
  })
  return row ?? null
}

export interface GrantPassParams {
  userId: string
  /** The pass's Stripe PaymentIntent id (`pi_…`) — the row's unique ref. */
  transactionId: string
  customerId?: string | null
  productKey?: string
  /** When the payment was made; defaults to now. */
  billedAt?: Date
  /** `occurred_at` of the event that reported it; defaults to `billedAt`. */
  occurredAt?: Date
}

export interface GrantPassResult {
  /** false when this transaction was already recorded (webhook redelivery). */
  granted: boolean
  /** Whether the pass stacked on top of unexpired access or started today. */
  stackedOn: Date | null
  endsAt: Date
}

/**
 * Record a one-time pass purchase.
 *
 * Stacking rule: buying a second pass while one is still running EXTENDS from
 * the current expiry, never from the purchase date — nobody loses days they
 * already paid for. (Stated on /pricing so the behaviour isn't a surprise.)
 * Each pass stays its own row, so refunding one leaves the others alone; the
 * accepted rough edge is that refunding an *earlier* stacked PAID pass doesn't
 * pull the later one's window back — the customer paid for those days
 * separately. Free days are the opposite case and are compacted, because
 * otherwise revoking one of them takes nothing away at all: see
 * revokeDerivedEntitlements.
 *
 * Idempotent: Stripe redelivers webhooks, and the unique index on the
 * ref means a redelivery updates `updated_at` and nothing else.
 */
export async function grantPass(
  db: EntitlementDb,
  params: GrantPassParams,
): Promise<GrantPassResult> {
  const { userId, transactionId, customerId = null, productKey = 'default' } = params
  const billedAt = params.billedAt ?? new Date()

  const existing = await findActiveEntitlement(
    db,
    userId,
    productKey,
    stackAtBilled ? billedAt : undefined,
  )
  // Through the shared helpers, not a second copy of the arithmetic: comp
  // grants (layers/billing/server/utils/admin-grants.ts) and referral grants stack with the
  // identical rule, and "nobody loses days they already paid for" must not be
  // able to differ between three ways of granting.
  const runningUntil = stackingBase(existing, billedAt)
  const startsAt = toSeconds(runningUntil ?? billedAt)
  const endsAt = passEndDates(runningUntil ?? billedAt, 1)[0]!

  const inserted = await db
    .insert(tables.entitlements)
    .values({
      userId,
      providerCustomerId: customerId,
      billingRef: transactionId, // the column holds the Stripe ref, pi_ or sub_
      productKey,
      status: 'active',
      // Both ends of the window, truncated the same way — see `period_start` in
      // server/db/schema.ts for why the start is stored rather than inferred.
      periodStart: startsAt,
      currentPeriodEnd: endsAt,
      lastEventAt: params.occurredAt ?? billedAt,
    })
    .onConflictDoUpdate({
      target: tables.entitlements.billingRef,
      set: { updatedAt: new Date() },
    })
    .returning({ currentPeriodEnd: tables.entitlements.currentPeriodEnd })

  const stored = inserted[0]?.currentPeriodEnd ?? endsAt
  return {
    granted: stored.getTime() === endsAt.getTime(),
    stackedOn: runningUntil,
    endsAt: stored,
  }
}

export interface UpsertSubscriptionParams {
  userId: string
  subscriptionId: string
  customerId?: string | null
  productKey?: string
  status: string
  currentPeriodEnd?: Date | null
  /**
   * The pending cancel (or pause/resume), or null when there isn't one.
   *
   * Explicitly nullable rather than optional-and-omitted: `null` is a fact the
   * upsert has to write (see the note there), not an absence it may skip.
   */
  scheduledChange?: { action: string; effectiveAt: Date | null } | null
  /**
   * The event's `occurred_at`. When set, an event older than the
   * row's `lastEventAt` is refused: Stripe does not guarantee delivery order,
   * and a delayed `subscription.updated{active}` must not undo a cancel.
   */
  occurredAt?: Date
  /** The transaction that created the subscription — sent on `subscription.created` only. */
  firstTransactionId?: string | null
}

export interface UpsertSubscriptionResult {
  /** The status this row held before the event, or null if it's brand new. */
  previousStatus: string | null
  /** false when the event was refused; `skipped` says why. */
  applied: boolean
  skipped?: 'stale' | 'terminal'
  /** What the reward for this subscription is keyed on: the first invoice, if the `created` event ever told us. */
  firstTransactionId: string | null
}

/**
 * Upsert the entitlement behind an auto-renewing subscription. Every
 * `subscription.*` event carries the full entity, so one upsert keyed on the
 * subscription id keeps status + period end current.
 *
 * Reports the prior status because Stripe sends a `customer.subscription.updated` for
 * every trivial change (a card edit, a metadata tweak). The webhook emails on
 * *transitions* — active → past_due, new → active — and a caller that can't see
 * the old status has to either skip the emails or send duplicates.
 */
export async function upsertSubscription(
  db: EntitlementDb,
  params: UpsertSubscriptionParams,
): Promise<UpsertSubscriptionResult> {
  const prior = await db.query.entitlements.findFirst({
    where: eq(tables.entitlements.billingRef, params.subscriptionId),
    columns: { status: true, lastEventAt: true, restorePeriodEnd: true, firstTransactionId: true },
  })
  const previousStatus = prior?.status ?? null
  const firstTransactionId = params.firstTransactionId ?? prior?.firstTransactionId ?? null

  // Ordering guard, then the terminal guard. `refunded`/`chargeback` are set
  // by adjustments only; a routine subscription.updated arriving afterwards
  // (Stripe sends one for a card edit) must not flip the row back to active.
  // The one lifecycle event that may: a NEW billing period, i.e. one ending
  // after the period the adjustment closed (`restorePeriodEnd`). The customer
  // paid again, so the refunded period stays refunded and the new one counts.
  if (prior?.lastEventAt && params.occurredAt && params.occurredAt < prior.lastEventAt) {
    return { previousStatus, applied: false, skipped: 'stale', firstTransactionId }
  }
  // Second precision, because that is what D1 stored `restorePeriodEnd` at.
  const newPeriod = Boolean(
    prior?.restorePeriodEnd &&
    params.currentPeriodEnd &&
    toSeconds(params.currentPeriodEnd) > prior.restorePeriodEnd,
  )
  if (prior && REVOKED_STATUSES.includes(prior.status) && !newPeriod) {
    return { previousStatus, applied: false, skipped: 'terminal', firstTransactionId }
  }

  const values = {
    userId: params.userId,
    providerCustomerId: params.customerId ?? null,
    billingRef: params.subscriptionId,
    productKey: params.productKey ?? 'default',
    status: params.status,
    currentPeriodEnd: params.currentPeriodEnd ?? null,
    // `?? null`, never a conditional spread. Every subscription.* event carries
    // the full entity, so an absent scheduled_change means there is no longer
    // one — writing null is how "the customer un-cancelled" gets recorded.
    // Omitting the key on update would leave the old value in place and keep a
    // live subscription looking cancelled for good.
    scheduledChangeAction: params.scheduledChange?.action ?? null,
    scheduledChangeAt: params.scheduledChange?.effectiveAt ?? null,
    lastEventAt: params.occurredAt ?? null,
    firstTransactionId,
  }
  await db
    .insert(tables.entitlements)
    .values(values)
    .onConflictDoUpdate({
      target: tables.entitlements.billingRef,
      set: {
        status: values.status,
        currentPeriodEnd: values.currentPeriodEnd,
        providerCustomerId: values.providerCustomerId,
        scheduledChangeAction: values.scheduledChangeAction,
        scheduledChangeAt: values.scheduledChangeAt,
        // Callers without an occurredAt (seed, admin tooling) keep the stored one.
        ...(params.occurredAt ? { lastEventAt: params.occurredAt } : {}),
        ...(params.firstTransactionId ? { firstTransactionId: params.firstTransactionId } : {}),
        // A new period supersedes the closed one; the marker has done its job.
        ...(newPeriod ? { restorePeriodEnd: null } : {}),
        updatedAt: new Date(),
      },
    })

  return { previousStatus, applied: true, firstTransactionId }
}

/** The adjustment fields we care about (`adjustment.created|updated`, which stripe-events.ts builds from a refunded charge or a dispute). */
export interface AdjustmentInput {
  action: string
  status?: string | null
  /**
   * `full` or `partial`, and NOTHING may branch on it — it is carried for the
   * log line only. stripe-events.ts sets `full` only when the charge is wholly
   * refunded (`charge.refunded`), so the label says how much of the charge came
   * back, not whether the sale came undone, and any rule keyed on it fails open
   * for a partial refund the policy still treats as a refund. See
   * revokeForAdjustment.
   */
  type?: string | null
  transactionId?: string | null
  subscriptionId?: string | null
  /** The event's `occurred_at`; when set, an adjustment older than the row's `lastEventAt` is refused. */
  occurredAt?: Date
}

export type RevokeOutcome =
  | 'revoked'
  | 'stale'
  | 'no_matching_entitlement'
  | 'action_not_revoking'
  | 'status_not_final'
  /** A chargeback the merchant won. Derived rows are put back; see below. */
  | 'reversed'

/** One derived row the cascade touched, with what it needs to be audited. */
export interface DerivedChange {
  ref: string
  userId: string
  /** The window as it stood before this change — the revoked or restored date. */
  periodEnd: Date | null
}

export interface RevokeResult {
  outcome: RevokeOutcome
  userId?: string
  billingRef?: string
  /**
   * Rows that existed BECAUSE of this purchase and were revoked or restored
   * alongside it. Empty on every ordinary adjustment.
   *
   * Reported rather than silently written so a caller can audit it — the data
   * change is guaranteed for every caller (it happens inside this function),
   * the audit row is the caller's to write, because audit.ts's writer is not
   * something the money path should be able to fail on.
   */
  derived?: DerivedChange[]
}

/**
 * Did this adjustment name an entitlement we have no record of?
 *
 * The question the webhook's `stripe_adjustment_unmatched` alert is really
 * asking: "money went back out for something we never granted". It has exactly
 * one true answer, the outcome. Asking it as "is there no userId on the result"
 * is a different question with a different answer on every REVERSAL: a won
 * dispute reports no userId by design (see reverseAdjustment), so every dispute
 * the merchant won would file an alert claiming its own transaction did not
 * exist. A named predicate rather than a comparison at the call site, because
 * that alert is the only thing that will ever notice a real mismatch.
 */
export function adjustmentMatchedNothing(result: RevokeResult): boolean {
  return result.outcome === 'no_matching_entitlement'
}

/**
 * Does this adjustment mean the customer's money went back?
 *
 * - `refund` only counts once it is `approved`. stripe-events.ts emits that
 *   status for `charge.refunded`, which fires only after a refund has
 *   succeeded; a refund that is pending or failed never reaches here, so access
 *   is not pulled for a refund that may still be rejected.
 * - `chargeback` counts immediately: the bank has already pulled the funds.
 *   Only an explicit reject/reverse takes it back off the table.
 * - `credit`, `chargeback_warning`, and the `*_reverse` actions never revoke.
 */
function isRevoking({ action, status }: AdjustmentInput): boolean {
  if (action === 'refund') return status === 'approved'
  if (action === 'chargeback') return status !== 'rejected' && status !== 'reversed'
  return false
}

/**
 * Is this the bank giving the money BACK — a chargeback the merchant won?
 *
 * Two spellings count: a distinct `chargeback_reverse` action, and a
 * `chargeback` carrying `status: 'reversed'`. stripe-events.ts produces the
 * second (a `won` dispute, or `charge.dispute.funds_reinstated`); the first is
 * still accepted because the layer's event shape allows it.
 * Neither reaches isRevoking(), which is correct for the customer's own row,
 * and which is exactly why a reversal used to leave the REFERRER revoked
 * forever on a dispute the merchant went on to win.
 */
function isReversing({ action, status }: AdjustmentInput): boolean {
  if (action === 'chargeback_reverse') return true
  return action === 'chargeback' && status === 'reversed'
}

/**
 * Access a window still has left at `at` — its UNSPENT remainder, in ms.
 *
 * ── Why the remainder and not the whole window ───────────────────────────────
 * This is the amount a clawback removes, and the difference is somebody else's
 * money. A referrer who has already lived through 29 of a reward's 30 days and
 * then buys a pass holds one free day and thirty paid ones; taking the whole
 * 30-day window off the stack when the referee refunds bills them 29 days of
 * the pass they paid for. Only the day they had not spent yet was ever ours to
 * take back. Days already lived cannot be un-lived in either direction.
 *
 * A window that has not opened yet is untouched by this — nothing of it is
 * spent, so the remainder is the whole window, which is why the `start > at`
 * branch exists rather than always measuring from `at`.
 */
/** True when `occurredAt` predates the newest event already applied to the row. */
function isStale(row: { lastEventAt: Date | null }, occurredAt: Date | undefined): boolean {
  return Boolean(row.lastEventAt && occurredAt && occurredAt < row.lastEventAt)
}

function unspentMs(start: Date | null | undefined, end: Date, at: Date): number {
  const from = start && start > at ? start : at
  return Math.max(0, end.getTime() - from.getTime())
}

/**
 * The rows stacked ON TOP of a window ending at `end` — the ones that have to
 * slide when it is taken out or put back.
 *
 * ── Why anything has to slide ────────────────────────────────────────────────
 * Grants STACK: each one starts where the running expiry ends (stackingBase),
 * so a referrer with three rewards holds three rows ending at T+30, T+60 and
 * T+90. Revoking the middle one takes away nothing at all — the T+90 row still
 * covers those days — which is how three referees who each bought and refunded
 * left their referrer holding the full ninety. Taking a window out of a stack
 * means closing the gap behind it too.
 *
 * The tail is everything ending at or after this window, because that is what
 * "laid on top of it" means for rows that run end to end.
 *
 * Paid rows are in the tail on purpose. Sliding them is not a charge — it is
 * the gap closing — and it is only correct because the amount is the UNSPENT
 * remainder above: the pass keeps every one of its days, they just start
 * sooner. Leaving paid rows out would strand the free days as a hole in the
 * middle of the stack, which is the bug this whole mechanism exists to fix.
 *
 * `sub_` rows are the exception: Stripe owns their dates, and one written here
 * is either overwritten by the next webhook or takes away access somebody is
 * still paying for. Spent windows stay out too, for the reason the revoke skips
 * them — dragging a date that is already past rewrites how much access somebody
 * actually had.
 */
async function stackTail(
  db: EntitlementDb,
  row: Entitlement,
  end: Date,
  now: Date,
): Promise<Entitlement[]> {
  const siblings = await db.query.entitlements.findMany({
    where: and(
      eq(tables.entitlements.userId, row.userId),
      eq(tables.entitlements.productKey, row.productKey),
      inArray(tables.entitlements.status, ACTIVE_STATUSES),
    ),
  })

  const tail: Entitlement[] = []
  for (const sibling of siblings) {
    if (sibling.id === row.id) continue
    const siblingEnd = sibling.currentPeriodEnd
    if (!siblingEnd || siblingEnd < end) continue
    if (isSubscriptionRef(sibling.billingRef)) continue
    if (siblingEnd > now) tail.push(sibling)
  }
  return tail
}

/**
 * Slide a tail of stacked rows by `byMs` — BOTH ends of each window.
 *
 * The start moves with the end because a slide relocates a window, it does not
 * resize one: the row still grants exactly the days it was granted, just
 * sooner or later. Leaving `period_start` behind would strand each slid row
 * claiming a window it no longer has, and since that column is what the next
 * clawback measures from, the second refund in a row of three would compute a
 * remainder of zero and take nothing at all.
 *
 * Clamped at `now` in the shrinking direction: compacting can pull a stack past
 * the present, and a row whose end lands in the past simply stops granting.
 * Rows that clamp together lose their order against each other, which is the
 * honest outcome — elapsed days cannot be handed back to make room. A start is
 * never allowed past its own end for the same reason.
 */
async function slideStack(
  db: EntitlementDb,
  tail: Entitlement[],
  byMs: number,
  now: Date,
): Promise<void> {
  if (!byMs) return
  for (const row of tail) {
    const end = row.currentPeriodEnd
    if (!end) continue
    const movedEnd = new Date(end.getTime() + byMs)
    const clampedEnd = movedEnd < now ? now : movedEnd
    const movedStart = row.periodStart ? new Date(row.periodStart.getTime() + byMs) : null

    await db
      .update(tables.entitlements)
      .set({
        currentPeriodEnd: clampedEnd,
        periodStart: movedStart && movedStart > clampedEnd ? clampedEnd : movedStart,
        updatedAt: new Date(),
      })
      // Compare-and-set on the date this shift was computed from: two
      // adjustment deliveries in flight both plan the same slide, and only one
      // of them may apply it.
      .where(and(eq(tables.entitlements.id, row.id), eq(tables.entitlements.currentPeriodEnd, end)))
  }
}

/**
 * Revoke every row that exists because of `earningRef`'s purchase.
 *
 * Today that is exactly the referral rewards paid for it. The cascade lives
 * here, inside the entitlements layer, rather than in the webhook route or in
 * referral.ts, for two reasons:
 *
 *   * It is pure entitlements-table work. `earned_from_ref` is a column on this
 *     table, so nothing about it needs to know what a referral is — which also
 *     keeps referral.ts → entitlements.ts a one-way import instead of a cycle.
 *   * It has to be unmissable. Wired into the webhook route it protected one
 *     caller; wired into revokeForAdjustment it protects every caller there
 *     will ever be, including the admin tooling somebody adds later.
 *
 * A `sub_` row is skipped even if something ever tags one: Stripe owns those,
 * and a local status written onto one is either overwritten by the next webhook
 * or takes away access the customer paid for.
 *
 * Revoking the row is only half the job — see stackTail above. The days a
 * reward still had are only actually taken away once the rows stacked on top of
 * it slide down to fill the gap, which is what makes N refunded referees cost
 * a referrer N whole rewards instead of nothing.
 */
export async function revokeDerivedEntitlements(
  db: EntitlementDb,
  earningRef: string,
  now: Date = new Date(),
): Promise<DerivedChange[]> {
  const scanned = await db.query.entitlements.findMany({
    where: and(
      eq(tables.entitlements.earnedFromRef, earningRef),
      inArray(tables.entitlements.status, ACTIVE_STATUSES),
    ),
  })

  const changed: DerivedChange[] = []
  for (const found of scanned) {
    if (isSubscriptionRef(found.billingRef)) continue

    // Re-read rather than trust the scan: compacting the previous row's stack
    // may have moved this one, and revoking against the stale date would stamp
    // a restore_period_end that hands back days the compaction already took.
    const row = await db.query.entitlements.findFirst({
      where: eq(tables.entitlements.id, found.id),
    })
    if (!row || !ACTIVE_STATUSES.includes(row.status)) continue

    // Its window already closed, so there is nothing to take away — and
    // writing `current_period_end = now` here would drag a PAST date forward,
    // rewriting history to say the holder had access longer than they did.
    // It also gives the policy a sensible edge for free: a chargeback on month
    // seven finds a reward whose days were spent long ago and leaves it alone.
    if (row.currentPeriodEnd && row.currentPeriodEnd <= now) continue

    // Measured while the row is still IN the stack. The amount is the days it
    // had LEFT, from its stored start (createdAt only for rows written before
    // that column existed) — never the whole window, which would bill the
    // holder for days they had already lived through. See unspentMs.
    const end = row.currentPeriodEnd
    const removing = end ? unspentMs(row.periodStart ?? row.createdAt, end, now) : 0
    const tail = end ? await stackTail(db, row, end, now) : []

    const updated = await db
      .update(tables.entitlements)
      .set({
        status: DERIVED_REVOKED_STATUS,
        // Both halves, so the status allowlist and anything reading only the
        // window (the MCP worker's raw SQL) can never disagree.
        currentPeriodEnd: now,
        // What the restore puts back. Also the flag the restore matches on.
        restorePeriodEnd: row.currentPeriodEnd,
        updatedAt: new Date(),
      })
      // Re-asserted rather than trusted from the read: two adjustment
      // deliveries in flight both pass the scan, only one matches here, and the
      // loser writes nothing instead of stamping a second expiry over the first
      // — which would also overwrite restore_period_end with the revoked date
      // and make the row unrestorable.
      .where(
        and(
          eq(tables.entitlements.id, row.id),
          inArray(tables.entitlements.status, ACTIVE_STATUSES),
        ),
      )
      .returning({ id: tables.entitlements.id })

    if (updated.length) {
      changed.push({
        ref: row.billingRef,
        userId: row.userId,
        periodEnd: row.currentPeriodEnd,
      })
      // Close the gap. Without this the rows above still cover the days this
      // one was supposed to take back, and the revoke is cosmetic.
      await slideStack(db, tail, -removing, now)
    }
  }
  return changed
}

/**
 * Put back every derived row this purchase's reversal should restore.
 *
 * Matched on `restore_period_end IS NOT NULL`, which is set by nothing but the
 * revoke above — so this can only ever undo a cascade, never resurrect a row
 * that expired on its own or one an operator ended deliberately.
 *
 * The restored window is the ORIGINAL end, not `now + what was left`. The
 * reward was for a purchase that, it turns out, stood; the honest thing is the
 * window they would have had. If that date has since passed, the row restores
 * as expired, which is the truth rather than a consolation.
 *
 * The stack is put back too, exactly as the revoke took it apart: this row's
 * window goes back in, and everything laid on top of it moves up by the same
 * length the compaction pulled it down by. A restore that only rewrote this one
 * date would leave the referrer permanently short of the rows that slid.
 *
 * Note the deliberate asymmetry with the referee's own row: this function is
 * about the rows that EXIST BECAUSE of a purchase. The buyer's own entitlement
 * is repaired by reverseAdjustment, which owns the ref that was charged back.
 */
export async function restoreDerivedEntitlements(
  db: EntitlementDb,
  earningRef: string,
  now: Date = new Date(),
): Promise<DerivedChange[]> {
  const scanned = await db.query.entitlements.findMany({
    where: and(
      eq(tables.entitlements.earnedFromRef, earningRef),
      isNotNull(tables.entitlements.restorePeriodEnd),
    ),
  })

  const changed: DerivedChange[] = []
  for (const found of scanned) {
    // Re-read for the same reason the revoke does: restoring one row slides the
    // rows above it, so a second row from the same scan would be measured — and
    // moved — against a date that is no longer there.
    const row = await db.query.entitlements.findFirst({
      where: eq(tables.entitlements.id, found.id),
    })
    const restorePeriodEnd = row?.restorePeriodEnd
    if (!row || !restorePeriodEnd) continue

    // ── Measured from what the REVOKE wrote down, not from the stack today ────
    // Both dates were persisted by the revoke: `restore_period_end` is the
    // window it destroyed and `current_period_end` is the instant it did so, so
    // this is the identical arithmetic run over identical inputs and the
    // restore returns exactly what was removed.
    //
    // Reconstructing the length from whichever siblings happen to be ACTIVE now
    // would be wrong whenever anything changed in between: a subscription
    // lapsing between a chargeback and its reversal moves the row's apparent
    // start earlier and pays the referrer 60 days for a 30-day reward. Rows
    // written before `period_start` existed fall back to
    // `restore_period_end − current_period_end`, which is the same number for
    // every window that had already opened.
    const returning = unspentMs(row.periodStart, restorePeriodEnd, row.currentPeriodEnd ?? now)
    const tail = await stackTail(db, row, restorePeriodEnd, now)

    const restored = await db
      .update(tables.entitlements)
      .set({
        status: 'active',
        currentPeriodEnd: restorePeriodEnd,
        // Cleared, so the row is no longer "revoked and restorable" — a second
        // reversal delivery finds nothing to do rather than re-restoring.
        restorePeriodEnd: null,
        updatedAt: new Date(),
      })
      .where(
        and(eq(tables.entitlements.id, row.id), isNotNull(tables.entitlements.restorePeriodEnd)),
      )
      .returning({ id: tables.entitlements.id })

    if (restored.length) {
      changed.push({
        ref: row.billingRef,
        userId: row.userId,
        periodEnd: restorePeriodEnd,
      })
      await slideStack(db, tail, returning, now)
    }
  }
  return changed
}

/**
 * A chargeback the merchant WON. Restores the buyer's own row from
 * `restorePeriodEnd` (a `pi_` pass or a `sub_` period still reading
 * `chargeback`) and every reward the refs earned. A subscription that was
 * REFUNDED reverses nothing: `refunded` is a word only we write, so it still
 * means the money went back and stayed back.
 */
async function reverseAdjustment(
  db: EntitlementDb,
  refs: string[],
  now: Date,
  occurredAt: Date | undefined,
): Promise<RevokeResult> {
  const derived: DerivedChange[] = []
  let billingRef: string | undefined

  const rows = new Map<string, Entitlement>()
  for (const ref of refs) {
    const row = await db.query.entitlements.findFirst({
      where: eq(tables.entitlements.billingRef, ref),
    })
    if (!row) continue
    if (isStale(row, occurredAt)) return { outcome: 'stale', billingRef: ref }
    rows.set(ref, row)
  }
  const refundedSubscription = [...rows.values()].some(
    (row) => isSubscriptionRef(row.billingRef) && row.status === REVOKED_STATUS.refund,
  )
  if (refundedSubscription) return { outcome: 'reversed', derived }

  for (const ref of refs) {
    const row = rows.get(ref)
    if (row) {
      if (row.status === REVOKED_STATUS.chargeback) {
        billingRef ??= ref
        if (row.restorePeriodEnd) {
          await db
            .update(tables.entitlements)
            .set({
              status: 'active',
              currentPeriodEnd: row.restorePeriodEnd,
              restorePeriodEnd: null,
              ...(occurredAt ? { lastEventAt: occurredAt } : {}),
              updatedAt: new Date(),
            })
            // Re-asserted, so two reversal deliveries cannot restore twice.
            .where(
              and(
                eq(tables.entitlements.id, row.id),
                eq(tables.entitlements.status, REVOKED_STATUS.chargeback),
              ),
            )
        } else {
          // Charged back before the column was written: the window it had is
          // gone. Worth a line — a customer owed days only a comp can give back.
          logEvent('warn', 'entitlement_reversal_unrestorable', { billingRef: ref })
        }
      } else if (isSubscriptionRef(row.billingRef)) {
        // Overwritten by a later lifecycle event (a new period); the reward's
        // own `restore_period_end` still says whether there is anything to put back.
        billingRef ??= ref
      } else {
        // A `pi_` row is ours alone — nothing overwrites its status, so it is
        // trustworthy evidence: not `chargeback` means not a dispute we won.
        continue
      }
    }
    // Rewards are keyed on the ref that earned them, which for a subscription
    // is its first transaction — a ref with no entitlement row of its own.
    derived.push(...(await restoreDerivedEntitlements(db, ref, now)))
  }

  return { outcome: 'reversed', billingRef, derived }
}

/**
 * Revoke the entitlement a refund/chargeback belongs to.
 *
 * Policy: ANY approved refund ends access, full or partial. We sell one
 * indivisible thing at one price, partial refunds are a manual goodwill
 * action, and /legal/refunds says exactly this — so a predictable rule beats
 * pro-rating.
 *
 * Matching: a pass's row is keyed by the transaction id; a subscription's row
 * by the subscription id. Try the transaction first, then the subscription.
 * (Refunding one month of a still-live subscription revokes now, but the next
 * `subscription.*` event will legitimately restore it — Stripe's status stays
 * the source of truth for subs.)
 *
 * ── The cascade follows the ACCESS, never the adjustment's label ─────────────
 * Rows that exist BECAUSE of this purchase — referral rewards, keyed by
 * `earned_from_ref` — come down whenever the buyer's own row actually goes.
 * Not when the adjustment is labelled `full`: that label only records whether
 * the whole charge was refunded (`charge.refunded` in stripe-events.ts), so a
 * partial refund that still ends the buyer's access would, keyed on the word,
 * leave the referrer's reward standing — the buyer lost every day they had and
 * the referrer kept the reward it paid for. The
 * property that matters is the one above: this product sells one indivisible
 * thing, so the buyer losing access IS the sale coming undone.
 *
 * The residue, stated plainly: a goodwill refund on one month of a live
 * subscription revokes that row (policy) and now takes the referrer's reward
 * with it, and the next `subscription.*` event restores the subscriber without
 * restoring the reward. That direction is deliberate — a comp puts back a
 * reward taken in error, and nothing puts back days already farmed.
 *
 * The cascade lives in here rather than at the call site so no caller can
 * forget it; the caller's only remaining job is writing the audit rows for what
 * it did (layers/referral/server/utils/referral.ts › recordReferralCascade).
 */
export async function revokeForAdjustment(
  db: EntitlementDb,
  adjustment: AdjustmentInput,
): Promise<RevokeResult> {
  const refs = [adjustment.transactionId, adjustment.subscriptionId].filter((r): r is string =>
    Boolean(r),
  )
  const now = new Date()

  // ── A chargeback the merchant WON ──────────────────────────────────────────
  // Handled before the revoking tests, because it reaches neither of them: a
  // reversal is not an action that revokes and not a status that is final, so
  // it would otherwise fall straight out of this function. That leaves every
  // derived row revoked forever on a dispute that went our way — money taken
  // back from a referrer over a chargeback that never stood.
  if (isReversing(adjustment)) {
    return await reverseAdjustment(db, refs, now, adjustment.occurredAt)
  }

  if (adjustment.action !== 'refund' && adjustment.action !== 'chargeback') {
    return { outcome: 'action_not_revoking' }
  }
  if (!isRevoking(adjustment)) return { outcome: 'status_not_final' }

  for (const ref of refs) {
    const row = await db.query.entitlements.findFirst({
      where: eq(tables.entitlements.billingRef, ref),
    })
    if (!row) continue
    if (isStale(row, adjustment.occurredAt)) return { outcome: 'stale', billingRef: ref }

    // A chargeback can be reversed, and for a `pi_` row this write is the only
    // record of the window it destroys — so keep it, once. Only while the row
    // is still granting: a redelivery would otherwise stamp `now` over the
    // original date and make the row unrestorable, which is the same hazard
    // revokeDerivedEntitlements guards against with its status re-assertion.
    // A `sub_` row keeps its period end on BOTH actions, for a different
    // reason: it is how upsertSubscription tells a renewal (a new period) from
    // a routine update re-sending the refunded one.
    const reinstatable =
      (adjustment.action === 'chargeback' || isSubscriptionRef(row.billingRef)) &&
      ACTIVE_STATUSES.includes(row.status) &&
      Boolean(row.currentPeriodEnd && row.currentPeriodEnd > now)

    await db
      .update(tables.entitlements)
      .set({
        status: REVOKED_STATUS[adjustment.action],
        // Expire the window too: anything that only checks the date (the MCP
        // worker's raw SQL gate, a future report) must agree with the status.
        currentPeriodEnd: now,
        // A conditional spread, unlike upsertSubscription's deliberate `?? null`
        // — here an absent key is the point. Only the FIRST revoke may write
        // this column; every later delivery must leave it exactly as it is.
        ...(reinstatable ? { restorePeriodEnd: row.currentPeriodEnd } : {}),
        ...(adjustment.occurredAt ? { lastEventAt: adjustment.occurredAt } : {}),
        updatedAt: new Date(),
      })
      .where(
        reinstatable
          ? and(
              eq(tables.entitlements.id, row.id),
              inArray(tables.entitlements.status, ACTIVE_STATUSES),
            )
          : eq(tables.entitlements.id, row.id),
      )

    // Anything that existed because of THIS purchase comes down with it, and
    // only for this ref. Keying the cascade on the purchase rather than on the
    // buyer is what stops a refund of somebody's second pass from clawing back
    // the reward their first one earned.
    // Every ref the adjustment names, not only the one that matched a row: a
    // subscription refund names the transaction (what the reward is keyed on)
    // and the subscription (the row), and only one of those is an entitlement.
    const derived: DerivedChange[] = []
    for (const earningRef of refs) {
      derived.push(...(await revokeDerivedEntitlements(db, earningRef, now)))
    }
    return { outcome: 'revoked', userId: row.userId, billingRef: ref, derived }
  }
  return { outcome: 'no_matching_entitlement' }
}

// ─── Webhook event → entitlement ────────────────────────────────────────────
// The shape of the billing events we act on (built from Stripe's by
// stripe-events.ts), and the dispatcher that turns one
// into entitlement writes. Kept out of the route handler so the vitest suite
// can drive real events against a real D1 without booting Nitro; the route
// (layers/billing/server/routes/stripe/webhook.post.ts) does signature checking, calls this,
// and reports the result to PostHog.

export const billingEventSchema = z.object({
  event_id: z.string(),
  event_type: z.string(),
  // When the thing happened at Stripe, not when the delivery arrived. This is
  // the ordering key: deliveries are retried and can overtake each other.
  occurred_at: z.string(),
  data: z.object({
    id: z.string(),
    status: z.string().nullish(),
    customer_id: z.string().nullish(),
    subscription_id: z.string().nullish(),
    billed_at: z.string().nullish(),
    // The `metadata.userId` the checkout route stamped on the session, the
    // subscription and the payment (layers/billing/server/api/billing/checkout.post.ts),
    // carried here as `custom_data`. Only `userId` is read, and only to find
    // the account; what was bought comes from `items[].price.id` below.
    custom_data: z.object({ userId: z.string().max(128).optional() }).nullish(),
    // subscription.* and transaction.* carry the priced items. The price ids
    // are matched against the configured `NUXT_PUBLIC_STRIPE_PRICE_*` values
    // (layers/billing/server/utils/stripe-prices.ts) before any row is created.
    items: z
      .array(
        z.object({
          // `product_id` lets the webhook tell another product's sale on a shared
          // Stripe account from a misconfigured price of our own (isForeignProduct).
          price: z.object({ id: z.string(), product_id: z.string().nullish() }).nullish(),
        }),
      )
      .nullish(),
    current_billing_period: z.object({ ends_at: z.string() }).nullish(),
    // subscription.* only. Present and populated while a cancel/pause/resume is
    // pending, and explicitly `null` once it is applied or withdrawn — which is
    // why `.nullish()` matters here more than anywhere else in this schema: the
    // null IS the signal that a scheduled cancel was called off, and dropping
    // it would leave a live subscription looking cancelled forever.
    scheduled_change: z
      .object({ action: z.string(), effective_at: z.string().nullish() })
      .nullish(),
    // adjustment.* only — refunds, credits, chargebacks. Note there is no
    // custom_data on an adjustment, so these events are matched to a user
    // through the transaction/subscription id we already stored.
    action: z.string().nullish(),
    type: z.string().nullish(),
    transaction_id: z.string().nullish(),
  }),
})

export type BillingEvent = z.infer<typeof billingEventSchema>

export type BillingEventOutcome =
  | {
      kind: 'subscription'
      userId: string
      status: string
      previousStatus: string | null
      /** What a referral reward for this subscription is keyed on; null falls back to the sub id. */
      firstTransactionId: string | null
    }
  | { kind: 'pass'; userId: string; granted: boolean; endsAt: Date; stackedOn: Date | null }
  | { kind: 'adjustment'; action: string; result: RevokeResult }
  | { kind: 'ignored'; reason: 'no_user' | 'subscription_transaction' | 'unhandled_event' }
  /** Same event_id already applied, an older event than the row has seen, or a refunded row a routine update tried to revive. */
  | { kind: 'ignored'; reason: 'duplicate_event' | 'stale_event' | 'terminal_status' }
  /** custom_data.userId names no account. Acknowledged, not retried: Stripe would redeliver for days. */
  | { kind: 'ignored'; reason: 'unknown_user' }
  | {
      kind: 'ignored'
      reason: 'unrecognised_price'
      detail: 'no_items' | 'unknown_price' | 'wrong_kind'
      priceIds: string[]
    }

/**
 * Apply one verified billing event to the entitlements table.
 *
 * `catalogue` is what decides whether a purchase grants anything: a new row
 * is only ever created for a price in it, of the kind the event type implies
 * (a `pass` price on a `subscription.*` event is refused, and vice versa).
 * Status changes for a subscription row that already exists skip the check —
 * the price was verified when the row was created, and a price later rotated
 * out of config must not leave a cancellation unapplied.
 */
export async function applyBillingEvent(
  db: EntitlementDb,
  event: BillingEvent,
  catalogue: PriceCatalogue,
): Promise<BillingEventOutcome> {
  // Redelivery of an event that already wrote is a no-op before any write.
  // Only outcomes that reached a write path are recorded (below), so a replay
  // of an event that was ignored — say for a price added to config since —
  // still applies.
  const seen = await db.query.billingEvents.findFirst({
    where: eq(tables.billingEvents.eventId, event.event_id),
    columns: { eventId: true },
  })
  if (seen) return { kind: 'ignored', reason: 'duplicate_event' }

  let outcome: BillingEventOutcome
  try {
    outcome = await dispatchBillingEvent(db, event, catalogue)
  } catch (error) {
    // `entitlements.user_id` is a real foreign key, so a signed event whose
    // custom_data names a user that does not exist fails here — and a 500
    // would have Stripe retry it for days.
    if (isForeignKeyFailure(error)) return { kind: 'ignored', reason: 'unknown_user' }
    throw error
  }
  if (outcome.kind !== 'ignored') {
    await db
      .insert(tables.billingEvents)
      .values({
        eventId: event.event_id,
        eventType: event.event_type,
        occurredAt: new Date(event.occurred_at),
      })
      .onConflictDoNothing()
  }
  return outcome
}

/**
 * Does the account a purchase names exist?
 *
 * Asked before a NEW row is written, not left to the `entitlements.user_id`
 * foreign key: an app whose table has no such key (an older schema it has not
 * rebuilt) would otherwise write an entitlement for nobody. With the key the
 * answer is the same one the constraint gives, a step earlier, so the outcome
 * (`unknown_user`, acknowledged and alerted) does not depend on which kind of
 * table the app has. The key stays as the backstop for a race.
 */
async function userExists(db: EntitlementDb, userId: string): Promise<boolean> {
  const row = await db.query.users.findFirst({
    where: eq(users.id, userId),
    columns: { id: true },
  })
  return Boolean(row)
}

function isForeignKeyFailure(error: unknown): boolean {
  // Drizzle wraps the D1 error; the constraint text is on the cause chain.
  for (let e = error, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    if (/FOREIGN KEY constraint failed/i.test(String(e))) return true
  }
  return false
}

async function dispatchBillingEvent(
  db: EntitlementDb,
  event: BillingEvent,
  catalogue: PriceCatalogue,
): Promise<BillingEventOutcome> {
  const { event_type: eventType, data } = event
  const userId = data.custom_data?.userId
  const occurredAt = new Date(event.occurred_at)

  if (eventType.startsWith('subscription.')) {
    // Not fatal: a subscription created outside the app (e.g. a dashboard test)
    // has no userId to map back to.
    if (!userId) return { kind: 'ignored', reason: 'no_user' }
    const prior = await db.query.entitlements.findFirst({
      where: eq(tables.entitlements.billingRef, data.id),
      columns: { productKey: true, lastEventAt: true, firstTransactionId: true },
    })
    // An event too old to apply may still be the only one naming the first
    // invoice (`created`, or the `updated` that paid it), so a late one
    // records that before it is refused.
    const backfillFirstTransaction = async () => {
      if (prior && !prior.firstTransactionId && data.transaction_id) {
        await db
          .update(tables.entitlements)
          .set({ firstTransactionId: data.transaction_id })
          .where(eq(tables.entitlements.billingRef, data.id))
      }
    }
    // `created` can never be newer than another event for the same subscription,
    // but Stripe stamps events in whole seconds and delivers out of order: the
    // `updated` that activates a subscription often shares its second with the
    // `created` that preceded it. Arriving late, `created` must not put the
    // earlier status back.
    if (
      prior?.lastEventAt &&
      eventType === 'subscription.created' &&
      occurredAt <= prior.lastEventAt
    ) {
      await backfillFirstTransaction()
      return { kind: 'ignored', reason: 'stale_event' }
    }
    let productKey: string
    if (prior) {
      productKey = prior.productKey
    } else {
      const price = resolvePrice(data.items, 'subscription', catalogue)
      if (!price.ok) {
        return {
          kind: 'ignored',
          reason: 'unrecognised_price',
          detail: price.reason,
          priceIds: price.priceIds,
        }
      }
      productKey = price.entry.productKey
      if (!(await userExists(db, userId))) return { kind: 'ignored', reason: 'unknown_user' }
    }
    const status = data.status ?? 'unknown'
    const { previousStatus, applied, skipped, firstTransactionId } = await upsertSubscription(db, {
      userId,
      subscriptionId: data.id,
      customerId: data.customer_id,
      productKey,
      status,
      occurredAt,
      // Sent once, on subscription.created (the first invoice); later events
      // omit it and the stored value stands.
      firstTransactionId: data.transaction_id ?? null,
      currentPeriodEnd: data.current_billing_period
        ? new Date(data.current_billing_period.ends_at)
        : null,
      scheduledChange: data.scheduled_change
        ? {
            action: data.scheduled_change.action,
            effectiveAt: data.scheduled_change.effective_at
              ? new Date(data.scheduled_change.effective_at)
              : null,
          }
        : null,
    })
    if (!applied) {
      if (skipped === 'stale') await backfillFirstTransaction()
      return { kind: 'ignored', reason: skipped === 'stale' ? 'stale_event' : 'terminal_status' }
    }
    return { kind: 'subscription', userId, status, previousStatus, firstTransactionId }
  }

  if (eventType === 'transaction.completed') {
    if (!userId) return { kind: 'ignored', reason: 'no_user' }
    // A completed transaction WITH a subscription attached is a renewal — the
    // subscription.* events above own that entitlement.
    if (data.subscription_id) return { kind: 'ignored', reason: 'subscription_transaction' }
    const price = resolvePrice(data.items, 'pass', catalogue)
    if (!price.ok) {
      return {
        kind: 'ignored',
        reason: 'unrecognised_price',
        detail: price.reason,
        priceIds: price.priceIds,
      }
    }
    if (!(await userExists(db, userId))) return { kind: 'ignored', reason: 'unknown_user' }
    const result = await grantPass(db, {
      userId,
      transactionId: data.id,
      customerId: data.customer_id,
      productKey: price.entry.productKey,
      billedAt: data.billed_at ? new Date(data.billed_at) : undefined,
      occurredAt,
    })
    return { kind: 'pass', userId, ...result }
  }

  if (eventType === 'adjustment.created' || eventType === 'adjustment.updated') {
    const action = data.action ?? 'unknown'
    const result = await revokeForAdjustment(db, {
      action,
      status: data.status,
      type: data.type,
      transactionId: data.transaction_id,
      subscriptionId: data.subscription_id,
      occurredAt,
    })
    if (result.outcome === 'stale') return { kind: 'ignored', reason: 'stale_event' }
    return { kind: 'adjustment', action, result }
  }

  return { kind: 'ignored', reason: 'unhandled_event' }
}

// ─── Billing-page queries ───────────────────────────────────────────────────

export interface BillingOverview {
  /** The entitlement currently granting access, if any. */
  active: Entitlement | null
  /**
   * Auto-renewing subscriptions (`sub_…`) that can still charge the customer.
   *
   * "Can still charge" — NOT "grants access". They are different sets during
   * dunning and while paused, and conflating them produced a product that
   * contradicted itself: on the access rule a `past_due` customer was shown
   * `cancellable: 0`, handed a portal link with no subscription ids in it, and
   * then refused account deletion with "cancel it in the portal first".
   *
   * This is the set for anything about MONEY: what a cancel link targets, what
   * blocks deletion. For anything about ACCESS, use `accessSubscriptionIds`.
   */
  cancellableSubscriptionIds: string[]
  /**
   * Subscriptions currently granting access (ACTIVE_STATUSES).
   *
   * The set for anything about entitlement rather than billing — chiefly
   * whether a comp would be redundant. During dunning access is already paused,
   * so "here's a week while you sort the card out" is a real support action and
   * a comp granted then is genuinely worth its days; blocking it because the
   * subscription can still bill would be answering the wrong question.
   */
  accessSubscriptionIds: string[]
  /** Most recent Stripe customer id seen for this user, for portal links. */
  providerCustomerId: string | null
  /** Every entitlement row, newest first — the "billing history" list. */
  history: Entitlement[]
}

/**
 * Everything the account/billing page needs in one query: what's granting
 * access now, what can be cancelled, and the Stripe customer to open a portal
 * session for. Includes ended rows on purpose — a lapsed customer still needs
 * their receipts and their "your access ended on …" line.
 */
export async function getBillingOverview(
  db: EntitlementDb,
  userId: string,
  productKey = 'default',
): Promise<BillingOverview> {
  const history = await db.query.entitlements.findMany({
    where: and(
      eq(tables.entitlements.userId, userId),
      eq(tables.entitlements.productKey, productKey),
    ),
    orderBy: desc(tables.entitlements.createdAt),
  })
  const active = await findActiveEntitlement(db, userId, productKey)
  return {
    active,
    // Both sets, built from the same scan, through the shared predicates rather
    // than a fourth hand-rolled `startsWith('sub_')`. Two fields rather than
    // one because callers genuinely need different answers — see the interface.
    cancellableSubscriptionIds: history
      .filter((e) => isSubscriptionRef(e.billingRef) && isBillingLive(e))
      .map((e) => e.billingRef),
    accessSubscriptionIds: history
      .filter((e) => isSubscriptionRef(e.billingRef) && ACTIVE_STATUSES.includes(e.status))
      .map((e) => e.billingRef),
    // Prefer the customer behind the LIVE entitlement — that's whose portal a
    // cancel link has to open. Fall back to any customer id we've ever seen so
    // a lapsed user can still reach their invoices.
    providerCustomerId:
      active?.providerCustomerId ??
      history.find((e) => e.providerCustomerId)?.providerCustomerId ??
      null,
    history,
  }
}
