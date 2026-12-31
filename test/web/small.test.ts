import { expect, test } from 'vitest'
import { areSame, constraints, levelHint } from '../../web/lib/media.ts'
import { clockText, Standstill, TimeLeft } from '../../web/lib/progress.ts'

test('the level hint', () => {
  expect([-90, -61, -59, -31, -29, -4, -2, 0].map(levelHint)).toEqual([
    'silent', 'silent', 'quiet', 'quiet', 'good', 'good', 'loud', 'loud',
  ])
})

test('two sides count as the same only when the same sound is on both, and nothing is said about silence', () => {
  const tone = (volume: number, pitch: number) => Float32Array.from({ length: 8192 }, (_, i) => volume * Math.sin((i * pitch) / 48_000))
  const mix = (a: Float32Array, b: Float32Array) => a.map((s, i) => s + b[i]!)
  const [george, adi] = [tone(0.3, 900), tone(0.3, 1700)]
  expect(areSame(george, george)).toBe(true)
  // The noise of two devices that otherwise play the same.
  expect(areSame(george, mix(george, tone(0.0005, 3000)))).toBe(true)
  expect(areSame(george, adi)).toBe(false)
  expect(areSame(george, tone(0, 1))).toBe(false)
  // Each microphone hears a good part of the other person.
  expect(areSame(mix(george, adi.map((s) => s / 3)), mix(adi, george.map((s) => s / 3)))).toBe(false)
  expect(areSame(george, george.map((s) => s / 3))).toBe(false)
  expect(areSame(tone(0.0005, 900), tone(0.0005, 900))).toBeUndefined()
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

test('a standstill is told from progress, from having nothing to do, and from sleep', () => {
  const still = new Standstill()
  const minutes = (from: number, to: number, left: number) => {
    for (let s = from * 60; s <= to * 60; s++) still.add(s * 1000, left)
    return still.isLong
  }
  expect(minutes(0, 10, 0)).toBe(false)
  expect(minutes(10, 14.9, 8)).toBe(false)
  expect(minutes(14.9, 15.1, 8)).toBe(true)
  // One piece got through.
  expect(minutes(15.1, 16, 7)).toBe(false)
  // An earlier recording was found. That is no progress.
  expect(minutes(16, 20.2, 9)).toBe(true)
  // The computer slept for an hour, so it gets another 5 minutes.
  expect(minutes(80, 84.9, 9)).toBe(false)
  expect(minutes(84.9, 85.1, 9)).toBe(true)
  // A tab in the background is only woken once a minute.
  still.add(86 * 60_000, 8)
  for (let m = 87; m <= 91; m++) still.add(m * 60_000, 8)
  expect(still.isLong).toBe(true)
})
