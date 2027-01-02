import { requireHost } from './access.ts'
import type { Env } from './env.ts'
import { accept, bearer, check, HttpError, ID, readJson, readRecord, readText } from './http.ts'
import { MAX_GUESTS } from '../shared/protocol.ts'

export { Library } from './library.ts'
export { Session } from './session.ts'

const TOKEN = /^([A-Za-z0-9_-]{1,64})\.([0-9a-f]{32})$/

const MAX_CHUNK = 20 * 1024 * 1024
const SEQ = /^\d{1,8}$/
const SHA256 = /^[0-9a-f]{64}$/
const MS = /^\d{1,16}(\.\d+)?$/

async function putChunk(request: Request, env: Env, sessionId: string, trackId: string, seq: number): Promise<Response> {
  const caller = { secret: bearer(request) }
  const header = (name: string, pattern: RegExp) => check(request.headers.get(name), pattern, name)
  const sha256 = header('X-Sha256', SHA256)
  const startMs = header('X-Start-Ms', MS)
  const endMs = header('X-End-Ms', MS)
  const length = request.headers.get('Content-Length')
  if (!length) throw new HttpError(411, 'Content-Length is required')
  if (Number(length) > MAX_CHUNK) throw new HttpError(413, 'Chunk is too large')

  const session = env.SESSIONS.getByName(sessionId)
  const { key, have } = accept(await session.checkChunk(caller, trackId, seq, sha256))
  if (have) return Response.json({})
  if (!request.body) throw new HttpError(400, 'Empty chunk')

  let stored: R2Object | null
  try {
    // The condition makes the first upload of a number win, even against a simultaneous one.
    stored = await env.BUCKET.put(key, request.body, {
      sha256,
      onlyIf: new Headers({ 'If-None-Match': '*' }),
      customMetadata: { sha256, startMs, endMs },
    })
  } catch (error) {
    if (/checksum|sha-?256|10037/i.test(String(error))) throw new HttpError(400, 'Bytes do not match X-Sha256')
    throw error
  }
  if (!stored) {
    // It got here before, but the session never heard of it.
    stored = await env.BUCKET.head(key)
    if (stored?.customMetadata?.sha256 !== sha256) throw new HttpError(409, 'Different bytes are already stored')
  }

  const chunk = { seq, bytes: stored.size, sha256, startMs: Number(startMs), endMs: Number(endMs) }
  const answer = await session.recordChunk(caller, trackId, chunk)
  // The session was deleted while this was uploading.
  if (!answer.ok && answer.status === 410) await env.BUCKET.delete(key)
  accept(answer)
  return Response.json({})
}

async function createSession(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request)
  const title = readText(body.title, 200, 'title')
  const hostName = readText(body.hostName, 80, 'hostName')
  if (!Array.isArray(body.guests) || body.guests.length > MAX_GUESTS) throw new HttpError(400, 'Bad guests')
  const names = body.guests.map((name) => readText(name, 80, 'guest name'))
  const sessionId = `s_${crypto.randomUUID()}`
  const session = env.SESSIONS.getByName(sessionId)
  await session.create(sessionId, title, hostName)
  await env.LIBRARY.getByName('all').add(sessionId)
  const invites = []
  for (const name of names) {
    const { participantId, token } = accept(await session.invite(name))
    invites.push({ participantId, name, token: `${sessionId}.${token}` })
  }
  return Response.json({ sessionId, invites })
}

async function listSessions(env: Env): Promise<Response> {
  const ids = await env.LIBRARY.getByName('all').list()
  const answers = await Promise.all(ids.map((id) => env.SESSIONS.getByName(id).summary()))
  return Response.json(answers.flatMap((answer) => {
    if (!answer.ok) return []
    const { ok: _, ...summary } = answer
    return [summary]
  }))
}

