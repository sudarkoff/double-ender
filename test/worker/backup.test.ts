import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { call, connect, host, json, newSession } from './client.ts'
import { fakeRealtime } from './realtime.ts'

let api: ReturnType<typeof fakeRealtime>
beforeEach(() => void (api = fakeRealtime()))
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** Both are in the call and ready to record. */
async function inCall() {
  const session = await newSession()
  const [me, sam] = [await connect(session.host), await connect(session.guest)]
  for (const [who, socket] of [[session.host, me], [session.guest, sam]] as const) {
    await json(call(`/api/s/${session.sessionId}/call`, who.secret, { method: 'POST' }))
    socket.send({ type: 'ready', ready: true, headphones: true })
  }
  return { ...session, me, sam }
}
type Socket = Awaited<ReturnType<typeof connect>>
const backupOf = (socket: Socket) => async () => (await socket.state()).backup
/** Makes the last check more than a minute old. */
const later = (session: Awaited<ReturnType<typeof newSession>>['session']) =>
  runInDurableObject(session, (_, state) => void state.storage.sql.exec('UPDATE backups SET checked_at_ms = checked_at_ms - 61000'))

test('a backup starts with the take and stops with it', async () => {
  const { sessionId, me } = await inCall()
  expect((await me.state()).backup).toBe('off')
  me.send({ type: 'start' })
  await expect.poll(backupOf(me)).toBe('on')
  const { take } = await me.state()
  const [start] = api.to('POST', /^\/recordings$/)
  expect(start!.body).toEqual({
    meeting_id: 'meeting-1',
    file_name_prefix: `${sessionId}_${take!.id}`,
    max_seconds: 21_600,
    realtimekit_bucket_config: { enabled: false },
    storage_config: {
      type: 'cloudflare', account_id: 'account', bucket: 'double-ender-backups',
      access_key: 'backup-key', secret: 'backup-secret', path: `call/${sessionId}`,
    },
  })
  me.send({ type: 'stop' })
  await expect.poll(() => api.to('PUT', /^\/recordings\/recording-1$/).map((c) => c.body)).toEqual([{ action: 'stop' }])
  expect((await me.state()).backup).toBe('off')
})

test('it does not hold up the take, and one that was still starting at Stop is stopped', async () => {
  const { me, sam } = await inCall()
  const { promise, resolve } = Promise.withResolvers<void>()
  api.answer = (c) => (c.method === 'POST' && c.path === '/recordings' ? promise.then(() => undefined) : undefined)
  me.send({ type: 'start' })
  await expect.poll(async () => (await sam.state()).take).not.toBeNull()
  expect((await me.state()).backup).toBe('starting')
  me.send({ type: 'stop' })
  await expect.poll(async () => (await sam.state()).take).toBeNull()
  resolve()
  await expect.poll(() => api.recordings.get('recording-1')).toBe('UPLOADED')
})

test('only the host is told when it fails, and it is tried again a minute later', async () => {
  const { me, sam, session } = await inCall()
  api.answer = (c) => (c.path.startsWith('/recordings') ? new Response('No', { status: 500 }) : undefined)
  me.send({ type: 'start' })
  await expect.poll(backupOf(me)).toBe('failed')
  expect((await sam.state()).backup).toBe('off')
  api.answer = undefined
  await me.state()
  expect(api.recordings.size).toBe(0)
  await later(session)
  await expect.poll(backupOf(me)).toBe('on')
})

test('it starts again when it has ended by itself', async () => {
  const { me, session } = await inCall()
  me.send({ type: 'start' })
  await expect.poll(backupOf(me)).toBe('on')
  api.recordings.set('recording-1', 'ERRORED')
  await later(session)
  await me.state()
  await expect.poll(() => api.recordings.get('recording-2')).toBe('RECORDING')
  await expect.poll(backupOf(me)).toBe('on')
})

test('one whose start got no answer is found and stopped', async () => {
  const { me } = await inCall()
  api.answer = (c) => {
    if (c.method !== 'POST' || c.path !== '/recordings') return undefined
    api.recordings.set('recording-1', 'RECORDING')
    return new Response('Timeout', { status: 504 })
  }
  me.send({ type: 'start' })
  await expect.poll(backupOf(me)).toBe('on')
  me.send({ type: 'stop' })
  await expect.poll(() => api.recordings.get('recording-1')).toBe('UPLOADED')
})

test('a Stop that failed is sent again', async () => {
  const { me, session } = await inCall()
  me.send({ type: 'start' })
  await expect.poll(backupOf(me)).toBe('on')
  api.answer = (c) => (c.method === 'PUT' ? new Response('No', { status: 500 }) : undefined)
  me.send({ type: 'stop' })
  await expect.poll(() => api.to('PUT', /recordings/)).toHaveLength(1)
  api.answer = undefined
  await later(session)
  await me.state()
  await expect.poll(() => api.recordings.get('recording-1')).toBe('UPLOADED')
})

