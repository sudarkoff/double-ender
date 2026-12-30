// The minimal upload API for build step 1. It has one shared token and no sessions.
// Plan 2 replaces everything here except the chunk route and its headers.

export { Session } from './session.ts'

interface Env {
  BUCKET: R2Bucket
  /** A secret. Without it every request is refused. */
  DEV_TOKEN?: string
}

const MAX_CHUNK = 20 * 1024 * 1024
const MAX_RECORD = 64 * 1024
const ID = /^[A-Za-z0-9_-]{1,64}$/
const SEQ = /^\d{1,8}$/
const SHA256 = /^[0-9a-f]{64}$/
const MS = /^\d{1,16}(\.\d+)?$/

class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function check(value: string | null | undefined, pattern: RegExp, name: string): string {
  if (!value || !pattern.test(value)) throw new HttpError(400, `Bad ${name}`)
  return value
}

async function isAllowed(request: Request, env: Env): Promise<boolean> {
  if (!env.DEV_TOKEN) return false
  const hash = (text: string) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  const [given, expected] = await Promise.all([
    hash(request.headers.get('Authorization') ?? ''),
    hash(`Bearer ${env.DEV_TOKEN}`),
  ])
  return crypto.subtle.timingSafeEqual(given, expected)
}

async function putChunk(request: Request, env: Env, session: string, track: string, seq: string): Promise<Response> {
  const header = (name: string, pattern: RegExp) => check(request.headers.get(name), pattern, name)
  const take = header('X-Take', ID)
  const participant = header('X-Participant', ID)
  const sha256 = header('X-Sha256', SHA256)
  const startMs = header('X-Start-Ms', MS)
  const endMs = header('X-End-Ms', MS)
  const length = request.headers.get('Content-Length')
  if (!length) throw new HttpError(411, 'Content-Length is required')
  if (Number(length) > MAX_CHUNK) throw new HttpError(413, 'Chunk is too large')
  if (!request.body) throw new HttpError(400, 'Empty chunk')

  const key = `rec/${session}/${take}/${participant}/${track}/${seq.padStart(8, '0')}`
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
    const existing = await env.BUCKET.head(key)
    if (existing?.customMetadata?.sha256 !== sha256) throw new HttpError(409, 'Different bytes are already stored')
  }
  return Response.json({ key })
}

async function putRecord(request: Request, env: Env, session: string, track?: string): Promise<Response> {
  const text = await request.text()
  if (text.length > MAX_RECORD) throw new HttpError(413, 'Record is too large')
  let record: Record<string, unknown>
  try {
    record = Object(JSON.parse(text))
  } catch {
    throw new HttpError(400, 'Bad JSON')
  }
  check(typeof record.kind === 'string' ? record.kind : null, /^(cam|mic)$/, 'kind')
  const id = (name: string) => check(typeof record[name] === 'string' ? record[name] : null, ID, name)
  const [trackId, takeId, participantId] = [id('trackId'), id('takeId'), id('participantId')]
  if (id('sessionId') !== session || (track && trackId !== track)) throw new HttpError(400, 'Record does not match its address')
  await env.BUCKET.put(`rec/${session}/${takeId}/${participantId}/${trackId}.json`, JSON.stringify(record))
  return Response.json({})
}

async function listTake(env: Env, session: string, take: string): Promise<Response> {
  const objects: R2Object[] = []
  let cursor: string | undefined
  do {
    const page = await env.BUCKET.list({ prefix: `rec/${session}/${take}/`, include: ['customMetadata'], cursor })
    objects.push(...page.objects)
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)

  const records = objects.filter((o) => o.key.endsWith('.json'))
  const tracks = await Promise.all(
    records.map(async ({ key }) => {
      const prefix = key.replace(/\.json$/, '/')
      const chunks = objects
        .filter((o) => o.key.startsWith(prefix))
        .map((o) => ({
          seq: Number(o.key.slice(prefix.length)),
          key: o.key,
          size: o.size,
          sha256: o.customMetadata?.sha256,
          startMs: Number(o.customMetadata?.startMs),
          endMs: Number(o.customMetadata?.endMs),
        }))
      const record = await (await env.BUCKET.get(key))?.json<object>()
      return { ...record, chunks }
    }),
  )
  return Response.json({ tracks })
}

async function getObject(env: Env, key: string | null): Promise<Response> {
  if (!key?.startsWith('rec/')) throw new HttpError(400, 'Bad key')
  const object = await env.BUCKET.get(key)
  if (!object) throw new HttpError(404, 'Not found')
  return new Response(object.body, { headers: { 'Content-Type': 'application/octet-stream' } })
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'Not found')
  if (!(await isAllowed(request, env))) throw new HttpError(401, 'Bad token')
  if (request.method === 'GET' && url.pathname === '/api/object') return getObject(env, url.searchParams.get('key'))

  const [, , s, sessionId, kind, id, action, seq, ...rest] = url.pathname.split('/')
  if (s !== 's' || rest.length > 0) throw new HttpError(404, 'Not found')
  const session = check(sessionId, ID, 'session')
  const shape = `${request.method} ${kind}${id === undefined ? '' : '/:id'}${action === undefined ? '' : `/${action}`}${seq === undefined ? '' : '/:seq'}`
  switch (shape) {
    case 'POST tracks':
      return putRecord(request, env, session)
    case 'POST tracks/:id/complete':
      return putRecord(request, env, session, check(id, ID, 'track'))
    case 'PUT tracks/:id/chunks/:seq':
      return putChunk(request, env, session, check(id, ID, 'track'), check(seq, SEQ, 'number'))
    case 'GET takes/:id':
      return listTake(env, session, check(id, ID, 'take'))
    default:
      throw new HttpError(404, 'Not found')
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      return await route(request, env)
    } catch (error) {
      if (error instanceof HttpError) return new Response(error.message, { status: error.status })
      console.error(error)
      return new Response('Something went wrong', { status: 500 })
    }
  },
} satisfies ExportedHandler<Env>
