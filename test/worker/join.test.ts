import { runInDurableObject } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { expect, test } from 'vitest'
import type { Summary } from '../../src/shared/protocol.ts'
import { call, connect, guestJoin, host, json, type Member, newSession, status } from './client.ts'

const lookUp = (token: string) => exports.default.fetch(new Request(`https://x.test/guest/api/${token}`))

test('a link names both people, and joining records the consent', async () => {
  const { session, sessionId, token, guest } = await newSession()
  expect(await json(lookUp(token))).toEqual({ sessionId, participantId: guest.participantId, hostName: 'George', guestName: 'Sam', ended: false })
  const rows = await runInDurableObject(session, (_, s) =>
    s.storage.sql.exec('SELECT consent_at_ms, consent_text_version FROM participants WHERE id = ?', guest.participantId).toArray())
  expect(rows).toEqual([{ consent_at_ms: expect.any(Number), consent_text_version: 1 }])
  expect(Math.abs(Date.now() - Number(rows[0]!.consent_at_ms))).toBeLessThan(5000)
})

test('joining without agreeing to the current text is refused', async () => {
  const { token } = await newSession()
  for (const version of [0, 2, '1', null]) expect([version, await status(guestJoin(token, version))]).toEqual([version, 400])
})

test('a second join gives another secret for the same person, and both work', async () => {
  const { token, guest } = await newSession()
  const again = await json<Member>(guestJoin(token))
  expect(again.participantId).toBe(guest.participantId)
  expect(again.secret).not.toBe(guest.secret)
  for (const { sessionId, secret } of [guest, again]) {
    const answer = call(`/api/s/${sessionId}/tracks/none/chunks/0`, secret, {
      method: 'PUT', body: 'a',
      headers: { 'Content-Length': '1', 'X-Sha256': 'a'.repeat(64), 'X-Start-Ms': '1', 'X-End-Ms': '2' },
    })
    expect(await status(answer)).toBe(404)
  }
})

test('made-up, renewed and revoked links do not work', async () => {
  const { sessionId, token, guest } = await newSession()
  const both = async (t: string) => [await status(lookUp(t)), await status(guestJoin(t))]
  for (const bad of [`${sessionId}.${'0'.repeat(32)}`, `s_none.${token.split('.')[1]}`, sessionId])
    expect([bad, ...(await both(bad))]).toEqual([bad, 404, 404])
  const invite = `/${sessionId}/invites/${guest.participantId}`
  const renewed = await json<{ token: string }>(host(invite))
  expect(await both(token)).toEqual([404, 404])
  expect(await both(renewed.token)).toEqual([200, 200])
  expect(await status(host(invite, 'DELETE'))).toBe(200)
  expect(await both(renewed.token)).toEqual([404, 404])
  expect(await status(host(`/${sessionId}/invites/p_none`))).toBe(404)
})

test('neither links nor secrets are stored', async () => {
  const { session, token, host: george, guest } = await newSession()
  const dump = await runInDurableObject(session, (_, s) =>
    ['participants', 'secrets', 'session'].flatMap((t) => s.storage.sql.exec(`SELECT * FROM ${t}`).toArray()))
  for (const text of [token.split('.')[1], george.secret, guest.secret]) expect(JSON.stringify(dump)).not.toContain(text)
})

test('names and titles are checked', async () => {
  const good = { title: 't', hostName: 'George', guests: ['Sam'] }
  const bad = [
    { title: ' ' }, { title: 'x'.repeat(201) }, { hostName: '' }, { hostName: 5 }, { guests: 'Sam' }, { guests: ['x'.repeat(81)] },
    { guests: ['a\nb'] }, { guests: Array(4).fill('Sam') },
  ]
  for (const over of bad) expect([over, await status(host('', 'POST', { ...good, ...over }))]).toEqual([over, 400])
  expect(await status(host('', 'POST', { ...good, guests: ['  Zoë O’Neil '] }))).toBe(200)
  const { sessionId } = await newSession()
  expect(await status(host(`/${sessionId}/invites`, 'POST', { name: 'Tom' }))).toBe(200)
  expect(await status(host(`/${sessionId}/invites`, 'POST', { name: '' }))).toBe(400)
})

test('a call has up to three guests, and removing one makes room', async () => {
  const names = ['Ann', 'Bo', 'Cy']
  const { sessionId, invites } = await json<{ sessionId: string; invites: { participantId: string }[] }>(host('', 'POST', { title: 't', hostName: 'George', guests: names }))
  const [ann, bo] = invites.map((i) => `/${sessionId}/invites/${i.participantId}`) as [string, string]
  const add = () => status(host(`/${sessionId}/invites`, 'POST', { name: 'Di' }))
  expect(await add()).toBe(409)
  expect(await status(host(ann))).toBe(200)
  expect(await status(host(ann, 'DELETE'))).toBe(200)
  expect(await add()).toBe(200)
  // Ann would be the fourth now, until someone else goes.
  expect(await status(host(ann))).toBe(409)
  expect(await status(host(bo, 'DELETE'))).toBe(200)
  expect(await status(host(ann))).toBe(200)
})

