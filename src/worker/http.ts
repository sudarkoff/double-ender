import type { TrackRecord } from '../recorder/types.ts'
import type { Refusal } from './session.ts'

const MAX_JSON = 64 * 1024
export const ID = /^[A-Za-z0-9_-]{1,64}$/

export class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function check(value: unknown, pattern: RegExp, name: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new HttpError(400, `Bad ${name}`)
  return value
}

export function bearer(request: Request): string {
  const token = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '')?.[1]
  if (!token) throw new HttpError(401, 'Missing token')
  return token
}

/** Compares in constant time. A secret that isn't set matches nothing. */
export async function isToken(given: string, expected: string | undefined): Promise<boolean> {
  if (!expected) return false
  const hash = (text: string) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return crypto.subtle.timingSafeEqual(await hash(given), await hash(expected))
}

const REASONS = {
  400: 'Bad request',
  401: 'Not a member of this session',
  403: 'Not yours',
  404: 'Not found',
  409: 'Conflict',
  410: 'This session was deleted',
  413: 'Too much',
  423: 'It is too late to upload to this session',
  502: 'The live call can’t be reached',
  503: 'The live call isn’t set up',
}

/** Turns a refusal from the session into its HTTP error. */
export function accept<A extends { ok: true } | Refusal>(answer: A): Extract<A, { ok: true }> {
  if (!answer.ok) throw new HttpError(answer.status, REASONS[answer.status])
  return answer as Extract<A, { ok: true }>
}

export async function readJson(request: Request): Promise<Record<string, unknown>> {
  // Counted while reading, so that a stranger can't fill the memory.
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  for await (const part of request.body ?? []) {
    bytes += part.byteLength
    if (bytes > MAX_JSON) throw new HttpError(413, 'Too large')
    text += decoder.decode(part, { stream: true })
  }
  text += decoder.decode()
  try {
    return Object(JSON.parse(text))
  } catch {
    throw new HttpError(400, 'Bad JSON')
  }
}

/** A name or title. Control characters are refused, because people and agents read these in a terminal too. */
export function readText(value: unknown, max: number, name: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text || text.length > max || /\p{Cc}/u.test(text)) throw new HttpError(400, `Bad ${name}`)
  return text
}

function readClock(value: unknown): TrackRecord['clock'] {
  if (value === null || value === undefined) return null
  const { offsetMs, roundTripMs } = Object(value)
  if (!Number.isFinite(offsetMs) || !Number.isFinite(roundTripMs)) throw new HttpError(400, 'Bad clock')
  return { offsetMs, roundTripMs }
}

export async function readRecord(request: Request, sessionId: string, trackId?: string): Promise<TrackRecord> {
  const r = await readJson(request)
  const record: TrackRecord = {
    trackId: check(r.trackId, ID, 'trackId'),
    sessionId: check(r.sessionId, ID, 'sessionId'),
    takeId: check(r.takeId, ID, 'takeId'),
    participantId: check(r.participantId, ID, 'participantId'),
    kind: check(r.kind, /^(cam|mic)$/, 'kind') as TrackRecord['kind'],
    mimeType: check(r.mimeType, /^[\x20-\x7e]{1,200}$/, 'mimeType'),
    startedAtMs: r.startedAtMs as number | null,
    lastSeq: r.lastSeq as number,
    ended: r.ended as TrackRecord['ended'],
    clock: readClock(r.clock),
    settings: r.settings as Record<string, unknown>,
  }
  if (record.startedAtMs !== null && !Number.isFinite(record.startedAtMs)) throw new HttpError(400, 'Bad startedAtMs')
  if (!Number.isInteger(record.lastSeq)) throw new HttpError(400, 'Bad lastSeq')
  if (![null, 'stopped', 'interrupted'].includes(record.ended)) throw new HttpError(400, 'Bad ended')
  if (typeof record.settings !== 'object' || record.settings === null) throw new HttpError(400, 'Bad settings')
  if (record.sessionId !== sessionId || (trackId && record.trackId !== trackId))
    throw new HttpError(400, 'Record does not match its address')
  return record
}
