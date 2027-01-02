import { evictDurableObject } from 'cloudflare:test'
import { afterEach, expect, test, vi } from 'vitest'
import { CLOSED, type SessionState } from '../../src/shared/protocol.ts'
import { call, connect, guestJoin, host, json, type Member, newSession, status } from './client.ts'

afterEach(() => void vi.useRealTimers())

const ready = { type: 'ready', ready: true, headphones: true } as const
const person = (s: SessionState, name: string) => s.people.find((p) => p.name === name)

/** Both are connected and ready. */
async function call2() {
  const session = await newSession()
  const george = await connect(session.host)
  const sam = await connect(session.guest)
  george.send(ready)
  sam.send(ready)
  await george.state()
  await sam.state()
  return { ...session, george, sam }
}

const track = (who: Member, takeId: string, over: object = {}) => ({
  trackId: 'cam', sessionId: who.sessionId, takeId, participantId: who.participantId, kind: 'cam' as const,
  mimeType: 'video/mp4', startedAtMs: 5, lastSeq: -1, ended: null, clock: null, settings: {}, ...over,
})
const chunk = (seq: number) => ({ seq, bytes: 3, sha256: 'x', startMs: seq, endMs: seq + 1 })

test('everyone gets the full state on connecting, also after an eviction', async () => {
  const { session, sessionId, host: h, guest } = await newSession()
  const george = await connect(h)
  expect(await george.state()).toEqual({
    sessionId, title: 'Sam, on running a team', backup: 'off', you: h.participantId, ended: false, take: null, takes: [], moments: [],
    people: [
      { id: h.participantId, role: 'host', name: 'George', joined: true, connected: true, ready: false, headphones: true, trouble: null, chunks: 0, stored: 0, done: true, storedToMs: null, checked: true, cutOff: false, recorded: false, link: null },
      { id: guest.participantId, role: 'guest', name: 'Sam', joined: true, connected: false, ready: false, headphones: true, trouble: null, chunks: 0, stored: 0, done: true, storedToMs: null, checked: true, cutOff: false, recorded: false, link: expect.stringMatching(/^[0-9a-f]{8}$/) },
    ],
  })
  george.send({ ...ready, headphones: false })
  george.send({ type: 'trouble', trouble: 'slow-camera' })
  expect(person(await george.state(), 'George')).toMatchObject({ trouble: 'slow-camera' })
  george.send({ type: 'trouble', trouble: 'stall' })
  await george.state()
  await evictDurableObject(session)
  const sam = await connect(guest)
  expect(person(await sam.state(), 'George')).toMatchObject({ connected: true, ready: true, headphones: false, trouble: 'stall' })
  expect(person(await george.state(), 'Sam')).toMatchObject({ connected: true })
})

test('pong brings back sentAt and the time here', async () => {
  const { host: h } = await newSession()
  const george = await connect(h)
  await george.state()
  const pong = george.messages.find((m) => m.type === 'pong')!
  expect(pong).toEqual({ type: 'pong', sentAt: 1, serverMs: expect.any(Number) })
  expect(Math.abs(pong.serverMs - Date.now())).toBeLessThan(2000)
})

test('Record and Stop reach both browsers, and only the host can press them', async () => {
  const { george, sam } = await call2()
  sam.send({ type: 'start' })
  expect((await sam.state()).take).toBeNull()
  expect(sam.messages).toContainEqual({ type: 'refused', what: 'start' })
  george.send({ type: 'start' })
  const { take } = await george.state()
  expect(take).toEqual({ id: expect.stringMatching(/^t_/), startedAtMs: expect.any(Number) })
  expect((await sam.state()).take).toEqual(take)
  for (const type of ['stop', 'end', 'reopen'] as const) sam.send({ type })
  expect(await sam.state()).toMatchObject({ take, ended: false })
  // Pressing it twice is harmless.
  george.send({ type: 'start' })
  expect((await george.state()).take).toEqual(take)
  george.send({ type: 'stop' })
  await george.state()
  expect(await sam.state()).toMatchObject({ take: null, takes: [{ id: take!.id, status: 'waiting' }] })
})

test('Record needs the host to be ready', async () => {
  const { host: h } = await newSession()
  const george = await connect(h)
  george.send({ type: 'start' })
  expect((await george.state()).take).toBeNull()
  expect(george.messages).toContainEqual({ type: 'refused', what: 'start' })
})

/** Records one chunk of cam and mic for someone, start to finish. */
async function recordAll(s: Awaited<ReturnType<typeof newSession>>['session'], who: Member, takeId: string) {
  for (const kind of ['cam', 'mic'] as const) {
    const t = track(who, takeId, { trackId: `${kind}-${who.participantId}`, kind })
    expect(await s.registerTrack(who, t)).toEqual({ ok: true })
    expect(await s.recordChunk(who, t.trackId, chunk(0))).toEqual({ ok: true })
    expect(await s.completeTrack(who, { ...t, ended: 'stopped', lastSeq: 0 })).toEqual({ ok: true })
  }
}

