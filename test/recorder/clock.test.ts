import { expect, test } from 'vitest'
import { localClock, ServerClock } from '../../src/recorder/clock.ts'

test('the clock follows the monotonic timer and ignores small wall clock changes', () => {
  const time = { mono: 0, wall: 1000 }
  const clock = localClock(() => time.mono, () => time.wall)
  Object.assign(time, { mono: 500, wall: 1900 })
  expect(clock()).toBe(1500)
  Object.assign(time, { mono: 600, wall: 0 })
  expect(clock()).toBe(1600)
})

test('the clock catches up after a sleep that paused the monotonic timer', () => {
  const time = { mono: 0, wall: 1000 }
  const clock = localClock(() => time.mono, () => time.wall)
  Object.assign(time, { mono: 10, wall: 61_010 })
  expect(clock()).toBe(61_010)
  Object.assign(time, { mono: 20, wall: 61_020 })
  expect(clock()).toBe(61_020)
})

test('server time comes from the shortest round trip of the last ten', async () => {
  let local = 1000
  const clock = new ServerClock(() => local)
  expect(clock.check).toBeNull()
  expect(clock.now()).toBe(1000)
  clock.sample(1000, 5050, 1100)
  await clock.synced
  expect(clock.check).toEqual({ offsetMs: 4000, roundTripMs: 100 })
  expect(clock.now()).toBe(5000)
  clock.sample(2000, 6015, 2020)
  expect(clock.check).toEqual({ offsetMs: 4005, roundTripMs: 20 })
  for (let i = 0; i < 9; i++) clock.sample(3000, 7100, 3100)
  expect(clock.check).toEqual({ offsetMs: 4005, roundTripMs: 20 })
  clock.sample(3000, 7100, 3100)
  expect(clock.check).toEqual({ offsetMs: 4050, roundTripMs: 100 })
  local = 4000
  expect(clock.now()).toBe(8050)
})
