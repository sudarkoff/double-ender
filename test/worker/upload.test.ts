import { env, exports } from 'cloudflare:workers'
import { beforeEach, expect, test } from 'vitest'

const HOST = 'host-token'
let sessionId: string
let secret: string
let participantId: string
let takeId: string

const call = (path: string, token: string, init: RequestInit = {}) =>
  exports.default.fetch(new Request(`https://x.test${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } }))
async function status(response: Promise<Response>) {
  const res = await response
  await res.text()
  return res.status
}
async function sha256(text: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
}

const record = (over: object = {}) => ({
  trackId: 'mic', sessionId, takeId, participantId, kind: 'mic', mimeType: 'audio/webm;codecs=opus',
  startedAtMs: 1000, lastSeq: -1, ended: null, settings: {}, ...over,
})
const register = (over: object = {}, token = secret, session = sessionId) =>
  status(call(`/api/s/${session}/tracks`, token, { method: 'POST', body: JSON.stringify(record(over)) }))
const complete = (over: object = {}, id = 'mic') =>
  status(call(`/api/s/${sessionId}/tracks/${id}/complete`, secret, { method: 'POST', body: JSON.stringify(record(over)) }))

const chunkHeaders = async (text: string) => ({
  'Content-Length': String(new TextEncoder().encode(text).length),
  'X-Sha256': await sha256(text),
  'X-Start-Ms': '1000',
  'X-End-Ms': '5000',
})
interface Put {
  text?: string
  seq?: string
  track?: string
  token?: string
  headers?: Record<string, string>
}
async function put({ text = 'abc', seq = '0', track = 'mic', token = secret, headers = {} }: Put = {}) {
  const init = { method: 'PUT', body: text, headers: { ...(await chunkHeaders(text)), ...headers } }
  return status(call(`/api/s/${sessionId}/tracks/${track}/chunks/${seq}`, token, init))
}
const key = (seq = 0) => `rec/${sessionId}/${takeId}/${participantId}/mic/${String(seq).padStart(8, '0')}`
const host = (path: string, method = 'POST') => call(`/host/api/sessions${path}`, HOST, { method })

beforeEach(async () => {
  ;({ sessionId, participantId, secret } = await (await host('')).json<Record<string, string>>() as never)
  ;({ takeId } = await (await host(`/${sessionId}/takes`)).json<{ takeId: string }>())
  expect(await register()).toBe(200)
})

test('a chunk is stored under its key with its hash and times', async () => {
  expect(await put()).toBe(200)
  const object = await env.BUCKET.get(key())
  expect(await object?.text()).toBe('abc')
  expect(object?.customMetadata).toEqual({ sha256: await sha256('abc'), startMs: '1000', endMs: '5000' })
})

test('the same chunk again is accepted and not stored twice', async () => {
  await put()
  const before = (await env.BUCKET.head(key()))?.version
  expect(await put()).toBe(200)
  expect((await env.BUCKET.head(key()))?.version).toBe(before)
})

test('different bytes for the same number are refused and the first ones kept', async () => {
  await put()
  expect(await put({ text: 'other' })).toBe(409)
  expect(await (await env.BUCKET.get(key()))?.text()).toBe('abc')
})

test('a chunk that reached R2 but was never recorded is recorded on the retry', async () => {
  const hash = await sha256('abc')
  await env.BUCKET.put(key(), 'abc', { customMetadata: { sha256: hash, startMs: '1000', endMs: '5000' } })
  expect(await put()).toBe(200)
  const check = await env.SESSIONS.getByName(sessionId).checkChunk({ secret }, 'mic', 0, hash)
  expect(check).toMatchObject({ have: true })
  // Bytes in R2 that differ from the ones now offered are a conflict.
  await env.BUCKET.put(key(1), 'zzz', { customMetadata: { sha256: await sha256('zzz') } })
  expect(await put({ seq: '1' })).toBe(409)
})

test('a chunk still uploading when its session is deleted is removed again', async () => {
  const { readable, writable } = new FixedLengthStream(3)
  const headers = await chunkHeaders('abc')
  const upload = status(call(`/api/s/${sessionId}/tracks/mic/chunks/0`, secret, { method: 'PUT', body: readable, headers }))
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(await status(host(`/${sessionId}`, 'DELETE'))).toBe(200)
  const writer = writable.getWriter()
  await writer.write(new TextEncoder().encode('abc'))
  await writer.close()
  expect(await upload).toBe(410)
  expect(await env.BUCKET.head(key())).toBeNull()
  expect(await put({ seq: '1' })).toBe(410)
})

test('bytes that do not match their hash are refused', async () => {
  expect(await put({ headers: { 'X-Sha256': await sha256('something else') } })).toBe(400)
  expect(await env.BUCKET.head(key())).toBeNull()
})

test('size limits', async () => {
  expect(await put({ headers: { 'Content-Length': String(20 * 1024 * 1024 + 1) } })).toBe(413)
  // A streamed body has no known length.
  const { 'Content-Length': _, ...headers } = await chunkHeaders('abc')
  const body = new Response('abc').body!.pipeThrough(new TransformStream())
  expect(await status(call(`/api/s/${sessionId}/tracks/mic/chunks/0`, secret, { method: 'PUT', body, headers }))).toBe(411)
})

test('bad IDs, numbers and headers are refused', async () => {
  const bad: Put[] = [
    { track: 'tr.1' },
    { track: 't'.repeat(65) },
    { seq: '-1' },
    { seq: '1.5' },
    { headers: { 'X-Sha256': 'nope' } },
    { headers: { 'X-Start-Ms': 'soon' } },
  ]
  for (const request of bad) expect([request, await put(request)]).toEqual([request, 400])
  expect(await status(call('/api/s/s%2F1/tracks', secret, { method: 'POST', body: '{}' }))).toBe(400)
})

test('a track record is checked', async () => {
  const bad = [{ sessionId: 'other' }, { takeId: 'a/b' }, { kind: '../../cam' }, { mimeType: 5 }, { startedAtMs: 'x' }, { settings: null }]
  for (const over of bad) expect([over, await register({ trackId: 'new', ...over })]).toEqual([over, 400])
  expect(await complete({ ended: 'stopped', lastSeq: 0 }, 'other')).toBe(400)
  expect(await complete({ ended: 'stopped', lastSeq: 1.5 })).toBe(400)
  expect(await complete({ ended: 'later', lastSeq: 0 })).toBe(400)
  expect(await status(call(`/api/s/${sessionId}/tracks`, secret, { method: 'POST', body: 'not json' }))).toBe(400)
})

test('the host token and browser secrets open only their own doors', async () => {
  const hostRoutes: [string, string][] = [
    ['POST', ''],
    ['POST', `/${sessionId}/takes`],
    ['POST', `/${sessionId}/takes/${takeId}/stop`],
    ['POST', `/${sessionId}/finish`],
    ['DELETE', `/${sessionId}`],
  ]
  for (const token of [secret, 'wrong', '']) {
    for (const [method, path] of hostRoutes)
      expect([method, path, await status(call(`/host/api/sessions${path}`, token, { method }))]).toEqual([method, path, 401])
  }
  for (const token of [HOST, 'wrong', '']) {
    expect(await put({ token })).toBe(401)
    expect(await register({}, token)).toBe(401)
  }
  expect(await register({ sessionId: 'made-up' }, secret, 'made-up')).toBe(404)
})

test('a whole take over HTTP ends in a manifest', async () => {
  await register({ trackId: 'cam', kind: 'cam' })
  await put()
  await put({ track: 'cam', text: 'video' })
  expect(await status(host(`/${sessionId}/takes/${takeId}/stop`))).toBe(200)
  expect(await complete({ ended: 'stopped', lastSeq: 0 })).toBe(200)
  expect(await complete({ trackId: 'cam', kind: 'cam', ended: 'stopped', lastSeq: 0 }, 'cam')).toBe(200)
  const { objects } = await env.BUCKET.list({ prefix: 'ready/' })
  const mine = objects.filter((o) => o.key.includes(sessionId))
  expect(mine).toHaveLength(1)
  expect(await (await env.BUCKET.get(mine[0]!.key))?.json()).toMatchObject({
    status: 'complete',
    tracks: [
      { id: 'mic', chunks: [{ seq: 0, bytes: 3, sha256: await sha256('abc'), startMs: 1000, endMs: 5000 }] },
      { id: 'cam', chunks: [{ bytes: 5 }] },
    ],
  })
})
