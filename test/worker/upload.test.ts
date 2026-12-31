import { env, exports } from 'cloudflare:workers'
import { expect, test } from 'vitest'

const AUTH = { Authorization: 'Bearer test-token' }
const KEY = 'rec/s1/t1/p1/tr1/00000000'

async function sha256(text: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
}

const call = (path: string, init: RequestInit = {}) =>
  exports.default.fetch(new Request(`https://x.test${path}`, { ...init, headers: { ...AUTH, ...init.headers } }))

interface Put {
  text?: string
  path?: string
  headers?: Record<string, string>
}
async function put({ text = 'abc', path = '/api/s/s1/tracks/tr1/chunks/0', headers = {} }: Put = {}) {
  const res = await call(path, {
    method: 'PUT',
    body: text,
    headers: {
      'Content-Length': String(new TextEncoder().encode(text).length),
      'X-Sha256': await sha256(text),
      'X-Start-Ms': '1000',
      'X-End-Ms': '5000',
      'X-Take': 't1',
      'X-Participant': 'p1',
      ...headers,
    },
  })
  await res.text()
  return res.status
}

const record = (over: object = {}) => ({
  trackId: 'tr1',
  sessionId: 's1',
  takeId: 't1',
  participantId: 'p1',
  kind: 'mic',
  mimeType: 'audio/webm;codecs=opus',
  startedAtMs: 1000,
  lastSeq: -1,
  ended: null,
  settings: {},
  ...over,
})
async function post(path: string, body: unknown) {
  const res = await call(path, { method: 'POST', body: JSON.stringify(body) })
  await res.text()
  return res.status
}

test('a chunk is stored under its key with its hash and times', async () => {
  expect(await put()).toBe(200)
  const object = await env.BUCKET.get(KEY)
  expect(await object?.text()).toBe('abc')
  expect(object?.customMetadata).toEqual({ sha256: await sha256('abc'), startMs: '1000', endMs: '5000' })
})

test('the same chunk again is accepted and not stored twice', async () => {
  await put()
  const before = (await env.BUCKET.head(KEY))?.version
  expect(await put()).toBe(200)
  expect((await env.BUCKET.head(KEY))?.version).toBe(before)
})

test('different bytes for the same number are refused and the first ones kept', async () => {
  await put()
  expect(await put({ text: 'other' })).toBe(409)
  expect(await (await env.BUCKET.get(KEY))?.text()).toBe('abc')
})

test('bytes that do not match their hash are refused', async () => {
  const path = '/api/s/s1/tracks/tr1/chunks/7'
  expect(await put({ path, headers: { 'X-Sha256': await sha256('something else') } })).toBe(400)
  expect(await env.BUCKET.head('rec/s1/t1/p1/tr1/00000007')).toBeNull()
})

test('every API route needs the token', async () => {
  for (const headers of [{ Authorization: '' }, { Authorization: 'Bearer wrong' }]) {
    expect(await put({ headers })).toBe(401)
    for (const path of ['/api/s/s1/takes/t1', `/api/object?key=${KEY}`]) {
      const res = await call(path, { headers })
      await res.text()
      expect(res.status).toBe(401)
    }
  }
})

test('size limits', async () => {
  expect(await put({ headers: { 'Content-Length': String(20 * 1024 * 1024 + 1) } })).toBe(413)
  // A streamed body has no known length.
  const res = await call('/api/s/s1/tracks/tr1/chunks/0', {
    method: 'PUT',
    body: new Response('abc').body!.pipeThrough(new TransformStream()),
    headers: { 'X-Sha256': await sha256('abc'), 'X-Start-Ms': '0', 'X-End-Ms': '1', 'X-Take': 't1', 'X-Participant': 'p1' },
  })
  await res.text()
  expect(res.status).toBe(411)
})

test('bad IDs, numbers and headers are refused', async () => {
  const bad: Put[] = [
    { path: '/api/s/s%2F1/tracks/tr1/chunks/0' },
    { path: '/api/s/s1/tracks/tr.1/chunks/0' },
    { path: `/api/s/${'s'.repeat(65)}/tracks/tr1/chunks/0` },
    { path: '/api/s/s1/tracks/tr1/chunks/-1' },
    { path: '/api/s/s1/tracks/tr1/chunks/1.5' },
    { headers: { 'X-Take': '../t1' } },
    { headers: { 'X-Participant': '' } },
    { headers: { 'X-Sha256': 'nope' } },
    { headers: { 'X-Start-Ms': 'soon' } },
  ]
  for (const request of bad) expect([request, await put(request)]).toEqual([request, 400])
})

test('a take lists its tracks and chunks, in order', async () => {
  expect(await post('/api/s/s1/tracks', record())).toBe(200)
  await put({ path: '/api/s/s1/tracks/tr1/chunks/1', text: 'b' })
  await put({ path: '/api/s/s1/tracks/tr1/chunks/0' })
  expect(await post('/api/s/s1/tracks/tr1/complete', record({ ended: 'stopped', lastSeq: 1 }))).toBe(200)
  const res = await call('/api/s/s1/takes/t1')
  const times = { startMs: 1000, endMs: 5000 }
  expect(await res.json()).toEqual({
    tracks: [
      {
        ...record({ ended: 'stopped', lastSeq: 1 }),
        chunks: [
          { seq: 0, key: KEY, size: 3, sha256: await sha256('abc'), ...times },
          { seq: 1, key: 'rec/s1/t1/p1/tr1/00000001', size: 1, sha256: await sha256('b'), ...times },
        ],
      },
    ],
  })
})

test('a track record must match its address', async () => {
  expect(await post('/api/s/other/tracks', record())).toBe(400)
  expect(await post('/api/s/s1/tracks/tr2/complete', record())).toBe(400)
  expect(await post('/api/s/s1/tracks', record({ takeId: 'a/b' }))).toBe(400)
  expect(await post('/api/s/s1/tracks', 'text')).toBe(400)
  expect(await post('/api/s/s1/tracks', record({ kind: '../../cam' }))).toBe(400)
})

test('objects download, but only recordings', async () => {
  await put()
  await env.BUCKET.put('secret', 'x')
  const ok = await call(`/api/object?key=${encodeURIComponent(KEY)}`)
  expect(await ok.text()).toBe('abc')
  for (const [key, status] of [['secret', 400], ['rec/none', 404]] as const) {
    const res = await call(`/api/object?key=${key}`)
    await res.text()
    expect(res.status).toBe(status)
  }
})
