import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

type Row = Record<string, any>
export interface Request { method: string; path: string; body: any }

/** A tiny stand-in for Cloudflare's API, with one account `acc` that has the domain example.com. */
export async function startCloudflare(over: Partial<State> = {}) {
  const state: State = {
    buckets: {}, apps: [], presets: [], organization: { auth_domain: 'team.cloudflareaccess.com' }, providers: [], accessApps: [], secrets: null, bindings: ['SESSIONS', 'LIBRARY'], tokens: [], domains: [], dns: [], fail: {}, ...over,
  }
  const requests: Request[] = []
  const server = createServer(async (req, res) => {
    let text = ''
    for await (const part of req) text += part
    const url = new URL(req.url!, 'http://x')
    const body = text ? JSON.parse(text) : undefined
    const path = url.pathname.replace('/accounts/acc', '')
    const method = req.method!
    if (method !== 'GET') requests.push({ method, path, body })
    const send = (result: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      const ok = status < 400
      // RealtimeKit answers with `data`, everything else with `result`.
      res.end(JSON.stringify(ok ? { success: true, [path.startsWith('/realtime') ? 'data' : 'result']: result } : { success: false, errors: [result] }))
    }
    const missing = () => send({ code: 1, message: 'not found' }, 404)
    if (req.headers.authorization !== 'Bearer setup-token') return send({ code: 10000, message: 'Authentication error' }, 403)
    const failure = state.fail[`${method} ${path}`]
    if (failure) return send(failure, 403)
    const add = (list: Row[], row: Row) => (list.push(row), send(row))
    const bucket = /^\/r2\/buckets\/([^/]+)(\/lifecycle)?$/.exec(path)
    if (path === '/zones') return send(url.searchParams.get('name') === 'example.com' ? [{ id: 'zone', name: 'example.com', account: { id: 'acc' } }] : [])
    if (path === '/zones/zone/dns_records') return send(state.dns.filter((r) => r.name === url.searchParams.get('name')))
    if (path === '/workers/domains') return send(state.domains.filter((d) => d.hostname === url.searchParams.get('hostname')))
    if (path === '/r2/buckets' && method === 'POST') return (state.buckets[body.name] = []), send(body)
    if (bucket) {
      const rules = state.buckets[bucket[1]!]
      if (!rules) return missing()
      if (method === 'DELETE') return delete state.buckets[bucket[1]!], send({})
      if (method === 'PUT') state.buckets[bucket[1]!] = body.rules
      return send(bucket[2] ? { rules } : { name: bucket[1] })
    }
    if (path === '/realtime/kit/apps') return method === 'POST' ? (state.apps.push({ id: 'app-1', ...body }), send({ app: state.apps.at(-1) })) : send(state.apps)
    if (path === '/realtime/kit/app-1/presets') return method === 'POST' ? add(state.presets, body) : send(state.presets)
    if (path.startsWith('/access/') && !state.organization) return send({ code: 9999, message: 'access.api.error.not_enabled' }, 403)
    if (path === '/access/organizations') return send(state.organization)
    if (path === '/access/identity_providers') return method === 'POST' ? add(state.providers, { id: 'otp', ...body }) : send(state.providers)
    if (path === '/access/apps') return method === 'POST' ? add(state.accessApps, { id: 'a', aud: 'audience', ...body }) : send(state.accessApps)
    if (/^\/workers\/scripts\/[^/]+\/secrets$/.test(path)) return state.secrets ? send(state.secrets.map((name) => ({ name }))) : missing()
    const secret = /^\/workers\/scripts\/[^/]+\/secrets\/(.+)$/.exec(path)
    if (secret && method === 'DELETE') {
      if (!state.secrets?.includes(secret[1]!)) return missing()
      return (state.secrets = state.secrets.filter((s) => s !== secret[1])), send({})
    }
    if (/^\/workers\/scripts\/[^/]+\/settings$/.test(path)) return send({ bindings: state.bindings.map((name) => ({ name, type: 'durable_object_namespace' })) })
    if (path === '/tokens/permission_groups')
      return send(['Realtime Write', 'Workers R2 Storage Bucket Item Write', 'Workers R2 Storage Bucket Item Read'].map((name) => ({ id: `id of ${name}`, name })))
    if (path === '/tokens') return add(state.tokens, { ...body, id: `token-${state.tokens.length + 1}`, value: `value-${state.tokens.length + 1}` })
    if (path.startsWith('/tokens/') && method === 'DELETE') return (state.tokens = state.tokens.filter((t) => t.id !== path.slice(8))), send({})
    missing()
  })
  await new Promise<void>((resolve) => server.listen(0, resolve))
  return { url: `http://localhost:${(server.address() as AddressInfo).port}`, state, requests, close: () => server.close() }
}

interface State {
  buckets: Record<string, Row[]>
  apps: Row[]
  presets: Row[]
  organization: Row | null
  providers: Row[]
  accessApps: Row[]
  /** Null while there is no such Worker. */
  secrets: string[] | null
  /** The names of that Worker's Durable Objects. */
  bindings: string[]
  tokens: Row[]
  domains: Row[]
  dns: Row[]
  /** Answers with this error, by `METHOD /path`. */
  fail: Record<string, { code: number; message: string }>
}
