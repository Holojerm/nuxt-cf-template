// The one way the browser suites run axe over a whole page: test/a11y and every
// layer's e2e specs that scan a page call this, so they agree on the rules and on
// what is not the page under test.

import AxeBuilder from '@axe-core/playwright'
import type { Page } from '@playwright/test'
import type { Result } from 'axe-core'

export const WCAG_TAGS = [
  'wcag2a',
  'wcag2aa',
  'wcag21a',
  'wcag21aa',
  'wcag22aa',
  // Not WCAG, but it carries `region` (all content inside a landmark) and
  // `heading-order`, both rules DESIGN.md states as requirements.
  'best-practice',
]

// Nuxt's dev-only problems badge (4.7+). It shows whenever the dev server has
// logged a warning, sits outside every landmark, and never ships.
const DEV_BADGE = 'nuxt-error-overlay-badge'

export async function scanPage(page: Page): Promise<Result[]> {
  // Excluding the badge is not enough: axe's `target-size` still counts it as a
  // neighbour, so a toast's close button in the same corner fails. Removing it
  // does not hold either, because Nuxt inserts it again, so it is hidden.
  await page.addStyleTag({ content: `${DEV_BADGE} { display: none !important }` })
  const { violations } = await new AxeBuilder({ page })
    .withTags(WCAG_TAGS)
    .exclude(DEV_BADGE)
    .analyze()
  return violations
}
