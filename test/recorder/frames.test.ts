import { expect, test } from 'vitest'
import { FrameRate } from '../../src/recorder/frames.ts'
import { file, fragment, header } from './mp4.ts'

const slow = (chunks: Uint8Array<ArrayBuffer>[]) => {
  const rate = new FrameRate()
  return chunks.map((c) => rate.add(c.buffer))
}

test('a picture that drops far below its frame rate is noticed, and so is its return', () => {
  expect(slow([header(), fragment(4, 120), fragment(4, 5), fragment(4, 5), fragment(4, 120)])).toEqual([false, false, true, true, false])
})

test('short stalls and cameras that are slow in the dark are fine', () => {
  expect(slow([header(), fragment(2, 60), fragment(2, 3), fragment(2, 60)])).not.toContain(true)
  expect(slow([header(), fragment(4, 60), fragment(4, 60), fragment(4, 60)])).not.toContain(true)
  // Some webcams go this low at night.
  expect(slow([header(), fragment(4, 28), fragment(4, 20), fragment(4, 20)])).not.toContain(true)
  // Two slow pieces in a row are long enough.
  expect(slow([header(), fragment(2, 3), fragment(2, 3)])).toEqual([false, false, true])
})

test('waking up from sleep is not a slow camera', () => {
  // The last picture before it lasts as long as the sleep.
  expect(slow([header(), fragment(4, 120), fragment(3600, 60, false, 3598), fragment(4, 120)])).not.toContain(true)
})

test('a length that is the same for every picture counts too', () => {
  expect(slow([header(), fragment(4, 5, true)])).toEqual([false, true])
  expect(slow([header(), fragment(4, 120, true)])).toEqual([false, false])
})

test('it does not matter where the browser cuts the file', () => {
  const whole = file(header(), fragment(4, 120), fragment(4, 5))
  for (const size of [1, 7, 50, 1000]) {
    const pieces = Array.from({ length: Math.ceil(whole.length / size) }, (_, i) => whole.slice(i * size, (i + 1) * size))
    expect(slow(pieces).at(-1)).toBe(true)
  }
})

test('other files are left alone', () => {
  expect(slow([new TextEncoder().encode('not a video at all'), fragment(9, 1)])).not.toContain(true)
  expect(slow([new Uint8Array(0), new Uint8Array(40)])).toEqual([false, false])
  // Without the start of the file nobody knows which track is the picture.
  expect(slow([fragment(9, 1), fragment(9, 1)])).not.toContain(true)
})

test('it tells how many pictures a second the last piece has', () => {
  const rate = new FrameRate()
  const perSecond = [header(), fragment(4, 120), fragment(4, 60), fragment(0.5, 1)].map((c) => {
    rate.add(c.buffer)
    return rate.perSecond
  })
  expect(perSecond).toEqual([undefined, 30, 15, undefined])
})