test('a backup that had already ended does not hold up the next take’s', async () => {
  const { me } = await inCall()
  me.send({ type: 'start' })
  await expect.poll(backupOf(me)).toBe('on')
  api.recordings.set('recording-1', 'UPLOADED')
  api.answer = (c) => (c.method === 'PUT' && c.path === '/recordings/recording-1' ? new Response('Not running', { status: 400 }) : undefined)
  me.send({ type: 'stop' })
  me.send({ type: 'start' })
  await expect.poll(() => api.recordings.get('recording-2')).toBe('RECORDING')
  await expect.poll(backupOf(me)).toBe('on')
})

test('deleting a session deletes its backups and no others', async () => {
  const { sessionId } = await inCall()
  await env.BACKUPS.put(`call/${sessionId}/a.mp4`, 'a')
  await env.BACKUPS.put(`call/${sessionId}0/b.mp4`, 'b')
  await json(host(`/${sessionId}`, 'DELETE'))
  const { objects } = await env.BACKUPS.list({ prefix: `call/${sessionId}` })
  expect(objects.map((o) => o.key)).toEqual([`call/${sessionId}0/b.mp4`])
})

test('deleting a session stops a running backup', async () => {
  const { sessionId, me } = await inCall()
  me.send({ type: 'start' })
  await expect.poll(backupOf(me)).toBe('on')
  await json(host(`/${sessionId}`, 'DELETE'))
  await expect.poll(() => api.recordings.get('recording-1')).toBe('UPLOADED')
})

const failing = (c: { path: string }) => (c.path.startsWith('/recordings') ? new Response('No', { status: 500 }) : undefined)

test('one that may be running is looked for until the answer is clear', async () => {
  const { me, session } = await inCall()
  api.answer = (c) => {
    if (c.method === 'POST' && c.path === '/recordings') api.recordings.set('recording-1', 'RECORDING')
    return failing(c)
  }
  me.send({ type: 'start' })
  await expect.poll(backupOf(me)).toBe('failed')
  me.send({ type: 'stop' })
  await expect.poll(() => api.to('GET', /active-recording/).length).toBeGreaterThan(1)
  api.answer = undefined
  await later(session)
  await me.state()
  await expect.poll(() => api.recordings.get('recording-1')).toBe('UPLOADED')
})

test('a check that fails changes nothing', async () => {
  const { me, session } = await inCall()
  me.send({ type: 'start' })
  await expect.poll(backupOf(me)).toBe('on')
  api.answer = failing
  await later(session)
  await me.state()
  await expect.poll(() => api.to('GET', /^\/recordings\/recording-1$/)).toHaveLength(1)
  expect((await me.state()).backup).toBe('on')
  expect(api.to('POST', /^\/recordings$/)).toHaveLength(1)
})

test('a Stop that failed is sent again although everyone has left', async () => {
  const { me, sam, session } = await inCall()
  me.send({ type: 'start' })
  await expect.poll(backupOf(me)).toBe('on')
  api.answer = failing
  me.send({ type: 'stop' })
  await expect.poll(() => api.to('PUT', /recordings/)).toHaveLength(1)
  for (const { socket } of [me, sam]) socket.close()
  api.answer = undefined
  await later(session)
  await expect.poll(() => runDurableObjectAlarm(session)).toBe(true)
  await expect.poll(() => api.recordings.get('recording-1')).toBe('UPLOADED')
})

test('after a delete, a failed Stop is sent again, and a file that comes late is deleted too', async () => {
  const { sessionId, me, session } = await inCall()
  me.send({ type: 'start' })
  await expect.poll(backupOf(me)).toBe('on')
  api.answer = failing
  await json(host(`/${sessionId}`, 'DELETE'))
  await expect.poll(() => api.to('PUT', /recordings/)).toHaveLength(1)
  api.answer = undefined
  await later(session)
  expect(await runDurableObjectAlarm(session)).toBe(true)
  expect(api.recordings.get('recording-1')).toBe('UPLOADED')
  await env.BACKUPS.put(`call/${sessionId}/late.mp4`, 'late')
  expect(await runDurableObjectAlarm(session)).toBe(true)
  expect((await env.BACKUPS.list({ prefix: `call/${sessionId}/` })).objects).toEqual([])
  // Once nothing was left to do, it stops.
  await runDurableObjectAlarm(session)
  expect(await runDurableObjectAlarm(session)).toBe(false)
})

test('a deleted session waits for a backup that is still being uploaded', async () => {
  const { sessionId, me, session } = await inCall()
  me.send({ type: 'start' })
  await expect.poll(backupOf(me)).toBe('on')
  api.answer = (c) => {
    if (c.method !== 'PUT') return undefined
    api.recordings.set('recording-1', 'UPLOADING')
    return Response.json({ data: {} })
  }
  await json(host(`/${sessionId}`, 'DELETE'))
  for (let i = 0; i < 3; i++) await expect.poll(() => runDurableObjectAlarm(session)).toBe(true)
  await env.BACKUPS.put(`call/${sessionId}/late.mp4`, 'late')
  api.recordings.set('recording-1', 'UPLOADED')
  await expect.poll(() => runDurableObjectAlarm(session)).toBe(true)
  expect((await env.BACKUPS.list({ prefix: `call/${sessionId}/` })).objects).toEqual([])
})
