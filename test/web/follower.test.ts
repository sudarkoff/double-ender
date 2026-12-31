import { expect, test } from 'vitest'
import { ServerClock } from '../../src/recorder/clock.ts'
import type { SessionState } from '../../src/shared/protocol.ts'
import { Follower } from '../../web/lib/follower.ts'

const state = (takeId: string | null) =>
  ({ sessionId: 's', you: 'p', take: takeId && { id: takeId, startedAtMs: 0 } }) as unknown as SessionState

function setup() {
  const calls: string[] = []
  const errors: unknown[] = []
  const clock = new ServerClock(() => 0)
  const at = { live: true, media: {} as MediaStream | null, start: async () => {}, stop: async () => {} }
  const follower = new Follower({
    recorder: {
      start: async (ids) => {
        calls.push(`start ${ids.takeId} ${ids.participantId}`)
        await at.start()
      },
      stop: async (ended) => {
        calls.push(ended === 'interrupted' ? 'interrupt' : 'stop')
        await at.stop()
      },
    },
    clock,
    media: () => at.media,
    isLive: () => at.live,
    onChange: (takeId) => calls.push(`now ${takeId}`),
    onError: (e) => errors.push(e),
  })
  return { follower, calls, errors, clock, at }
}
const synced = () => {
  const all = setup()
  all.clock.sample(0, 0, 0)
  return all
}

test('it starts and stops once, however often the state comes', async () => {
  const { follower, calls } = synced()
  for (const id of [null, 't1', 't1', null, null]) await follower.update(state(id))
  expect(calls).toEqual(['start t1 p', 'now t1', 'stop', 'now null'])
})

test('it waits for the clock, and does not start a take that ended meanwhile', async () => {
  const { follower, calls, clock } = setup()
  const first = follower.update(state('t1'))
  await new Promise((r) => setTimeout(r, 5))
  expect(calls).toEqual([])
  const second = follower.update(state(null))
  clock.sample(0, 0, 0)
  await Promise.all([first, second])
  expect(calls).toEqual([])
})

test('a stop that comes while starting runs after it', async () => {
  const { follower, calls, at } = synced()
  let go = () => {}
  at.start = () => new Promise((resolve) => (go = resolve))
  const first = follower.update(state('t1'))
  await new Promise((r) => setTimeout(r, 5))
  const second = follower.update(state(null))
  expect(calls).toEqual(['start t1 p'])
  go()
  await Promise.all([first, second])
  expect(calls).toEqual(['start t1 p', 'now t1', 'stop', 'now null'])
})

test('a new take stops the old one first', async () => {
  const { follower, calls } = synced()
  await follower.update(state('t1'))
  await follower.update(state('t2'))
  expect(calls).toEqual(['start t1 p', 'now t1', 'stop', 'now null', 'start t2 p', 'now t2'])
})

test('without devices it waits, and joins the running take when they are on', async () => {
  const { follower, calls, at } = synced()
  at.media = null
  await follower.update(state('t1'))
  expect(calls).toEqual([])
  at.media = {} as MediaStream
  await follower.devicesChanged()
  expect(calls).toEqual(['start t1 p', 'now t1'])
})

test('a failed start is reported once, and tried again when the devices are opened again', async () => {
  const { follower, calls, errors, at } = synced()
  at.start = async () => Promise.reject(new Error('no camera'))
  await follower.update(state('t1'))
  await follower.update(state('t1'))
  expect(errors).toHaveLength(1)
  expect(calls).toEqual(['start t1 p'])
  at.start = async () => {}
  await follower.devicesChanged()
  expect(calls).toEqual(['start t1 p', 'start t1 p', 'now t1'])
})

test('leave() stops for good', async () => {
  const { follower, calls } = synced()
  await follower.update(state('t1'))
  await follower.leave()
  await follower.update(state('t1'))
  expect(calls).toEqual(['start t1 p', 'now t1', 'interrupt', 'now null'])
})

test('it does not start with a dead camera, but goes on recording the sound when one dies', async () => {
  const { follower, calls, at } = synced()
  at.live = false
  await follower.update(state('t1'))
  expect(calls).toEqual([])
  at.live = true
  await follower.devicesChanged()
  at.live = false
  await follower.update(state('t1'))
  expect(calls).toEqual(['start t1 p', 'now t1'])
})
