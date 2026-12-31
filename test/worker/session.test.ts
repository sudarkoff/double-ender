import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { beforeEach, expect, test } from 'vitest'
import type { TrackRecord } from '../../src/recorder/types.ts'
import type { Session } from '../../src/worker/session.ts'

let sessionId: string
let session: DurableObjectStub<Session>
beforeEach(async () => {
  sessionId = `s_${crypto.randomUUID()}`
  session = env.SESSIONS.getByName(sessionId)
  await session.create(sessionId, 'Title', 'host')
})

/** Unwraps an answer that should be fine. */
async function ok<P>(answer: P) {
  const value = await answer
  expect(value).toMatchObject({ ok: true })
  return value as Extract<Awaited<P>, { ok: true }>
}
const refused = (status: number) => ({ ok: false, status })

const person = async (role: 'host' | 'guest' = 'host') => {
  if (role === 'host') return ok(session.joinHost())
  const { token } = await ok(session.invite(role))
  return ok(session.joinGuest(token, 1))
}
const record = (over: Partial<TrackRecord>): TrackRecord => ({
  trackId: 'mic', sessionId, takeId: '', participantId: '', kind: 'mic', mimeType: 'audio/webm', startedAtMs: 5,
  lastSeq: -1, ended: null, clock: null, settings: { a: 1 }, ...over,
})
const chunk = (seq: number, sha256 = 'x') => ({ seq, bytes: 3, sha256, startMs: seq, endMs: seq + 1 })
const manifests = async () => {
  const { objects } = await env.BUCKET.list({ prefix: 'ready/' })
  const mine = objects.filter((o) => o.key.includes(sessionId))
  return Promise.all(mine.map(async (o) => (await env.BUCKET.get(o.key))!.json<Record<string, unknown>>()))
}

/** A host with cam and mic registered in a running take. */
async function recording() {
  const host = await person()
  const { takeId } = await ok(session.startTake([host.participantId]))
  const base = { takeId, participantId: host.participantId }
  const mic = record(base)
  const cam = record({ ...base, trackId: 'cam', kind: 'cam' })
  await ok(session.registerTrack(host, mic))
  await ok(session.registerTrack(host, cam))
  return { host, takeId, mic, cam }
}
const done = (t: TrackRecord, lastSeq: number): TrackRecord => ({ ...t, ended: 'stopped', lastSeq })

test('a take gets one manifest, and not before its last chunk is reported', async () => {
  const { host, takeId, mic, cam } = await recording()
  await ok(session.recordChunk(host, 'cam', chunk(0)))
  await ok(session.recordChunk(host, 'mic', chunk(0)))
  await ok(session.stopTake(takeId))
  await ok(session.completeTrack(host, done(cam, 0)))
  await ok(session.recordChunk(host, 'mic', chunk(1)))
  expect(await manifests()).toEqual([])
  await ok(session.completeTrack(host, done(mic, 1)))
  const [manifest, ...others] = await manifests()
  expect(others).toEqual([])
  expect(manifest).toMatchObject({ sessionId, takeId, status: 'complete', revision: 1 })
  expect(manifest?.tracks).toEqual([
    expect.objectContaining({ id: 'mic', startedAtMs: 5, settings: { a: 1 }, chunks: [chunk(0), chunk(1)] }),
    expect.objectContaining({ id: 'cam', chunks: [chunk(0)] }),
  ])
})

test('Stop can come last', async () => {
  const { host, takeId, mic, cam } = await recording()
  for (const t of [mic, cam]) {
    await ok(session.recordChunk(host, t.trackId, chunk(0)))
    await ok(session.completeTrack(host, done(t, 0)))
  }
  expect(await manifests()).toEqual([])
  await ok(session.stopTake(takeId))
  expect(await manifests()).toHaveLength(1)
})

test('who may do what', async () => {
  const { host, takeId, mic } = await recording()
  const guest = await person('guest')
  const stranger = { secret: 'nope' }
  expect(await session.registerTrack(stranger, mic)).toEqual(refused(401))
  expect(await session.checkChunk(stranger, 'mic', 0, 'x')).toEqual(refused(401))
  expect(await session.registerTrack(guest, mic)).toEqual(refused(403))
  expect(await session.checkChunk(guest, 'mic', 0, 'x')).toEqual(refused(403))
  expect(await session.recordChunk(guest, 'mic', chunk(0))).toEqual(refused(403))
  expect(await session.completeTrack(guest, done(mic, 0))).toEqual(refused(403))
  expect(await session.registerTrack(host, record({ trackId: 'new', takeId: 'none' }))).toEqual(refused(404))
  expect(await session.checkChunk(host, 'none', 0, 'x')).toEqual(refused(404))
  expect(await session.stopTake('none')).toEqual(refused(404))
  expect(await session.reportSeq(host, 'mic', 1e9)).toEqual(refused(400))
  expect(await session.completeTrack(host, done({ ...mic, takeId }, 1e9))).toEqual(refused(400))
  const never = env.SESSIONS.getByName('never')
  expect(await never.startTake(['x'])).toEqual(refused(404))
  // Asking about a made-up session must not leave anything stored.
  expect(await runInDurableObject(never, (_, state) => state.storage.sql.exec('SELECT * FROM sqlite_master').toArray())).toEqual([])
})