test('someone who is not there is not in the take, and someone who comes later is', async () => {
  const { session, host: h, guest, george, sam } = await call2()
  sam.send({ type: 'ready', ready: false, headphones: true })
  await sam.state()
  george.send({ type: 'start' })
  const first = (await george.state()).take!.id
  george.send({ type: 'stop' })
  await recordAll(session, h, first)
  await expect.poll(async () => (await george.state()).takes).toEqual([{ id: first, status: 'complete', missingSeconds: 0, startedAtMs: expect.any(Number), durationMs: expect.any(Number) }])

  george.send({ type: 'start' })
  const second = (await george.state()).take!.id
  const cam = track(guest, second)
  await session.registerTrack(guest, cam)
  george.send({ type: 'stop' })
  await george.state()
  expect((await george.state()).takes[1]).toMatchObject({ id: second, status: 'waiting' })
  expect(person(await george.state(), 'Sam')).toMatchObject({ done: false })
})

test('a new browser takes over from the old one', async () => {
  const { token, sessionId, george, sam } = await call2()
  const newer = await connect({ sessionId, secret: (await json<Member>(guestJoin(token))).secret })
  newer.send(ready)
  await newer.state()
  await expect.poll(sam.closed).toBe(CLOSED.takenOver)
  expect(person(await george.state(), 'Sam')).toMatchObject({ connected: true, ready: true })
})

test('leaving shows, and a wrong secret or a deleted session closes the socket', async () => {
  const { sessionId, host: h, george, sam } = await call2()
  sam.socket.close()
  await expect.poll(async () => person(await george.state(), 'Sam')).toMatchObject({ connected: false, ready: false })
  const stranger = await connect({ sessionId, secret: 'wrong' })
  await expect.poll(stranger.closed).toBe(CLOSED.refused)
  expect(stranger.messages).toEqual([])
  expect(await status(host(`/${sessionId}`, 'DELETE'))).toBe(200)
  await expect.poll(george.closed).toBe(CLOSED.deleted)
  await expect.poll((await connect(h)).closed).toBe(CLOSED.deleted)
  expect(await status(call(`/api/s/${sessionId}/ws`, 'x'))).toBe(426)
})

test('End stops the take and turns new browsers away, and Reopen undoes it', async () => {
  const { token, george, sam } = await call2()
  george.send({ type: 'start' })
  george.send({ type: 'end' })
  await george.state()
  expect(await sam.state()).toMatchObject({ ended: true, take: null })
  expect(await status(guestJoin(token))).toBe(409)
  george.send({ type: 'start' })
  expect((await george.state()).take).toBeNull()
  george.send({ type: 'reopen' })
  expect(await george.state()).toMatchObject({ ended: false })
  expect(await status(guestJoin(token))).toBe(200)
})

test('Finish has to wait for Stop', async () => {
  const { sessionId, george } = await call2()
  george.send({ type: 'start' })
  await george.state()
  expect(await status(host(`/${sessionId}/finish`))).toBe(409)
  george.send({ type: 'stop' })
  await george.state()
  expect(await status(host(`/${sessionId}/finish`))).toBe(200)
  expect((await george.state()).takes).toMatchObject([{ status: 'partial' }])
})

test('a chunk that was announced but never came is missing, with no need for Finish', async () => {
  const { session, host: h, george, sam } = await call2()
  sam.send({ type: 'ready', ready: false, headphones: true })
  await sam.state()
  george.send({ type: 'start' })
  const takeId = (await george.state()).take!.id
  for (const kind of ['cam', 'mic'] as const) {
    const t = track(h, takeId, { trackId: kind, kind })
    await session.registerTrack(h, t)
    await session.recordChunk(h, kind, chunk(0))
    george.send({ type: 'seq', trackId: kind, seq: 2 })
    await george.state()
    await session.completeTrack(h, { ...t, ended: 'interrupted', lastSeq: 0 })
  }
  george.send({ type: 'stop' })
  await expect.poll(async () => (await george.state()).takes).toEqual([{ id: takeId, status: 'partial', missingSeconds: 8, startedAtMs: expect.any(Number), durationMs: expect.any(Number) }])
})

test("a chunk updates the host's page only, and nobody can report another person's", async () => {
  const { session, guest, george, sam } = await call2()
  george.send({ type: 'start' })
  const takeId = (await george.state()).take!.id
  await sam.state()
  const before = sam.messages.length
  for (const kind of ['cam', 'mic'] as const) {
    await session.registerTrack(guest, track(guest, takeId, { trackId: kind, kind }))
    await session.recordChunk(guest, kind, { ...chunk(0), endMs: kind === 'cam' ? 4000 : 4100 })
  }
  sam.send({ type: 'seq', trackId: 'cam', seq: 3 })
  george.send({ type: 'seq', trackId: 'cam', seq: 90 })
  await sam.state()
  expect(sam.messages).toHaveLength(before + 1)
  await session.recordChunk(guest, 'cam', { ...chunk(1), endMs: 8000 })
  expect(person(await george.state(), 'Sam')).toMatchObject({ chunks: 4, stored: 2, done: true, storedToMs: 4100 })
})

