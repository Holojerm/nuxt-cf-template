// AI illustration and b-roll, for an app whose media.json allows them. Costs money.
//
//   bun run media:generate --use illustration|b-roll --name <asset> --prompt "…"
//                          [--raster] [--seconds 4|6|8] [--ref <file>] [--alt "…"]
//                          [--confirm-usd <max>]
//   bun run media:generate accept <asset> --reviewed-by "<name>" [--alt "…"]
//
// Without --confirm-usd it prints the model, the price and the whole prompt, and calls nothing.
// The result lands in .media-review/ (gitignored). `accept` publishes it, and is for a person who
// has looked at it: an agent must not run it on its own judgement, nor supply the name itself.
// Rules and prices: scripts/lib/media-generate.ts. Docs: .claude/docs/media.md.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'

import {
  EMPTY_MEDIA_MANIFEST,
  MEDIA_IMAGE_MAX_BYTES,
  MEDIA_VIDEO_MAX_BYTES,
  MediaManifestSchema,
} from '../shared/utils/media-manifest'
import { mediaFormat } from './lib/media-files'
import {
  acceptDraft,
  checkBudget,
  type Draft,
  type Plan,
  planGeneration,
  readCredentials,
  Refusal,
  runModel,
  silentCaptions,
  stalePrices,
} from './lib/media-generate'
import { walk } from './lib/walk'

const ROOT = resolve(import.meta.dir, '..')
const PUBLIC = join(ROOT, 'public')
const REVIEW = join(ROOT, '.media-review')
const MANIFEST = join(ROOT, 'media.json')

const readManifest = () =>
  existsSync(MANIFEST)
    ? MediaManifestSchema.parse(JSON.parse(readFileSync(MANIFEST, 'utf8')))
    : EMPTY_MEDIA_MANIFEST

function run(command: string, ...args: string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync([command, ...args])
  if (exitCode !== 0) throw new Error(`${command} failed: ${stderr.toString().slice(-500)}`)
  return stdout.toString().trim()
}
const ffmpeg = (...args: string[]) => run('ffmpeg', '-v', 'error', '-y', ...args)

/** What the reader must be told: the signature covers the original bytes, so it cannot follow. */
const converted = (why: string, original: string) =>
  console.warn(
    `Rewritten: ${why}. That drops any Content Credentials (C2PA) in the file; ${original} still has them.`,
  )

/** Gets the picture under the gate's limit, untouched when it already is. */
function finishImage(dir: string, name: string, extension: string): string {
  const file = `${name}.${extension}`
  const size = Bun.file(join(dir, file)).size
  if (extension === 'svg' || size <= MEDIA_IMAGE_MAX_BYTES) return file
  const original = `original.${extension}`
  copyFileSync(join(dir, file), join(dir, original))
  const output = `${name}.jpg`
  for (const quality of ['3', '6', '10']) {
    ffmpeg('-i', join(dir, original), '-frames:v', '1', '-q:v', quality, join(dir, output))
    if (Bun.file(join(dir, output)).size <= MEDIA_IMAGE_MAX_BYTES) break
  }
  converted('the picture was over 500 KB', original)
  return output
}

