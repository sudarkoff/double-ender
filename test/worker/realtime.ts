import { vi } from 'vitest'

export interface ApiCall {
  method: string
  path: string
  auth: string | null
  body: Record<string, any>
}

/** Stands in for RealtimeKit's REST API. */
export function fakeRealtime() {
  const calls: ApiCall[] = []
  const api = {
    calls,
    /** Answers instead of the usual one, for example to fail or to wait. */
    answer: undefined as ((call: ApiCall) => Response | undefined | Promise<Response | undefined>) | undefined,
    /** Status by recording. */
    recordings: new Map<string, string>(),
    to: (method: string, path: RegExp) => calls.filter((c) => c.method === method && path.test(c.path)),
  }
  const reply = (data: unknown) => Response.json({ success: true, data })
  const real = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.hostname !== 'api.cloudflare.com') return real(request)
    const base = '/client/v4/accounts/account/realtime/kit/app'
    if (!url.pathname.startsWith(base)) return new Response('Wrong address', { status: 404 })
    const text = await request.text()
    const call: ApiCall = { method: request.method, path: url.pathname.slice(base.length), auth: request.headers.get('Authorization'), body: text ? JSON.parse(text) : {} }
    calls.push(call)
    const special = await api.answer?.(call)
    if (special) return special
    const [, area, id, action] = call.path.split('/')
    if (area === 'meetings' && !id) return reply({ id: `meeting-${api.to('POST', /^\/meetings$/).length}` })
    if (action === 'participants') return reply({ id: `person-${call.body.custom_participant_id}`, token: `token-${calls.length}` })
    if (area === 'recordings' && call.method === 'POST') {
      const recording = `recording-${api.recordings.size + 1}`
      api.recordings.set(recording, 'RECORDING')
      return reply({ id: recording, status: 'INVOKED' })
    }
    if (area === 'recordings' && id === 'active-recording') {
      const active = [...api.recordings].find(([, status]) => status === 'RECORDING')
      return active ? reply({ id: active[0], status: active[1] }) : new Response('{}', { status: 404 })
    }
    if (area === 'recordings' && call.method === 'PUT') {
      api.recordings.set(id!, 'UPLOADED')
      return reply({ id, status: 'UPLOADING' })
    }
    if (area === 'recordings') return reply({ id, status: api.recordings.get(id!) })
    return reply({})
  })
  return api
}