test('checkChunk gives the key, and knows a repeat from a conflict', async () => {
  const { host, takeId } = await recording()
  const key = `rec/${sessionId}/${takeId}/${host.participantId}/mic/00000003`
  expect(await session.checkChunk(host, 'mic', 3, 'x')).toEqual({ ok: true, key, have: false })
  await ok(session.recordChunk(host, 'mic', chunk(3)))
  expect(await session.checkChunk(host, 'mic', 3, 'x')).toEqual({ ok: true, key, have: true })
  expect(await session.checkChunk(host, 'mic', 3, 'y')).toEqual(refused(409))
  expect(await session.recordChunk(host, 'mic', chunk(3, 'y'))).toEqual(refused(409))
})

/** Finishes early: cam is complete, mic has chunk 0 of 2. */
async function partial() {
  const all = await recording()
  const { host, takeId, cam } = all
  await ok(session.recordChunk(host, 'cam', chunk(0)))
  await ok(session.completeTrack(host, done(cam, 0)))
  await ok(session.reportSeq(host, 'mic', 1))
  await ok(session.recordChunk(host, 'mic', chunk(0)))
  await ok(session.stopTake(takeId))
  await ok(session.finish())
  return all
}

test('Finish writes a partial manifest that lists what is missing', async () => {
  await partial()
  const [manifest] = await manifests()
  expect(manifest).toMatchObject({ status: 'partial', revision: 1 })
  expect(manifest?.tracks).toContainEqual(expect.objectContaining({ id: 'mic', missingSeqs: [1] }))
})

test('late chunks raise the revision, and the last one makes it complete', async () => {
  const { host, mic } = await partial()
  await ok(session.recordChunk(host, 'mic', chunk(1)))
  expect(await manifests()).toMatchObject([{ revision: 1 }])
  expect(await runDurableObjectAlarm(session)).toBe(true)
  expect(await manifests()).toMatchObject([{ revision: 2, status: 'partial' }])
  await ok(session.completeTrack(host, done(mic, 1)))
  expect(await manifests()).toMatchObject([{ revision: 3, status: 'complete' }])
})

test('repeating register, complete or Finish changes nothing', async () => {
  const { host, takeId, mic, cam } = await recording()
  for (const t of [mic, cam]) await ok(session.completeTrack(host, done(t, 0)))
  for (const t of [mic, cam]) await ok(session.recordChunk(host, t.trackId, chunk(0)))
  await ok(session.stopTake(takeId))
  expect(await manifests()).toMatchObject([{ revision: 1, status: 'complete' }])
  await ok(session.registerTrack(host, mic))
  await ok(session.completeTrack(host, done(mic, 0)))
  await ok(session.finish())
  await ok(session.stopTake(takeId))
  expect(await manifests()).toMatchObject([{ revision: 1, status: 'complete' }])
})

test('one take at a time, and Finish leaves a running one alone', async () => {
  const { host, takeId } = await recording()
  expect(await session.startTake([host.participantId])).toEqual({ ok: true, takeId })
  expect(await session.finish()).toEqual(refused(409))
  expect(await manifests()).toEqual([])
  await ok(session.stopTake(takeId))
  expect((await ok(session.startTake([host.participantId]))).takeId).not.toBe(takeId)
})

test('a take needs somebody in it', async () => {
  expect(await session.startTake([])).toEqual(refused(409))
})

// It writes a thousand files, which takes a while on a busy computer.
test('deleting removes every object and answers 410 from then on', { timeout: 20_000 }, async () => {
  const { host, mic } = await partial()
  for (let i = 0; i < 1005; i += 50) {
    const batch = Array.from({ length: 50 }, (_, n) => env.BUCKET.put(`rec/${sessionId}/t/p/tr/${i + n}`, 'x'))
    await Promise.all(batch)
  }
  await env.BUCKET.put(`rec/${sessionId}0/t/p/tr/0`, 'another session')
  await ok(session.remove())
  expect((await env.BUCKET.list({ prefix: `rec/${sessionId}/` })).objects).toEqual([])
  expect((await env.BUCKET.list({ prefix: `rec/${sessionId}0/` })).objects).toHaveLength(1)
  expect(await manifests()).toEqual([])
  const gone = refused(410)
  expect(await session.registerTrack(host, mic)).toEqual(gone)
  expect(await session.checkChunk(host, 'mic', 0, 'x')).toEqual(gone)
  expect(await session.recordChunk(host, 'mic', chunk(0))).toEqual(gone)
  expect(await session.completeTrack(host, mic)).toEqual(gone)
  expect(await session.reportSeq(host, 'mic', 0)).toEqual(gone)
  expect(await session.startTake(['x'])).toEqual(gone)
  expect(await session.finish()).toEqual(gone)
  expect(await session.invite('x')).toEqual(gone)
})

