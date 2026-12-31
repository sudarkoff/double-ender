import { env, exports } from 'cloudflare:workers'
import { expect } from 'vitest'
import type { SessionState, ToBrowser, ToServer } from '../../src/shared/protocol.ts'

export const HOST = 'host-token'

export const call = (path: string, token: string, init: RequestInit = {}) =>
  exports.default.fetch(new Request(`https://x.test${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } }))

export async function status(response: Promise<Response>) {
  const res = await response
  await res.text()
  return res.status
}

export const host = (path: string, method = 'POST', body?: unknown) =>
  call(`/host/api/sessions${path}`, HOST, { method, ...(body !== undefined && { body: JSON.stringify(body) }) })

export async function json<T>(response: Promise<Response>): Promise<T> {
  const res = await response
  expect(res.status).toBe(200)
  return res.json<T>()
}

export interface Member {
  sessionId: string
  participantId: string
  secret: string
}

/** A session with a host and one guest, Sam, who has agreed. */
export async function newSession() {
  const { sessionId, invites } = await json<{ sessionId: string; invites: { participantId: string; name: string; token: string }[] }>(
    host('', 'POST', { title: 'Sam, on running a team', hostName: 'George', guests: ['Sam'] }),
  )
  const joined = await json<Omit<Member, 'sessionId'>>(host(`/${sessionId}/join`))
  const { token } = invites[0]!
  const guest = await json<Member>(guestJoin(token))
  return { sessionId, token, host: { sessionId, ...joined }, guest, session: env.SESSIONS.getByName(sessionId) }
}

export const guestJoin = (token: string, consentTextVersion: unknown = 1) =>
  exports.default.fetch(
    new Request(`https://x.test/guest/api/${token}/join`, { method: 'POST', body: JSON.stringify({ consentTextVersion }) }),
  )

/** Opens a socket and gathers what comes in. */
export async function connect(who: Pick<Member, 'sessionId' | 'secret'>, page: string = crypto.randomUUID()) {
  const headers = { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `double-ender, ${who.secret}, ${page}` }
  const response = await exports.default.fetch(new Request(`https://x.test/api/s/${who.sessionId}/ws`, { headers }))
  expect(response.status).toBe(101)
  const socket = response.webSocket!
  const messages: ToBrowser[] = []
  let closed: number | undefined
  socket.addEventListener('message', (e) => void messages.push(JSON.parse(e.data as string)))
  socket.addEventListener('close', (e) => void (closed = e.code))
  socket.accept()
  const send = (message: ToServer | string) => socket.send(typeof message === 'string' ? message : JSON.stringify(message))
  let pings = 0
  /** Waits until the server has handled all that was sent before, and returns the latest state. */
  const state = async (): Promise<SessionState> => {
    const sentAt = ++pings
    send({ type: 'ping', sentAt })
    await expect.poll(() => messages.some((m) => m.type === 'pong' && m.sentAt === sentAt)).toBe(true)
    return messages.filter((m) => m.type === 'state').at(-1)!.state
  }
  return { socket, messages, send, state, closed: () => closed }
}
