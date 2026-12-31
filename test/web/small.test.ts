import { expect, test } from 'vitest'
import { constraints, levelHint } from '../../web/lib/media.ts'
import { clockText, TimeLeft } from '../../web/lib/progress.ts'

test('the level hint', () => {
  expect([-90, -61, -59, -31, -29, -4, -2, 0].map(levelHint)).toEqual([
    'silent', 'silent', 'quiet', 'quiet', 'good', 'good', 'loud', 'loud',
  ])
})

test('echo cancellation is on only without headphones, and all other processing is off', () => {
  const audio = { noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 }, sampleRate: { ideal: 48_000 } }
  expect(constraints({ headphones: true }).audio).toEqual({ ...audio, echoCancellation: false })
  expect(constraints({ headphones: false, microphone: 'm' }).audio).toEqual({ ...audio, echoCancellation: true, deviceId: { exact: 'm' } })
  expect(constraints({ headphones: true, camera: 'c' }).video).toEqual({
    deviceId: { exact: 'c' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 },
  })
})

test('time left follows the speed of the last minute', () => {
  const left = new TimeLeft()
  expect(left.minutes()).toBeNull()
  left.add(0, 700)
  left.add(1000, 699)
  // Too early to say.
  expect(left.minutes()).toBeNull()
  for (let s = 10; s <= 100; s += 10) left.add(s * 1000, 700 - s)
  expect(left.minutes()).toBe(10)
  // It stalls for a minute.
  for (let s = 110; s <= 170; s += 10) left.add(s * 1000, 600)
  expect(left.minutes()).toBeNull()
  left.add(171_000, 0)
  expect(left.minutes()).toBe(0)
})

test('more arriving does not make the time negative', () => {
  const left = new TimeLeft()
  for (let s = 0; s <= 60; s += 10) left.add(s * 1000, 10 + s)
  expect(left.minutes()).toBeNull()
})

test('clock text', () => {
  expect([-5, 0, 59_999, 1_456_000, 3_661_000].map(clockText)).toEqual(['0:00', '0:00', '0:59', '24:16', '1:01:01'])
})