test('records survive the object being evicted', async () => {
  const { host, takeId, mic, cam } = await recording()
  await ok(session.recordChunk(host, 'mic', chunk(0)))
  await evictDurableObject(session)
  await ok(session.recordChunk(host, 'cam', chunk(0)))
  await ok(session.stopTake(takeId))
  for (const t of [mic, cam]) await ok(session.completeTrack(host, done(t, 0)))
  expect(await manifests()).toMatchObject([{ status: 'complete' }])
})

type Bucket = Pick<R2Bucket, 'put' | 'delete' | 'list'>
/** Replaces some of the bucket's methods inside the session object, until it is called again. */
const breakBucket = (change: (real: Bucket, instance: Session) => Partial<Record<keyof Bucket, unknown>>) =>
  runInDurableObject(session, (instance) => {
    const inside = instance as unknown as { env: { BUCKET: Bucket }; real?: Bucket }
    const r = (inside.real ??= inside.env.BUCKET)
    const real: Bucket = { put: r.put.bind(r), delete: r.delete.bind(r), list: r.list.bind(r) }
    inside.env = { ...inside.env, BUCKET: { ...real, ...change(real, instance) } as Bucket }
  })
const down = () => Promise.reject(new Error('R2 is down'))
const noPut = () => ({ put: down })
const working = () => ({})

/** Both tracks have one chunk and have ended, but Stop has not been pressed. */
async function readyToStop() {
  const all = await recording()
  for (const t of [all.mic, all.cam]) {
    await ok(session.recordChunk(all.host, t.trackId, chunk(0)))
    await ok(session.completeTrack(all.host, done(t, 0)))
  }
  return all
}

test('a manifest gets written however many times R2 fails', async () => {
  const { takeId } = await readyToStop()
  await breakBucket(noPut)
  await ok(session.stopTake(takeId))
  for (let i = 0; i < 3; i++) expect(await runDurableObjectAlarm(session)).toBe(true)
  expect(await manifests()).toEqual([])
  await breakBucket(working)
  expect(await runDurableObjectAlarm(session)).toBe(true)
  expect(await manifests()).toMatchObject([{ status: 'complete' }])
})

test('Finish retries a manifest that could not be written', async () => {
  await breakBucket(noPut)
  await partial()
  await breakBucket(working)
  await ok(session.finish())
  expect(await manifests()).toMatchObject([{ status: 'partial' }])
})

test('a track that starts after the manifest makes it partial until it is in', async () => {
  const { host, takeId, mic } = await readyToStop()
  await ok(session.stopTake(takeId))
  expect(await manifests()).toMatchObject([{ status: 'complete', revision: 1 }])
  const second = { ...mic, trackId: 'mic2', startedAtMs: 9 }
  await ok(session.registerTrack(host, second))
  expect(await runDurableObjectAlarm(session)).toBe(true)
  expect(await manifests()).toMatchObject([{ status: 'partial', revision: 2 }])
  await ok(session.recordChunk(host, 'mic2', chunk(0)))
  await ok(session.completeTrack(host, done(second, 0)))
  expect(await manifests()).toMatchObject([{ status: 'complete', revision: 3 }])
})

test('a chunk that arrives while the manifest is being written gets into the next one', async () => {
  const { host } = await partial()
  let arrived: Promise<unknown> | undefined
  await breakBucket((real, instance) => ({
    put: async (...args: Parameters<Bucket['put']>) => {
      await (arrived ??= instance.recordChunk(host, 'mic', chunk(2)))
      return real.put(...args)
    },
  }))
  await ok(session.recordChunk(host, 'mic', chunk(1)))
  expect(await runDurableObjectAlarm(session)).toBe(true)
  expect(await runDurableObjectAlarm(session)).toBe(true)
  const [manifest] = await manifests()
  const written = (manifest?.tracks as { id: string; chunks: unknown[] }[]).find((t) => t.id === 'mic')
  expect(written?.chunks).toHaveLength(3)
})

