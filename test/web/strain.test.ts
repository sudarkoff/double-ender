import { beforeEach, expect, test } from 'vitest'
import { Strain } from '../../web/lib/strain.ts'

const SECOND = 1000
let strain: Strain
let now: number
beforeEach(() => {
  strain = new Strain()
  now = 0
})
/** Pieces of four seconds with this many pictures a second. */
const pieces = (count: number, perSecond: number, isBusy = false) => {
  for (let i = 0; i < count; i++) {
    now += 4 * SECOND
    if (isBusy) strain.isBusy(now)
    strain.addRate(perSecond, now)
  }
  return [strain.isSmall, strain.isHarmed]
}

test('a busy computer that gets everything done is left alone', () => {
  expect(pieces(30, 30, true)).toEqual([false, false])
  // A little less is normal.
  expect(pieces(30, 24, true)).toEqual([false, false])
})

test('one bad piece is nothing, two make the call’s picture small', () => {
  pieces(3, 30)
  expect(pieces(1, 15)).toEqual([false, false])
  expect(pieces(1, 30)).toEqual([false, false])
  expect(pieces(2, 15)).toEqual([true, false])
})

test('checks that had to wait make it small at once', () => {
  strain.fellBehind(now)
  expect(strain.isSmall).toBe(true)
  expect(pieces(10, 30)).toEqual([true, false])
})

test('it grows back after a calm minute, but the second time it stays', () => {
  strain.fellBehind(now)
  expect(pieces(14, 30)).toEqual([true, false])
  expect(pieces(1, 30)).toEqual([false, false])
  strain.fellBehind(now)
  expect(pieces(100, 30)).toEqual([true, false])
})

test('the host is told when a small picture didn’t help, until the recording is good again', () => {
  pieces(3, 30)
  expect(pieces(6, 15, true)).toEqual([true, false])
  expect(pieces(1, 15, true)).toEqual([true, true])
  // One good piece among bad ones doesn't make it flicker.
  expect(pieces(1, 30, true)).toEqual([true, true])
  expect(pieces(1, 15, true)).toEqual([true, true])
  expect(pieces(2, 30, true)).toEqual([true, false])
})

test('a camera that is slow in the dark is not a struggling computer', () => {
  pieces(3, 30)
  expect(pieces(40, 15)).toEqual([true, false])
  const dark = new Strain()
  for (let i = 1; i < 40; i++) dark.addRate(10, i * 4 * SECOND)
  expect([dark.isSmall, dark.isHarmed]).toEqual([false, false])
})

test('one busy moment in a dark room is soon forgotten', () => {
  pieces(3, 30)
  pieces(10, 15)
  strain.isBusy(now)
  expect(pieces(1, 15)).toEqual([true, true])
  expect(pieces(15, 15)).toEqual([true, false])
})

test('a few faster seconds don’t make the usual rate look bad', () => {
  pieces(1, 60)
  expect(pieces(20, 30, true)).toEqual([false, false])
})

test('it grows back also when no more frame rates come', () => {
  strain.fellBehind(now)
  strain.tick(now + 59 * SECOND)
  expect(strain.isSmall).toBe(true)
  strain.tick(now + 60 * SECOND)
  expect(strain.isSmall).toBe(false)
})
