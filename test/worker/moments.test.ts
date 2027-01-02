import { runInDurableObject } from 'cloudflare:test'
import { expect, test } from 'vitest'
import type { ClipTrack, Found, ToServer } from '../../src/shared/protocol.ts'
import { MAX_FOUND, SOUND_KINDS } from '../../src/shared/protocol.ts'
import { call, connect, host, json, newSession, status } from './client.ts'

const ready = { type: 'ready', ready: true, headphones: true } as const
const distorted: Found = { kind: 'distorted', startMs: 5000, endMs: 9000, seconds: 4, isOpen: true, isSerious: true }
const quiet: Found = { ...distorted, kind: 'quiet', startMs: 2000 }

/** Both are in a running take. */
async function inTake() {
  const session = await newSession()
  const george = await connect(session.host)
  const sam = await connect(session.guest)
  george.send(ready)
  sam.send(ready)
  await sam.state()
  george.send({ type: 'start' })
  const takeId = (await george.state()).take!.id
  return { ...session, george, sam, takeId }
}

test('what a computer finds reaches the host, and nobody else', async () => {
  const { george, sam, takeId, guest } = await inTake()
  sam.send({ type: 'found', takeId, trackId: 'mic', found: [distorted] })
  expect((await sam.state()).moments).toEqual([])
  expect((await george.state()).moments).toEqual([{ ...distorted, id: expect.any(String), takeId, participantId: guest.participantId, isFine: false }])
})

test('a later report takes the place of the one before, for that track only', async () => {
  const { george, sam, takeId } = await inTake()
  sam.send({ type: 'found', takeId, trackId: 'mic-1', found: [distorted] })
  sam.send({ type: 'found', takeId, trackId: 'mic-2', found: [quiet, distorted] })
  sam.send({ type: 'found', takeId, trackId: 'mic-2', found: [{ ...quiet, endMs: 20_000, isOpen: false }] })
  await sam.state()
  expect((await george.state()).moments).toMatchObject([{ kind: 'quiet', endMs: 20_000, isOpen: false }, { kind: 'distorted' }])
})

test('the host says that a moment is fine, and that stays', async () => {
  const { george, sam, takeId } = await inTake()
  const report = { type: 'found', takeId, trackId: 'mic', found: [distorted] } satisfies ToServer
  sam.send(report)
  await sam.state()
  const { id } = (await george.state()).moments[0]!
  sam.send({ type: 'fine', moment: id })
  await sam.state()
  expect((await george.state()).moments).toMatchObject([{ isFine: false }])
  george.send({ type: 'fine', moment: id })
  expect((await george.state()).moments).toMatchObject([{ isFine: true }])
  // After a reconnect it is sent again.
  sam.send(report)
  await sam.state()
  expect((await george.state()).moments).toMatchObject([{ isFine: true }])
})

test('after Stop they stay until the next take, and each computer says when it has looked at everything', async () => {
  const { george, sam, takeId } = await inTake()
  sam.send({ type: 'found', takeId, trackId: 'mic', found: [distorted] })
  await sam.state()
  george.send({ type: 'stop' })
  const stopped = await george.state()
  expect(stopped.moments).toHaveLength(1)
  expect(stopped.people.map((p) => p.checked)).toEqual([false, false])
  sam.send({ type: 'checked', takeId })
  await sam.state()
  expect((await george.state()).people.map((p) => p.checked)).toEqual([false, true])
  george.send({ type: 'start' })
  // The first take isn't forgotten, in case nobody did it again.
  expect((await george.state()).moments).toMatchObject([{ takeId }])
})

const micTrack = { trackId: 'mic', kind: 'mic' as const, mimeType: 'audio/webm', startedAtMs: 100_000, lastSeq: -1, ended: null, clock: null, settings: {} }

test('what was wrong before a reload is over, as far as anyone knows', async () => {
  const { george, sam, takeId, session, sessionId, guest } = await inTake()
  const track = { ...micTrack, sessionId, takeId, participantId: guest.participantId }
  await session.registerTrack(guest, track)
  sam.send({ type: 'found', takeId, trackId: 'mic', found: [distorted] })
  await sam.state()
  expect((await george.state()).moments).toMatchObject([{ isOpen: true }])
  await session.registerTrack(guest, { ...track, trackId: 'mic-2', startedAtMs: 120_000 })
  expect((await george.state()).moments).toMatchObject([{ isOpen: false }])
})

test('a microphone that starts just after the camera says nothing about the picture', async () => {
  const { george, sam, takeId, session, sessionId, guest } = await inTake()
  const track = { ...micTrack, sessionId, takeId, participantId: guest.participantId }
  const cam = { ...track, trackId: 'cam', kind: 'cam' as const, startedAtMs: 99_990 }
  await session.registerTrack(guest, cam)
  await session.registerTrack(guest, track)
  sam.send({ type: 'found', takeId, trackId: 'cam', found: [{ ...distorted, kind: 'black' }] })
  await sam.state()
  expect((await george.state()).moments).toMatchObject([{ kind: 'black', isOpen: true }])
  await session.registerTrack(guest, { ...cam, trackId: 'cam-2', startedAtMs: 120_000 })
  expect((await george.state()).moments).toMatchObject([{ isOpen: false }])
})

