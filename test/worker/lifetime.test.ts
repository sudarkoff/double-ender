import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { TrackRecord } from '../../src/recorder/types.ts'
import type { Summary } from '../../src/shared/protocol.ts'
import { connect, host, json, newSession } from './client.ts'

const HOUR = 3600_000
const DAY = 24 * HOUR
let start: number
beforeEach(() => {
  start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start })
})
afterEach(() => void vi.useRealTimers())
/** Moves the clock to this long after the start of the test. */
const at = (ms: number) => void vi.setSystemTime(start + ms)

type Made = Awaited<ReturnType<typeof newSession>>
const alarm = ({ session }: Made) => runInDurableObject(session, async (_, state) => ((await state.storage.getAlarm()) ?? start) - start)
const ended = async ({ session }: Made) => {
  const summary = await session.summary()
  return summary.ok ? summary.ended : summary.status
}
async function take({ session, guest }: Made, ms = 0) {
  const answer = await session.startTake([guest.participantId])
  if (!answer.ok) throw new Error()
  at(ms)
  await session.stopTake(answer.takeId)
  return answer.takeId
}
async function press({ host }: Made, type: 'end' | 'reopen') {
  const page = await connect(host)
  page.send({ type })
  await page.state()
}
const record = ({ sessionId, guest }: Made, takeId: string): TrackRecord => ({
  trackId: crypto.randomUUID(), sessionId, takeId, participantId: guest.participantId, kind: 'mic', mimeType: 'audio/webm',
  startedAtMs: 0, lastSeq: -1, ended: null, clock: null, settings: {},
})
const chunk = (seq: number) => ({ seq, bytes: 3, sha256: 'x', startMs: seq, endMs: seq + 1 })

test('a session ends 12 hours after its last take', async () => {
  const made = await newSession()
  await take(made, HOUR)
  await take(made, 2 * HOUR)
  const page = await connect(made.guest)
  expect(await alarm(made)).toBe(13 * HOUR)
  at(13 * HOUR)
  await runDurableObjectAlarm(made.session)
  expect(await ended(made)).toBe(false)
  expect(await alarm(made)).toBe(14 * HOUR)
  at(14 * HOUR)
  await runDurableObjectAlarm(made.session)
  expect((await page.state()).ended).toBe(true)
})

test('a test take last night does not end this morning’s call', async () => {
  const made = await newSession()
  await take(made)
  at(11 * HOUR)
  await connect(made.guest, 'morning')
  at(12 * HOUR)
  await runDurableObjectAlarm(made.session)
  expect(await ended(made)).toBe(false)
  // The same page coming back after a network failure is not someone new. A forgotten tab must not keep the call open.
  at(22 * HOUR)
  await connect(made.guest, 'morning')
  at(23 * HOUR)
  await runDurableObjectAlarm(made.session)
  expect(await ended(made)).toBe(true)
})

test('it does not end by itself before the first take', async () => {
  const made = await newSession()
  at(100 * DAY)
  await runDurableObjectAlarm(made.session)
  expect(await ended(made)).toBe(false)
  expect((await json<Summary[]>(host('', 'GET'))).map((s) => s.sessionId)).toContain(made.sessionId)
})

test('a take that has run for a day is stopped, and its session ends', async () => {
  const made = await newSession()
  await made.session.startTake([made.guest.participantId])
  at(23 * HOUR)
  await runDurableObjectAlarm(made.session)
  expect(await ended(made)).toBe(false)
  at(DAY)
  await runDurableObjectAlarm(made.session)
  const page = await connect(made.host)
  expect(await page.state()).toMatchObject({ ended: true, take: null, takes: [{}] })
})

test('a session that is opened again gets another 12 hours', async () => {
  const made = await newSession()
  await take(made)
  await press(made, 'end')
  at(5 * DAY)
  await press(made, 'reopen')
  await runDurableObjectAlarm(made.session)
  expect(await ended(made)).toBe(false)
  at(5 * DAY + 12 * HOUR)
  await runDurableObjectAlarm(made.session)
  expect(await ended(made)).toBe(true)
})

