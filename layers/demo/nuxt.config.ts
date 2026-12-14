// The demo layer: tooling only. It records product demo videos from a spec
// (layers/demo/scripts/demo.ts) and adds nothing to the app or the Worker: no
// pages, routes, plugins or config. It is a layer so a fork takes it, and its
// updates, with `bun run layers:pull demo`. Docs: .claude/docs/demo.md.
export default defineNuxtConfig({
  $meta: { name: 'demo' },
})
