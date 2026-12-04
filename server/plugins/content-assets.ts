// Gives @nuxt/content's internal dump request the Worker's bindings.
//
// The first content query on a fresh or changed D1 loads the collection's SQL
// dump through an internal fetch to /__nuxt_content/<collection>/sql_dump.txt,
// whose handler reads the dump from `event.req.runtime.cloudflare.env.ASSETS`.
// Under Nitro 3 that internal request carries no runtime, so the handler falls
// back to fetching /dump.<collection>.sql from Nitro, which does not serve
// static files on Workers (the ASSETS binding does). The dump never loads and
// every blog query 500s. The outer request always runs first, so its env is
// the one handed on. In dev there is no Worker env and the fallback works.

type WorkerEnv = Record<string, unknown>
type CloudflareRuntime = { cloudflare?: { env?: WorkerEnv } }

let workerEnv: WorkerEnv | undefined

export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hook('request', (event) => {
    const req = event.req as Request & { runtime?: CloudflareRuntime }
    const env = req.runtime?.cloudflare?.env
    if (env) {
      workerEnv = env
      return
    }
    if (workerEnv && new URL(req.url).pathname.startsWith('/__nuxt_content/')) {
      req.runtime = { ...req.runtime, cloudflare: { ...req.runtime?.cloudflare, env: workerEnv } }
    }
  })
})