test('nonsense is ignored', async () => {
  const { george } = await call2()
  const bad = ['', 'null', '[]', '{"type":"fly"}', '{"type":"ready"}', '{"type":"seq","trackId":5,"seq":1}', '{"type":"trouble","trouble":"<b>"}', `{"type":"start","x":"${'x'.repeat(5000)}"}`]
  for (const text of bad) george.send(text)
  expect(await george.state()).toMatchObject({ take: null })
  expect(person(await george.state(), 'George')).toMatchObject({ ready: true, trouble: null })
})

test('a page that was replaced does not come back by itself, but the current one does', async () => {
  const { guest, george } = await call2()
  await connect(guest, 'laptop')
  const phone = await connect(guest, 'tablet')
  const laptop = await connect(guest, 'laptop')
  await expect.poll(laptop.closed).toBe(CLOSED.takenOver)
  await phone.state()
  expect(phone.closed()).toBeUndefined()
  await expect.poll((await connect(guest, 'tablet')).closed).toBeUndefined()
  expect(person(await george.state(), 'Sam')).toMatchObject({ connected: true })
})

test('someone who has been silent for 90 seconds is gone, and not in the next take', async () => {
  const { george, sam, guest } = await call2()
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 })
  expect(person(await george.state(), 'Sam')).toMatchObject({ connected: true })
  vi.setSystemTime(Date.now() + 31_000)
  george.send({ type: 'start' })
  const state = await george.state()
  expect(state.take).not.toBeNull()
  expect(person(state, 'Sam')).toMatchObject({ connected: false, ready: false })
  await expect.poll(sam.closed).toBe(CLOSED.silent)
  george.send({ type: 'stop' })
  await george.state()
  // The take would wait for Sam's part, if they were in it.
  expect(person(await george.state(), 'Sam')).toMatchObject({ done: true })
  expect(guest).toBeDefined()
})

test('a guest hears that their upload is finished, also when a chunk was lost in a crash', async () => {
  const { session, guest, george, sam } = await call2()
  george.send({ type: 'start' })
  const takeId = (await george.state()).take!.id
  for (const kind of ['cam', 'mic']) await session.registerTrack(guest, track(guest, takeId, { trackId: kind, kind }))
  george.send({ type: 'end' })
  await george.state()
  expect(person(await sam.state(), 'Sam')).toMatchObject({ done: false })
  for (const kind of ['cam', 'mic']) {
    await session.recordChunk(guest, kind, chunk(0))
    await session.reportSeq(guest, kind, 1)
    await session.completeTrack(guest, track(guest, takeId, { trackId: kind, kind, ended: 'interrupted', lastSeq: 0 }))
  }
  expect(person(await sam.state(), 'Sam')).toMatchObject({ done: true, chunks: 2, stored: 1 })
})

test('a revoked guest is put out and cannot come back, but what they recorded still uploads', async () => {
  const { session, sessionId, guest, george, sam } = await call2()
  george.send({ type: 'start' })
  const takeId = (await george.state()).take!.id
  await session.registerTrack(guest, track(guest, takeId))
  expect(await status(host(`/${sessionId}/invites/${guest.participantId}`, 'DELETE'))).toBe(200)
  await expect.poll(sam.closed).toBe(CLOSED.refused)
  await expect.poll((await connect(guest)).closed).toBe(CLOSED.refused)
  expect(person(await george.state(), 'Sam')).toMatchObject({ connected: false })
  expect(await session.recordChunk(guest, 'cam', chunk(0))).toMatchObject({ ok: true })
  expect(await session.registerTrack(guest, track(guest, takeId, { startedAtMs: 6 }))).toMatchObject({ ok: true })
  expect(await session.registerTrack(guest, track(guest, takeId, { trackId: 'new' }))).toMatchObject({ ok: false, status: 404 })

  // A new link lets in whoever agrees again, not the browser that was put out.
  const { token } = await json<{ token: string }>(host(`/${sessionId}/invites/${guest.participantId}`))
  await expect.poll((await connect(guest)).closed).toBe(CLOSED.refused)
  expect(await session.registerTrack(guest, track(guest, takeId, { trackId: 'new' }))).toMatchObject({ ok: false, status: 404 })
  const again = await connect(await json<Member>(guestJoin(token)))
  expect(person(await again.state(), 'Sam')).toMatchObject({ connected: true })
})

test('one person can have 100 tracks in a take, and a track can last a day', async () => {
  const { session, guest, george } = await call2()
  george.send({ type: 'start' })
  const takeId = (await george.state()).take!.id
  for (let i = 0; i < 100; i++) expect(await session.registerTrack(guest, track(guest, takeId, { trackId: `t${i}` }))).toMatchObject({ ok: true })
  expect(await session.registerTrack(guest, track(guest, takeId, { trackId: 't100' }))).toMatchObject({ ok: false, status: 413 })
  expect(await session.registerTrack(guest, track(guest, takeId, { trackId: 't5' }))).toMatchObject({ ok: true })
  expect(await session.reportSeq(guest, 't5', 21_600)).toMatchObject({ ok: true })
  expect(await session.reportSeq(guest, 't5', 21_601)).toMatchObject({ ok: false })
})