/** Leaves the clip silent and under the limit, untouched when it already is. */
function finishVideo(dir: string, name: string, seconds: number) {
  const file = `${name}.mp4`
  const path = join(dir, file)
  // Audio was switched off in the request. The captions say there is no sound, so make sure.
  const hasAudio =
    run(
      'ffprobe',
      '-v',
      'error',
      '-select_streams',
      'a',
      '-show_entries',
      'stream=index',
      '-of',
      'csv=p=0',
      path,
    ) !== ''
  const tooHeavy = Bun.file(path).size > MEDIA_VIDEO_MAX_BYTES
  if (hasAudio || tooHeavy) {
    copyFileSync(path, join(dir, 'original.mp4'))
    const codec = tooHeavy
      ? ['-c:v', 'libx264', '-crf', '26', '-pix_fmt', 'yuv420p']
      : ['-c:v', 'copy']
    ffmpeg('-i', join(dir, 'original.mp4'), '-an', ...codec, '-movflags', '+faststart', path)
    converted(tooHeavy ? 'the clip was over 8 MB' : 'the clip came with sound', 'original.mp4')
  }
  const poster = `${name}.poster.jpg`
  ffmpeg('-i', path, '-frames:v', '1', '-q:v', '4', join(dir, poster))
  const length = Number(
    run('ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path),
  )
  const captions = `${name}.vtt`
  writeFileSync(join(dir, captions), silentCaptions(length || seconds))
  return { file, poster, captions }
}

function finish(plan: Plan, bytes: Uint8Array, alt?: string) {
  const { name } = plan
  const dir = join(REVIEW, name)
  mkdirSync(dir, { recursive: true })
  // By content: the vector model's own examples are JPEGs.
  const extension = mediaFormat(bytes) ?? 'bin'
  writeFileSync(join(dir, `${name}.${extension}`), bytes)
  if (extension === 'bin' || (plan.model.output === 'video') !== (extension === 'mp4'))
    throw new Error(
      `expected a ${plan.model.output}; look at .media-review/${name}/${name}.${extension}`,
    )
  const made =
    plan.model.output === 'video'
      ? finishVideo(dir, name, plan.seconds)
      : { file: finishImage(dir, name, extension) }
  const draft: Draft = {
    use: plan.use,
    model: plan.model.id,
    prompt: plan.prompt,
    createdAt: new Date().toISOString().slice(0, 10),
    ...made,
    alt,
  }
  writeFileSync(join(dir, 'draft.json'), `${JSON.stringify(draft, null, 2)}\n`)
  console.info(`
Waiting for a person: .media-review/${name}/${made.file}
Look for people, hands, lettering, logos, screens, and anything that reads as a claim. Then:
  bun run media:generate accept ${name} --reviewed-by "<who looked>"${alt ? '' : ' --alt "<what it shows>"'}`)
}

async function generate(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      use: { type: 'string' },
      name: { type: 'string' },
      prompt: { type: 'string' },
      seconds: { type: 'string' },
      raster: { type: 'boolean' },
      ref: { type: 'string' },
      alt: { type: 'string' },
      'confirm-usd': { type: 'string' },
    },
  })
  const pending = new Set(existsSync(REVIEW) ? readdirSync(REVIEW) : [])
  const ref = values.ref === undefined ? undefined : new Uint8Array(readFileSync(values.ref))
  const plan = planGeneration({ ...values, ref }, readManifest(), pending)

  console.info(`model:  ${plan.model.id}
price:  ${plan.model.price}; at most $${plan.maxUsd.toFixed(2)} for this call
prompt: ${plan.prompt}`)
  const stale = stalePrices(new Date())
  if (stale) console.warn(stale)

  const budget = values['confirm-usd']
  if (budget === undefined) {
    console.info(
      `\nDry run: nothing was sent. To spend, add --confirm-usd ${plan.maxUsd.toFixed(2)}`,
    )
    return
  }
  checkBudget(plan, budget)
  const credentials = readCredentials(process.env)
  // Before paying, not after.
  for (const tool of ['ffmpeg', 'ffprobe'])
    if (!Bun.which(tool)) throw new Refusal(`refused (tools): install ${tool} first`)

  console.info('\nGenerating. This is one paid call and can take a few minutes.')
  const bytes = await runModel(plan, credentials, fetch)
  try {
    finish(plan, bytes, values.alt)
  } catch (error) {
    throw new Error(`paid for and saved in .media-review/${plan.name}, but not finished`, {
      cause: error,
    })
  }
}

function accept(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { 'reviewed-by': { type: 'string' }, alt: { type: 'string' } },
  })
  const [name = ''] = positionals
  const dir = join(REVIEW, name)
  if (!/^[a-z0-9-]+$/.test(name) || !existsSync(join(dir, 'draft.json')))
    throw new Refusal(`refused (review folder): nothing called "${name}" is waiting for review`)

  const draft: Draft = JSON.parse(readFileSync(join(dir, 'draft.json'), 'utf8'))
  const { manifest, files } = acceptDraft({
    name,
    draft,
    reviewedBy: values['reviewed-by'] ?? '',
    alt: values.alt,
    manifest: readManifest(),
    review: new Map(readdirSync(dir).map((file) => [file, readFileSync(join(dir, file))])),
    published: new Map(
      walk(join(PUBLIC, 'media'), { missingOk: true }).map((file) => [
        `/${relative(PUBLIC, file).split(sep).join('/')}`,
        readFileSync(file),
      ]),
    ),
  })
  mkdirSync(join(PUBLIC, 'media'), { recursive: true })
  for (const [path, bytes] of files) writeFileSync(join(PUBLIC, path), bytes)
  writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`)
  console.info(
    `Published ${[...files.keys()].join(', ')} and listed "${name}" in media.json. .media-review/${name} can go.`,
  )
}

try {
  const [verb, ...rest] = process.argv.slice(2)
  if (verb === 'accept') accept(rest)
  else await generate(process.argv.slice(2))
} catch (error) {
  console.error(`media:generate: ${error instanceof Error ? error.message : String(error)}`)
  if (error instanceof Error && error.cause) console.error(String(error.cause))
  process.exit(1)
}
