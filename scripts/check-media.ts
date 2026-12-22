// Media gate: `bun run media:check`, wired into `bun run ci`. Holds public/media to media.json:
// nothing unlisted, undescribed, mis-sized, too heavy, unsourced, above the app's policy on
// generated media, or carrying GPS data. Rules: scripts/lib/media-check.ts.

import { existsSync, readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

import { checkMedia, type MediaProblem } from './lib/media-check'
import { walk } from './lib/walk'

const ROOT = resolve(import.meta.dir, '..')
const PUBLIC = join(ROOT, 'public')
const manifestPath = join(ROOT, 'media.json')

const files = new Map(
  walk(join(PUBLIC, 'media'), { missingOk: true, skip: (name) => name.startsWith('.') }).map(
    (file) => [`/${relative(PUBLIC, file).split(sep).join('/')}`, readFileSync(file)] as const,
  ),
)

let problems: MediaProblem[]
try {
  const raw: unknown = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, 'utf8'))
    : undefined
  problems = checkMedia(raw, files)
} catch (error) {
  problems = [{ where: 'media.json', detail: String(error), remedy: 'fix the JSON' }]
}

if (problems.length === 0) {
  console.info(`media:check: ${files.size} file(s) in public/media, all accounted for`)
  process.exit(0)
}

console.error(`\nmedia:check failed: ${problems.length} problem(s)\n`)
for (const { where, detail, remedy } of problems) {
  console.error(`  ${where}`)
  console.error(`    ${detail}`)
  console.error(`    → ${remedy}\n`)
}
console.error('How to add media: .claude/docs/media.md\n')
process.exit(1)
