import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { expect, test } from 'vitest'
import type { buildManifest } from '../../src/worker/manifest.ts'
import { call, connect, host, json, newSession, status } from './client.ts'

const own = (who: { sessionId: string; secret: string }, name: unknown) =>
  call(`/api/s/${who.sessionId}/name`, who.secret, { method: 'POST', body: JSON.stringify({ name }) })
const names = async (who: { sessionId: string; secret: string }) => {
  const browser = await connect(who)
  const { people } = await browser.state()
  browser.socket.close()
  return people.map((p) => p.name)
}

test('everyone can change their own name, and the others see it at once', async () => {
  const { host: george, guest } = await newSession()
  const browser = await connect(george)
  await json(own(guest, '  Samantha Lee '))
  expect((await browser.state()).people.map((p) => p.name)).toEqual(['George', 'Samantha Lee'])
  await json(own(george, 'George S.'))
  expect((await browser.state()).people.map((p) => p.name)).toEqual(['George S.', 'Samantha Lee'])
})

test('the host can rename everyone, and nobody else can', async () => {
  const { sessionId, host: george, guest } = await newSession()
  const rename = (id: string, name: unknown) => host(`/${sessionId}/people/${id}`, 'PUT', { name })
  await json(rename(guest.participantId, 'Samuel'))
  await json(rename(george.participantId, 'Geo'))
  expect(await names(george)).toEqual(['Geo', 'Samuel'])
  expect(await status(rename('p_none', 'Tom'))).toBe(404)
  for (const bad of ['', ' ', 'x'.repeat(81), 'a\nb', 5]) {
    expect([bad, await status(rename(guest.participantId, bad)), await status(own(guest, bad))]).toEqual([bad, 400, 400])
  }
  expect(await status(own({ sessionId, secret: 'made-up' }, 'Tom'))).toBe(401)
  await json(host(`/${sessionId}/invites/${guest.participantId}`, 'DELETE'))
  expect(await status(own(guest, 'Tom'))).toBe(403)
  expect(await names(george)).toEqual(['Geo', 'Samuel'])
})

test('the host can rename a session before and after it ends, and nobody else can', async () => {
  const { sessionId, host: george, guest } = await newSession()
  const browser = await connect(george)
  const rename = (title: unknown) => host(`/${sessionId}`, 'PUT', { title })
  await json(rename('  Sam, on hiring '))
  expect((await browser.state()).title).toBe('Sam, on hiring')
  await json(host(`/${sessionId}/finish`))
  browser.send({ type: 'end' })
  expect(await browser.state()).toMatchObject({ ended: true })
  await json(rename('Episode 12'))
  expect(await browser.state()).toMatchObject({ ended: true, title: 'Episode 12' })
  const list = await json<{ sessionId: string; title: string }[]>(host('', 'GET'))
  expect(list.find((s) => s.sessionId === sessionId)).toMatchObject({ title: 'Episode 12' })
  for (const bad of ['', ' ', 'x'.repeat(201), 'a\nb', 5]) expect([bad, await status(rename(bad))]).toEqual([bad, 400])
  expect(await status(call(`/host/api/sessions/${sessionId}`, guest.secret, { method: 'PUT', body: '{"title":"Mine"}' }))).toBe(401)
  await json(host(`/${sessionId}`, 'DELETE'))
  expect(await status(rename('Gone'))).toBe(410)
})

test('the page knows who is in a take, from its start and for good', async () => {
  const { sessionId, session, host: george, guest } = await newSession()
  await json(host(`/${sessionId}/invites`, 'POST', { name: 'Mike' }))
  const browser = await connect(george)
  const recorded = async () => (await browser.state()).people.map((p) => p.recorded)
  expect(await recorded()).toEqual([false, false, false])
  const answer = await session.startTake([george.participantId, guest.participantId])
  if (!answer.ok) throw new Error('No take')
  expect(await recorded()).toEqual([true, true, false])
  await session.stopTake(answer.takeId)
  expect(await recorded()).toEqual([true, true, false])
})

test('a take keeps the names it was recorded with', async () => {
  const { sessionId, session, host: george, guest } = await newSession()
  const people = async () => {
    const { objects } = await env.BUCKET.list({ prefix: 'ready/' })
    const all = await Promise.all(objects.filter((o) => o.key.includes(sessionId)).map(async (o) => (await env.BUCKET.get(o.key))!.json<ReturnType<typeof buildManifest>>()))
    return Object.fromEntries(all.map((m) => [m.takeId, m.participants.map((p) => p.name)]))
  }
  const start = async () => {
    const answer = await session.startTake([george.participantId, guest.participantId])
    if (!answer.ok) throw new Error('No take')
    return answer.takeId
  }
  const first = await start()
  // In the middle of it the name can't change, except for somebody who isn't in it.
  expect(await status(own(guest, 'Late'))).toBe(409)
  const { participantId } = await json<{ participantId: string }>(host(`/${sessionId}/invites`, 'POST', { name: 'Tom' }))
  await json(host(`/${sessionId}/people/${participantId}`, 'PUT', { name: 'Tomas' }))
  await session.stopTake(first)
  // The manifest is only written after this, and must not take the new name.
  await json(own(guest, 'Samantha'))
  const second = await start()
  await session.stopTake(second)
  await json(own(guest, 'Sammy'))
  await json(host(`/${sessionId}/finish`))
  expect(await people()).toEqual({ [first]: ['George', 'Sam'], [second]: ['George', 'Samantha'] })
  expect(await names(george)).toEqual(['George', 'Sammy', 'Tomas'])
})

test('someone whose recording is only registered after the take keeps the name they had then', async () => {
  const { sessionId, session, host: george, guest } = await newSession()
  const answer = await session.startTake([george.participantId])
  if (!answer.ok) throw new Error('No take')
  await session.stopTake(answer.takeId)
  await json(own(guest, 'Samantha'))
  const record = {
    trackId: 'late', sessionId, takeId: answer.takeId, participantId: guest.participantId, kind: 'mic' as const, mimeType: 'audio/webm',
    startedAtMs: 5, lastSeq: -1, ended: null, clock: null, settings: {},
  }
  expect(await session.registerTrack(guest, record)).toMatchObject({ ok: true })
  await json(host(`/${sessionId}/finish`))
  const { objects } = await env.BUCKET.list({ prefix: 'ready/' })
  const key = objects.find((o) => o.key.includes(sessionId))!.key
  const manifest = await (await env.BUCKET.get(key))!.json<ReturnType<typeof buildManifest>>()
  expect(manifest.participants.map((p) => p.name)).toEqual(['George', 'Sam'])
})

test('a session from before names could change learns it, and forgets the old names when it is deleted', async () => {
  const { sessionId, session, host: george, guest } = await newSession()
  await runInDurableObject(session, (_, s) => void s.storage.sql.exec('DROP TABLE IF EXISTS take_names'))
  await evictDurableObject(session)
  const answer = await session.startTake([george.participantId, guest.participantId])
  if (!answer.ok) throw new Error('No take')
  await session.stopTake(answer.takeId)
  await json(own(guest, 'Samantha'))
  const kept = () => runInDurableObject(session, (_, s) => s.storage.sql.exec('SELECT name FROM take_names').toArray())
  expect(await kept()).toEqual([{ name: 'Sam' }])
  await json(host(`/${sessionId}`, 'DELETE'))
  await runDurableObjectAlarm(session)
  expect(await kept()).toEqual([])
})