async function hostRoute(request: Request, env: Env, path: string[]): Promise<Response> {
  await requireHost(request, env)
  const [sessions, id, action, person, ...rest] = path
  if (sessions !== 'sessions' || rest.length > 0) throw new HttpError(404, 'Not found')
  if (id === undefined) {
    if (request.method === 'POST') return createSession(request, env)
    if (request.method === 'GET') return listSessions(env)
    throw new HttpError(404, 'Not found')
  }

  const sessionId = check(id, ID, 'session')
  const session = env.SESSIONS.getByName(sessionId)
  const parts = [action, person && ':id'].filter(Boolean).join('/')
  switch (`${request.method} ${parts}`.trim()) {
    case 'DELETE':
      accept(await session.remove(new URL(request.url).searchParams.get('only') === 'empty'))
      await env.LIBRARY.getByName('all').remove(sessionId)
      return Response.json({})
    case 'PUT':
      accept(await session.retitle(readText((await readJson(request)).title, 200, 'title')))
      return Response.json({})
    case 'POST join': {
      const { participantId, secret } = accept(await session.joinHost())
      return Response.json({ participantId, secret })
    }
    case 'POST finish':
      accept(await session.finish())
      return Response.json({})
    case 'GET stats':
      return Response.json({ people: accept(await session.stats()).people })
    case 'GET clip': {
      const query = new URL(request.url).searchParams
      const [from, to] = ['from', 'to'].map((name) => Number(check(query.get(name), MS, name)))
      return Response.json({ tracks: accept(await session.clip(from!, to!)).tracks })
    }
    case 'GET pieces/:id': {
      const seq = Number(check(new URL(request.url).searchParams.get('seq'), SEQ, 'number'))
      const object = await env.BUCKET.get(accept(await session.pieceKey(check(person, ID, 'track'), seq)).key)
      if (!object) throw new HttpError(404, 'Not found')
      return new Response(object.body, { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, max-age=3600' } })
    }
    case 'POST invites': {
      const { participantId, token } = accept(await session.invite(readText((await readJson(request)).name, 80, 'name')))
      return Response.json({ participantId, token: `${sessionId}.${token}` })
    }
    case 'PUT people/:id':
      accept(await session.rename(check(person, ID, 'person'), readText((await readJson(request)).name, 80, 'name')))
      return Response.json({})
    case 'POST invites/:id':
      return Response.json({ token: `${sessionId}.${accept(await session.renewInvite(check(person, ID, 'person'))).token}` })
    case 'DELETE invites/:id':
      accept(await session.revokeInvite(check(person, ID, 'person')))
      return Response.json({})
    default:
      throw new HttpError(404, 'Not found')
  }
}

/** What a guest's link opens before their browser has its own secret. */
async function guestRoute(request: Request, env: Env, path: string[]): Promise<Response> {
  const [link, action, ...rest] = path
  const [, sessionId, token] = TOKEN.exec(link ?? '') ?? []
  if (!sessionId || !token || rest.length > 0) throw new HttpError(404, 'Not found')
  const session = env.SESSIONS.getByName(sessionId)
  if (request.method === 'GET' && action === undefined) {
    const { participantId, hostName, guestName, ended } = accept(await session.lookUp(token))
    return Response.json({ sessionId, participantId, hostName, guestName, ended })
  }
  if (request.method === 'POST' && action === 'join') {
    const { consentTextVersion } = await readJson(request)
    const { participantId, secret } = accept(await session.joinGuest(token, consentTextVersion as number))
    return Response.json({ sessionId, participantId, secret })
  }
  throw new HttpError(404, 'Not found')
}

async function browserRoute(request: Request, env: Env, path: string[]): Promise<Response> {
  const [s, id, tracks, track, action, seq, ...rest] = path
  if (s === 's' && tracks === 'ws' && track === undefined) {
    if (request.headers.get('Upgrade') !== 'websocket') throw new HttpError(426, 'Expected a WebSocket')
    return env.SESSIONS.getByName(check(id, ID, 'session')).fetch(request)
  }
  if (s === 's' && tracks === 'call' && track === undefined && request.method === 'POST') {
    const { token } = accept(await env.SESSIONS.getByName(check(id, ID, 'session')).joinCall({ secret: bearer(request) }))
    return Response.json({ token })
  }
  if (s === 's' && tracks === 'name' && track === undefined && request.method === 'POST') {
    const name = readText((await readJson(request)).name, 80, 'name')
    accept(await env.SESSIONS.getByName(check(id, ID, 'session')).renameSelf({ secret: bearer(request) }, name))
    return Response.json({})
  }
  if (s !== 's' || tracks !== 'tracks' || rest.length > 0) throw new HttpError(404, 'Not found')
  const sessionId = check(id, ID, 'session')
  const session = env.SESSIONS.getByName(sessionId)
  const parts = [track !== undefined && ':id', action, seq !== undefined && ':seq'].filter(Boolean).join('/')
  switch (`${request.method} ${parts}`.trim()) {
    case 'POST':
      accept(await session.registerTrack({ secret: bearer(request) }, await readRecord(request, sessionId)))
      return Response.json({})
    case 'POST :id/complete': {
      const record = await readRecord(request, sessionId, check(track, ID, 'track'))
      accept(await session.completeTrack({ secret: bearer(request) }, record))
      return Response.json({})
    }
    case 'PUT :id/chunks/:seq':
      return putChunk(request, env, sessionId, check(track, ID, 'track'), Number(check(seq, SEQ, 'number')))
    default:
      throw new HttpError(404, 'Not found')
  }
}

const PAGE_HEADERS = {
  // A guest's address holds their token.
  'Referrer-Policy': 'no-referrer',
  // RealtimeKit talks to one address, and keeps time in a worker that it makes from a blob.
  'Content-Security-Policy':
    "default-src 'self'; connect-src 'self' https://api.realtime.cloudflare.com wss://api.realtime.cloudflare.com; font-src 'self' data:; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-cache',
}

async function page(request: Request, env: Env, name: 'host' | 'guest'): Promise<Response> {
  const built = await env.ASSETS.fetch(new Request(new URL(`/${name}`, request.url)))
  return new Response(request.method === 'HEAD' ? null : built.body, { status: built.status, headers: { ...Object.fromEntries(built.headers), ...PAGE_HEADERS } })
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      const [, area, ...path] = new URL(request.url).pathname.split('/')
      if (area === 'host' && path[0] === 'api') return await hostRoute(request, env, path.slice(1))
      if (area === 'guest' && path[0] === 'api') return await guestRoute(request, env, path.slice(1))
      if (area === 'api') return await browserRoute(request, env, path)
      if (['GET', 'HEAD'].includes(request.method)) {
        if (area === '') return Response.redirect(new URL('/host', request.url).href)
        if ((area === 'host' || area === 'guest') && path.length <= 1) return await page(request, env, area)
      }
      throw new HttpError(404, 'Not found')
    } catch (error) {
      if (error instanceof HttpError) return new Response(error.message, { status: error.status })
      console.error(error)
      return new Response('Something went wrong', { status: 500 })
    }
  },
} satisfies ExportedHandler<Env>