test('the host is told when a camera or microphone is missing from the last take', async () => {
  const { george, sam, takeId, session, sessionId, guest } = await inTake()
  const track = { ...micTrack, sessionId, takeId, participantId: guest.participantId }
  const isCutOff = async () => (await george.state()).people[1]!.cutOff
  await session.registerTrack(guest, track)
  george.send({ type: 'stop' })
  // The camera may still be announced.
  expect(await isCutOff()).toBe(false)
  sam.send({ type: 'checked', takeId })
  await sam.state()
  expect(await isCutOff()).toBe(true)
  await session.registerTrack(guest, { ...track, trackId: 'cam', kind: 'cam' })
  expect(await isCutOff()).toBe(false)
  await session.completeTrack(guest, { ...track, trackId: 'cam', kind: 'cam', lastSeq: 3, ended: 'interrupted' })
  expect(await isCutOff()).toBe(true)
})

test('the longest report there can be fits', async () => {
  const { george, sam, takeId } = await inTake()
  const found = SOUND_KINDS.flatMap((kind) => Array.from({ length: MAX_FOUND }, (_, i) => ({ kind, startMs: 1_798_871_713_283 + i, endMs: 1_798_875_713_283, seconds: 40_000, isOpen: false, isSerious: false })))
  sam.send({ type: 'found', takeId, trackId: crypto.randomUUID(), found })
  await sam.state()
  expect((await george.state()).moments).toHaveLength(20)
})

test.each([
  ['another take', { type: 'found', takeId: 't_other', trackId: 'mic', found: [distorted] }],
  ['an unknown kind', { type: 'found', takeId: 'T', trackId: 'mic', found: [{ ...distorted, kind: 'boring' }] }],
  ['a time that isn’t one', { type: 'found', takeId: 'T', trackId: 'mic', found: [{ ...distorted, startMs: 'soon' }] }],
  ['far too many', { type: 'found', takeId: 'T', trackId: 'mic', found: Array.from({ length: 21 }, () => distorted) }],
])('takes nothing from a report with %s', async (_, message) => {
  const { george, sam, takeId } = await inTake()
  sam.send(JSON.stringify(message).replace('"T"', `"${takeId}"`))
  await sam.state()
  expect((await george.state()).moments).toEqual([])
})

test('a session from before this existed still opens', async () => {
  const { session, host: h } = await newSession()
  await runInDurableObject(session, (instance, state) => {
    state.storage.sql.exec('DROP TABLE moments')
    state.storage.sql.exec('DROP TABLE checked')
    // What happens when it wakes up.
    new (instance.constructor as new (ctx: DurableObjectState, env: object) => object)(state, {})
  })
  expect((await (await connect(h)).state()).moments).toEqual([])
})

test('the host gets the sound around a moment, and says what hasn’t arrived', async () => {
  const { sessionId, guest, takeId, session } = await inTake()
  const T = Date.now()
  const track = { trackId: 'mic-sam', sessionId, takeId, participantId: guest.participantId, kind: 'mic' as const, mimeType: 'audio/webm', startedAtMs: T, lastSeq: -1, ended: null, clock: null, settings: {} }
  await session.registerTrack(guest, track)
  await session.registerTrack(guest, { ...track, trackId: 'cam-sam', kind: 'cam' })
  const send = async (trackId: string, seq: number) => {
    const body = `${trackId} ${seq}`
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))), (b) => b.toString(16).padStart(2, '0')).join('')
    const headers = { 'X-Sha256': hash, 'X-Start-Ms': String(T + seq * 4000), 'X-End-Ms': String(T + 4000 + seq * 4000), 'Content-Length': String(body.length) }
    expect(await status(call(`/api/s/${sessionId}/tracks/${trackId}/chunks/${seq}`, guest.secret, { method: 'PUT', body, headers }))).toBe(200)
  }
  for (let seq = 0; seq < 10; seq++) await send('mic-sam', seq)
  await send('cam-sam', 0)
  const clip = async (from: number, to: number) => (await json<{ tracks: ClipTrack[] }>(host(`/${sessionId}/clip?from=${from}&to=${to}`, 'GET'))).tracks
  expect(await clip(T + 21_000, T + 26_000)).toEqual([{ trackId: 'mic-sam', participantId: guest.participantId, startedAtMs: T, seqs: [2, 3, 4, 5, 6], isComplete: true }])
  expect(await clip(T + 38_000, T + 45_000)).toMatchObject([{ isComplete: false }])
  await session.completeTrack(guest, { ...track, lastSeq: 9, ended: 'stopped' })
  expect(await clip(T + 38_000, T + 45_000)).toMatchObject([{ isComplete: true }])
  expect(await clip(T + 100_000, T + 105_000)).toEqual([])

  const piece = host(`/${sessionId}/pieces/mic-sam?seq=3`, 'GET')
  expect(await (await piece).text()).toBe('mic-sam 3')
  expect(await status(host(`/${sessionId}/pieces/mic-sam?seq=10`, 'GET'))).toBe(404)
  expect(await status(host(`/${sessionId}/pieces/cam-sam?seq=0`, 'GET'))).toBe(404)
  expect(await status(call(`/host/api/sessions/${sessionId}/pieces/mic-sam?seq=3`, guest.secret))).toBe(401)
  expect(await status(call(`/host/api/sessions/${sessionId}/clip?from=1&to=2`, guest.secret))).toBe(401)
})