test('the list is newest first and drops deleted sessions', async () => {
  const [a, b, c] = [await newSession(), await newSession(), await newSession()]
  expect(await status(host(`/${b.sessionId}`, 'DELETE'))).toBe(200)
  const list = await json<Summary[]>(host('', 'GET'))
  const mine = list.filter((s) => [a, b, c].some((x) => x.sessionId === s.sessionId))
  expect(mine.map((s) => s.sessionId)).toEqual([c.sessionId, a.sessionId])
  expect(mine[0]).toEqual({
    sessionId: c.sessionId, title: 'Sam, on running a team', createdAtMs: expect.any(Number), ended: false, takes: [], chunks: 0, stored: 0,
  })
})

test('a deleted session takes no one in', async () => {
  const { sessionId, token } = await newSession()
  await status(host(`/${sessionId}`, 'DELETE'))
  expect([await status(lookUp(token)), await status(guestJoin(token))]).toEqual([410, 410])
  expect(await status(host(`/${sessionId}/join`))).toBe(410)
  expect(await status(host(`/${sessionId}/invites`, 'POST', { name: 'Tom' }))).toBe(410)
})

test('links and browser secrets open no host route', async () => {
  const { sessionId, token, host: george, guest } = await newSession()
  const routes: [string, string][] = [
    ['GET', ''], ['POST', ''], ['POST', `/${sessionId}/join`], ['POST', `/${sessionId}/invites`],
    ['POST', `/${sessionId}/invites/${guest.participantId}`], ['DELETE', `/${sessionId}/invites/${guest.participantId}`],
    ['POST', `/${sessionId}/finish`], ['GET', `/${sessionId}/stats`], ['DELETE', `/${sessionId}`],
  ]
  for (const wrong of [token, george.secret, guest.secret, ''])
    for (const [method, path] of routes)
      expect([method, path, await status(call(`/host/api/sessions${path}`, wrong, { method }))]).toEqual([method, path, 401])
})

test('pages keep the link to themselves', async () => {
  const { token, sessionId } = await newSession()
  for (const path of [`/guest/${token}`, '/host', `/host/${sessionId}`]) {
    const response = await exports.default.fetch(new Request(`https://x.test${path}`))
    expect([path, response.status, response.headers.get('Referrer-Policy')]).toEqual([path, 200, 'no-referrer'])
    expect(await response.text()).toContain('<script')
  }
  const head = await exports.default.fetch(new Request('https://x.test/host', { method: 'HEAD' }))
  expect([head.status, await head.text()]).toEqual([200, ''])
  const home = await exports.default.fetch(new Request('https://x.test/', { redirect: 'manual' }))
  expect(home.headers.get('Location')).toBe('https://x.test/host')
})

test('a body that does not say how long it is is cut off at the limit', async () => {
  const { token } = await newSession()
  let sent = 0
  const body = new ReadableStream({
    pull(controller) {
      sent += 16 * 1024
      controller.enqueue(new Uint8Array(16 * 1024).fill(32))
      if (sent >= 4 * 1024 * 1024) controller.close()
    },
  })
  const request = new Request(`https://x.test/guest/api/${token}/join`, { method: 'POST', body, duplex: 'half' } as RequestInit)
  expect(await status(exports.default.fetch(request))).toBe(413)
  expect(sent).toBeLessThan(1024 * 1024)
})

test('the host is told which link works, and guests are not', async () => {
  const { sessionId, token, host: george, guest } = await newSession()
  const [page, sam] = [await connect(george), await connect(guest)]
  const start = async (link: string) => {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(link.split('.')[1]))
    return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 8)
  }
  const links = async (p: typeof page) => (await p.state()).people.map((person) => person.link)
  expect(await links(page)).toEqual([null, await start(token)])
  expect(await links(sam)).toEqual([null, null])
  const invite = `/${sessionId}/invites/${guest.participantId}`
  const renewed = await json<{ token: string }>(host(invite))
  await expect.poll(() => links(page)).toEqual([null, await start(renewed.token)])
  await host(invite, 'DELETE')
  await expect.poll(() => links(page)).toEqual([null, null])
})

test('only a session without takes is deleted as an empty one', async () => {
  const { sessionId, session, host: george } = await newSession()
  const remove = () => status(host(`/${sessionId}?only=empty`, 'DELETE'))
  const answer = await session.startTake([george.participantId])
  if (!answer.ok) throw new Error('No take')
  // The list may have been open since before the take.
  expect(await remove()).toBe(409)
  await session.stopTake(answer.takeId)
  expect(await remove()).toBe(409)
  expect(await status(host(`/${sessionId}/join`))).toBe(200)
  const empty = await newSession()
  expect(await status(host(`/${empty.sessionId}?only=empty`, 'DELETE'))).toBe(200)
  expect(await status(host(`/${empty.sessionId}/join`))).toBe(410)
  const list = await json<Summary[]>(host('', 'GET'))
  expect(list.map((s) => s.sessionId)).toContain(sessionId)
  expect(list.map((s) => s.sessionId)).not.toContain(empty.sessionId)
})
