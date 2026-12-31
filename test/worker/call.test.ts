import { runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { call, connect, host, json, newSession, status } from './client.ts'
import { fakeRealtime } from './realtime.ts'

let api: ReturnType<typeof fakeRealtime>
beforeEach(() => void (api = fakeRealtime()))
afterEach(() => void vi.unstubAllGlobals())

const join = (who: { sessionId: string; secret: string }) => call(`/api/s/${who.sessionId}/call`, who.secret, { method: 'POST' })

test('gives a token for the call to someone in the session', async () => {
  const { guest } = await newSession()
  const before = Date.now()
  expect((await json<{ token: string }>(join(guest))).token).toMatch(/^token-/)
  const [added] = api.to('POST', /^\/meetings\/meeting-1\/participants$/)
  expect(added!.auth).toBe('Bearer api-token')
  expect(added!.body).toMatchObject({ name: 'Sam', preset_name: 'speaker', custom_participant_id: guest.participantId })
  const day = 24 * 3600_000
  expect(Date.parse(added!.body.token.expires_on) - before).toBeGreaterThanOrEqual(day - 1000)
  expect(Date.parse(added!.body.token.expires_on) - before).toBeLessThan(day + 10_000)
})

test('makes one meeting, even when two join at once', async () => {
  const { host, guest } = await newSession()
  await Promise.all([json(join(host)), json(join(guest))])
  await json(join(guest))
  expect(api.to('POST', /^\/meetings$/)).toHaveLength(1)
})

test('lets people in one after another, so that two never start the call at the same moment', async () => {
  const { host, guest } = await newSession()
  const times: number[] = []
  await Promise.all([host, guest, host].map(async (who) => {
    await json(join(who))
    times.push(Date.now())
  }))
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(1400)
  expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(1400)
})

test('refuses strangers, revoked guests and ended sessions', async () => {
  const { sessionId, host: me, guest } = await newSession()
  expect(await status(join({ sessionId, secret: 'wrong' }))).toBe(401)
  await json(host(`/${sessionId}/invites/${guest.participantId}`, 'DELETE'))
  expect(await status(join(guest))).toBe(403)
  const socket = await connect(me)
  socket.send({ type: 'end' })
  expect((await socket.state()).ended).toBe(true)
  expect(await status(join(me))).toBe(409)
  expect(api.to('POST', /participants$/)).toEqual([])
})

test('says when the call is not set up', async () => {
  const { host, session } = await newSession()
  await runInDurableObject(session, (instance) => {
    const holder = instance as unknown as { env: object }
    holder.env = { ...holder.env, REALTIME_API_TOKEN: undefined }
  })
  expect(await status(join(host))).toBe(503)
})

test('says when RealtimeKit fails, and works again after it', async () => {
  const { host } = await newSession()
  api.answer = () => new Response('Down', { status: 500 })
  expect(await status(join(host))).toBe(502)
  api.answer = () => {
    throw new TypeError('Network')
  }
  expect(await status(join(host))).toBe(502)
  api.answer = undefined
  await json(join(host))
})

test('puts a revoked guest out of the call', async () => {
  const { sessionId, guest } = await newSession()
  await json(join(guest))
  await json(host(`/${sessionId}/invites/${guest.participantId}`, 'DELETE'))
  await expect.poll(() => api.to('POST', /^\/meetings\/meeting-1\/active-session\/kick$/).map((c) => c.body)).toEqual([
    { participant_ids: [`person-${guest.participantId}`] },
  ])
  // Without this the token would let them in again.
  expect(api.to('DELETE', new RegExp(`/participants/person-${guest.participantId}$`))).toHaveLength(1)
})

test.each(['end', 'delete'])('empties the call on %s, even if RealtimeKit fails', async (how) => {
  const { sessionId, host: me } = await newSession()
  await json(join(me))
  const socket = await connect(me)
  api.answer = () => new Response('Down', { status: 500 })
  if (how === 'end') {
    socket.send({ type: 'end' })
    expect((await socket.state()).ended).toBe(true)
  } else await json(host(`/${sessionId}`, 'DELETE'))
  await expect.poll(() => api.to('POST', /active-session\/kick-all$/)).toHaveLength(1)
})

test('someone who is put out while their token is made does not get it', async () => {
  const { sessionId, guest } = await newSession()
  const { promise, resolve } = Promise.withResolvers<void>()
  api.answer = (c) => (c.path.endsWith('/participants') ? promise.then(() => undefined) : undefined)
  const joining = join(guest)
  await expect.poll(() => api.to('POST', /participants$/)).toHaveLength(1)
  await json(host(`/${sessionId}/invites/${guest.participantId}`, 'DELETE'))
  resolve()
  expect((await joining).status).toBe(403)
  await expect.poll(() => api.to('DELETE', new RegExp(`/participants/person-${guest.participantId}$`))).toHaveLength(1)
})
