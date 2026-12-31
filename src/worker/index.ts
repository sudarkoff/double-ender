import type { Env } from './env.ts'
import { accept, bearer, check, HttpError, ID, isToken, readRecord } from './http.ts'

export { Session } from './session.ts'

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

async function hostRoute(request: Request, env: Env, path: string[]): Promise<Response> {
  if (!(await isToken(bearer(request), env.HOST_TOKEN))) throw new HttpError(401, 'Bad token')
  const [sessions, id, action, takeId, stop, ...rest] = path
  if (sessions !== 'sessions' || rest.length > 0) throw new HttpError(404, 'Not found')
  if (id === undefined) {
    if (request.method !== 'POST') throw new HttpError(404, 'Not found')
    const sessionId = `s_${crypto.randomUUID()}`
    const session = env.SESSIONS.getByName(sessionId)
    await session.create(sessionId)
    const { participantId, secret } = accept(await session.addParticipant({ role: 'host', name: 'Host' }))
    return Response.json({ sessionId, participantId, secret })
  }

  const session = env.SESSIONS.getByName(check(id, ID, 'session'))
  const parts = [action, takeId && ':id', stop].filter(Boolean).join('/')
  switch (`${request.method} ${parts}`.trim()) {
    case 'DELETE':
      accept(await session.remove())
      return Response.json({})
    case 'POST finish':
      accept(await session.finish())
      return Response.json({})
    case 'POST takes':
      return Response.json({ takeId: accept(await session.startTake()).takeId })
    case 'POST takes/:id/stop':
      accept(await session.stopTake(check(takeId, ID, 'take')))
      return Response.json({})
    default:
      throw new HttpError(404, 'Not found')
  }
}

async function browserRoute(request: Request, env: Env, path: string[]): Promise<Response> {
  const [s, id, tracks, track, action, seq, ...rest] = path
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

export default {
  async fetch(request, env): Promise<Response> {
    try {
      const [, area, ...path] = new URL(request.url).pathname.split('/')
      if (area === 'host' && path[0] === 'api') return await hostRoute(request, env, path.slice(1))
      if (area === 'api') return await browserRoute(request, env, path)
      throw new HttpError(404, 'Not found')
    } catch (error) {
      if (error instanceof HttpError) return new Response(error.message, { status: error.status })
      console.error(error)
      return new Response('Something went wrong', { status: 500 })
    }
  },
} satisfies ExportedHandler<Env>