test('missing pieces are taken for 14 days, also from a revoked guest', async () => {
  const made = await newSession()
  const { session, guest } = made
  const takeId = await take(made)
  const track = record(made, takeId)
  await session.registerTrack(guest, track)
  await press(made, 'end')
  await session.revokeInvite(guest.participantId)
  at(14 * DAY)
  expect(await session.recordChunk(guest, track.trackId, chunk(0))).toEqual({ ok: true })
  // Pressing End again doesn't make it longer.
  await press(made, 'end')
  at(14 * DAY + 1)
  const late = { ok: false, status: 423 }
  expect(await session.checkChunk(guest, track.trackId, 1, 'x')).toEqual(late)
  expect(await session.recordChunk(guest, track.trackId, chunk(1))).toEqual(late)
  expect(await session.completeTrack(guest, { ...track, ended: 'stopped', lastSeq: 1 })).toEqual(late)
  expect(await session.registerTrack(guest, record(made, takeId))).toEqual(late)
})

/** Everything the object still knows, as text. */
const contents = ({ session }: Made) => runInDurableObject(session, (_, state) => {
  const tables = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\'").toArray()
  return JSON.stringify(tables.flatMap(({ name }) => state.storage.sql.exec(`SELECT * FROM ${name}`).toArray()))
})

test('90 days after its end everything is cleared', async () => {
  const made = await newSession()
  const { session, guest, sessionId } = made
  const takeId = await take(made)
  const track = record(made, takeId)
  await session.registerTrack(guest, track)
  await session.recordChunk(guest, track.trackId, chunk(0))
  await env.BUCKET.put(`rec/${sessionId}/x`, 'x')
  await press(made, 'end')
  at(90 * DAY - 1)
  await runDurableObjectAlarm(session)
  expect(await ended(made)).toBe(true)
  expect(await alarm(made)).toBe(90 * DAY)
  at(90 * DAY)
  await runDurableObjectAlarm(session)
  expect(await ended(made)).toBe(410)
  expect(await env.LIBRARY.getByName('all').list()).not.toContain(sessionId)
  // The second look at the bucket.
  await runDurableObjectAlarm(session)
  expect((await env.BUCKET.list({ prefix: `rec/${sessionId}` })).objects).toEqual([])
  expect(JSON.parse(await contents(made))).toEqual([expect.objectContaining({ id: sessionId, title: '', deleted: 1 })])
  expect(await runDurableObjectAlarm(session)).toBe(false)
  expect(await session.recordChunk(guest, track.trackId, chunk(1))).toEqual({ ok: false, status: 410 })
})

test('names and secrets also go when the host deletes a session', async () => {
  const made = await newSession()
  await take(made)
  await host(`/${made.sessionId}`, 'DELETE')
  await runDurableObjectAlarm(made.session)
  expect(await contents(made)).not.toMatch(/George|Sam|running a team/)
  expect(await host(`/${made.sessionId}`, 'DELETE').then((r) => r.status)).toBe(200)
})

test('a session from before there were time limits gets them when it is listed', async () => {
  const made = await newSession()
  await take(made, HOUR)
  await press(made, 'end')
  await runInDurableObject(made.session, async (_, state) => {
    for (const column of ['ended_at_ms', 'active_at_ms']) state.storage.sql.exec(`ALTER TABLE session DROP COLUMN ${column}`)
    await state.storage.deleteAlarm()
  })
  await evictDurableObject(made.session)
  await json(host('', 'GET'))
  expect(await alarm(made)).toBe(HOUR + 90 * DAY)
})

test('the manifest is rewritten less and less often while late pieces come in', async () => {
  const made = await newSession()
  const { session, guest } = made
  const track = record(made, await take(made))
  await session.registerTrack(guest, track)
  await session.finish()
  const waits: number[] = []
  for (let seq = 0, now = 0; seq < 7; seq++) {
    await session.recordChunk(guest, track.trackId, chunk(seq))
    const next = await alarm(made)
    waits.push((next - now) / 1000)
    at((now = next))
    await runDurableObjectAlarm(session)
  }
  expect(waits).toEqual([10, 20, 40, 80, 160, 300, 300])
})
