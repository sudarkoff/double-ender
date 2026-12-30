import { expect, test } from 'vitest'
import { localClock } from '../../src/recorder/clock.ts'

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
