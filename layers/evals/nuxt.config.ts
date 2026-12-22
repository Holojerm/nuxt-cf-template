// The evals layer: tooling only. It runs a real model against this app's MCP
// worker on this machine (layers/evals/scripts/evals.ts) and adds nothing to the
// app or the deployed Worker: no pages, routes, plugins or config. It is a layer
// so a fork takes it, and its updates, with `bun run layers:pull evals`. The cases
// are the fork's own, in mcp/listing.json and evals/. Docs: .claude/docs/evals.md.
export default defineNuxtConfig({
  $meta: { name: 'evals' },
})