test('deleting again, or waiting, finishes a deletion that failed', async () => {
  for (const finishIt of [() => session.remove(), () => runDurableObjectAlarm(session)]) {
    sessionId = `s_${crypto.randomUUID()}`
    session = env.SESSIONS.getByName(sessionId)
    await session.create(sessionId, 'Title', 'host')
    await partial()
    await env.BUCKET.put(`rec/${sessionId}/t/p/tr/0`, 'x')
    await breakBucket(() => ({ delete: down }))
    // Called from inside, because an error that crosses over is also reported as unhandled.
    const attempt = () => runInDurableObject(session, (s) => s.remove().then(() => 'deleted', () => 'failed'))
    expect([await attempt(), await attempt()]).toEqual(['failed', 'failed'])
    expect(await runDurableObjectAlarm(session)).toBe(true)
    await breakBucket(working)
    await finishIt()
    expect(await manifests()).toEqual([])
    expect((await env.BUCKET.list({ prefix: `rec/${sessionId}/` })).objects).toEqual([])
  }
})

test('registering again without a start time keeps the first one', async () => {
  const { host, takeId, mic } = await readyToStop()
  await ok(session.registerTrack(host, { ...mic, startedAtMs: null }))
  await ok(session.stopTake(takeId))
  const [manifest] = await manifests()
  expect(manifest?.tracks).toContainEqual(expect.objectContaining({ id: 'mic', startedAtMs: 5 }))
})

test('the manifest shows how each clock was set', async () => {
  const { host, takeId, mic } = await readyToStop()
  await ok(session.registerTrack(host, { ...mic, clock: { offsetMs: -412, roundTripMs: 38 } }))
  await ok(session.stopTake(takeId))
  const [manifest] = await manifests()
  expect(manifest?.tracks).toMatchObject([{ clock: { offsetMs: -412, roundTripMs: 38 } }, { clock: null }])
})

test('the numbers of a finished session', async () => {
  const pressed = Date.now()
  const { host, takeId, mic, cam } = await recording()
  const guest = await person('guest')
  await ok(session.registerTrack(host, { ...cam, settings: { video: { width: 1920, height: 1080, frameRate: 30 }, audio: {} } }))
  await ok(session.recordChunk(host, 'cam', { ...chunk(0), bytes: 4000, endMs: pressed + 60_000 }))
  await ok(session.recordChunk(host, 'mic', { ...chunk(0), bytes: 50 }))
  await runInDurableObject(session, (_, s) => void s.storage.sql.exec('UPDATE takes SET record_pressed_at_ms = record_pressed_at_ms - 90000'))
  await ok(session.stopTake(takeId))
  await ok(session.completeTrack(host, done(cam, 0)))
  await ok(session.completeTrack(host, done(mic, 0)))
  const { takes } = await ok(session.summary())
  expect(takes).toEqual([{ id: takeId, status: 'complete', missingSeconds: 0, startedAtMs: expect.any(Number), durationMs: expect.any(Number) }])
  expect(Math.abs(takes[0]!.startedAtMs - (pressed - 90_000))).toBeLessThan(5000)
  expect(Math.abs(takes[0]!.durationMs - 90_000)).toBeLessThan(5000)
  // Someone who recorded nothing isn't listed.
  expect(guest.participantId).not.toBe(host.participantId)
  expect((await ok(session.stats())).people).toEqual([{ id: host.participantId, name: 'host', bytes: 4050, picture: { width: 1920, height: 1080, frameRate: 30 } }])
})

test('numbers from a browser that says nothing sensible about its camera', async () => {
  const { host } = await recording()
  await ok(session.recordChunk(host, 'mic', chunk(0)))
  await ok(session.recordChunk(host, 'cam', chunk(0)))
  expect((await ok(session.stats())).people).toMatchObject([{ bytes: 6, picture: null }])
})

test('a take that nobody stopped is as long as what was recorded', async () => {
  const { host, takeId } = await recording()
  const day = 24 * 3600_000
  const pressed = Date.now() - day
  const length = async () => (await ok(session.summary())).takes[0]!.durationMs
  await runInDurableObject(session, (_, s) => void s.storage.sql.exec('UPDATE takes SET record_pressed_at_ms = ?', pressed))
  await ok(session.recordChunk(host, 'mic', { ...chunk(0), startMs: pressed, endMs: pressed + 4000 }))
  await ok(session.recordChunk(host, 'cam', { ...chunk(0), startMs: pressed, endMs: pressed + 4100 }))
  await ok(session.stopTake(takeId))
  expect(await length()).toBe(4100)
  // Two more pieces exist, and haven't arrived.
  await ok(session.reportSeq(host, 'cam', 2))
  expect(await length()).toBe(12_100)
})

test('a take of which nothing came has no length', async () => {
  const { takeId } = await recording()
  await runInDurableObject(session, (_, s) => void s.storage.sql.exec('UPDATE takes SET record_pressed_at_ms = record_pressed_at_ms - 90000'))
  await ok(session.stopTake(takeId))
  expect((await ok(session.summary())).takes[0]!.durationMs).toBe(0)
})
