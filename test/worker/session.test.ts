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
  await session.create(sessionId)
})

/** Unwraps an answer that should be fine. */
async function ok<P>(answer: P) {
  const value = await answer
  expect(value).toMatchObject({ ok: true })
  return value as Extract<Awaited<P>, { ok: true }>
}
const refused = (status: number) => ({ ok: false, status })

const person = async (role: 'host' | 'guest' = 'host') => ok(session.addParticipant({ role, name: role }))
const record = (over: Partial<TrackRecord>): TrackRecord => ({
  trackId: 'mic', sessionId, takeId: '', participantId: '', kind: 'mic', mimeType: 'audio/webm', startedAtMs: 5,
  lastSeq: -1, ended: null, settings: { a: 1 }, ...over,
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
  const { takeId } = await ok(session.startTake())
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
  expect(await never.startTake()).toEqual(refused(404))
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
  const { takeId } = await recording()
  expect(await session.startTake()).toEqual(refused(409))
  await ok(session.finish())
  expect(await manifests()).toEqual([])
  await ok(session.stopTake(takeId))
  await ok(session.startTake())
})

test('a session with nobody in it cannot record', async () => {
  expect(await session.startTake()).toEqual(refused(409))
})

test('deleting removes every object and answers 410 from then on', async () => {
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
  expect(await session.startTake()).toEqual(gone)
  expect(await session.finish()).toEqual(gone)
  expect(await session.addParticipant({ role: 'guest', name: 'x' })).toEqual(gone)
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
