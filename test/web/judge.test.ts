import { beforeEach, describe, expect, test } from 'vitest'
import { type Live, SoundJudge } from '../../web/lib/judge.ts'

/** The start of the take, in server time. */
const T = 1_000_000
let live: Live[]
let judge: SoundJudge
let seq: number

beforeEach(() => {
  live = []
  judge = new SoundJudge((from, to) => live.filter((l) => l.atMs >= from && l.atMs <= to))
  seq = 0
})

interface What {
  db?: number | ((window: number) => number)
  /** How many of its windows are clipped. */
  clipped?: number
  mine?: number
  others?: number
  isBroken?: boolean
  ms?: number
}
/** The next four seconds. */
function piece({ db = -25, clipped = 0, mine = -25, others = -120, isBroken, ms = 4000 }: What = {}): void {
  const startMs = T + 4000 * seq++
  for (let t = 0; t < ms; t += 100) live.push({ atMs: startMs + t, mine, others })
  const windows = Array.from({ length: Math.floor(ms / 100) }, (_, i) => ({ db: typeof db === 'number' ? db : db(i), over: i < clipped ? 200 : 0 }))
  judge.add({ startMs, endMs: startMs + ms, windows: isBroken ? undefined : windows })
}
const many = (n: number, what?: What) => Array.from({ length: n }).forEach(() => piece(what))
/** Talks for three quarters of the time, and the room is quiet in between. */
const talk = (db: number) => (i: number) => (i % 20 < 15 ? db : -75)

test('good sound has nothing', () => {
  many(50, { db: talk(-25) })
  expect(judge.found).toEqual([])
})

describe('unreadable', () => {
  test('a piece that can’t be opened', () => {
    many(3)
    piece({ isBroken: true })
    expect(judge.found).toEqual([{ kind: 'unreadable', startMs: T + 12_000, endMs: T + 16_000, seconds: 4, isOpen: true, isSerious: true }])
  })

  test('a piece with far less sound than it should have', () => {
    judge.add({ startMs: T, endMs: T + 4000, windows: Array.from({ length: 10 }, () => ({ db: -25, over: 0 })) })
    expect(judge.found).toMatchObject([{ kind: 'unreadable' }])
  })

  test('the last one may be too short to open', () => {
    piece({ isBroken: true, ms: 400 })
    expect(judge.found).toEqual([])
  })
})

describe('silent', () => {
  test('the file is silent and the microphone isn’t', () => {
    piece()
    many(2, { db: -120 })
    expect(judge.found).toMatchObject([{ kind: 'silent', startMs: T + 4000, seconds: 8, isSerious: true }])
  })

  test('nobody talks, and the headset mutes itself', () => {
    many(3, { db: -120, mine: -90 })
    expect(judge.found).toEqual([])
  })

  test('without live levels it can’t be told', () => {
    judge = new SoundJudge(() => [])
    many(3, { db: -120 })
    expect(judge.found).toEqual([])
  })
})

describe('distorted', () => {
  test('a cough or a bump doesn’t count', () => {
    piece({ clipped: 2 })
    expect(judge.found).toEqual([])
  })

  test('for a moment it waits until after Stop', () => {
    piece()
    piece({ clipped: 5 })
    expect(judge.found).toEqual([{ kind: 'distorted', startMs: T + 4000, endMs: T + 4500, seconds: 1, isOpen: true, isSerious: false }])
  })

  test('for more than a few seconds it interrupts, and it is one moment', () => {
    many(3, { clipped: 5 })
    expect(judge.found).toEqual([{ kind: 'distorted', startMs: T, endMs: T + 8500, seconds: 9, isOpen: true, isSerious: true }])
  })

  test('it is over after ten good seconds, and the next time is another moment', () => {
    piece({ clipped: 5 })
    many(3)
    expect(judge.found).toMatchObject([{ isOpen: false }])
    piece({ clipped: 5 })
    expect(judge.found).toMatchObject([{ startMs: T, isOpen: false }, { startMs: T + 16_000, isOpen: true }])
  })

  test('there are never more than five moments', () => {
    for (let i = 0; i < 40; i++) {
      piece({ clipped: 5 })
      many(3 + (i % 9))
    }
    expect(judge.found.length).toBeGreaterThan(0)
    expect(judge.found.length).toBeLessThanOrEqual(5)
  })

  test('many short ones never add up to a long one, and a serious one is not lost among them', () => {
    for (let i = 0; i < 8; i++) {
      piece({ clipped: 3 })
      many(20)
    }
    expect(judge.found).toHaveLength(5)
    for (const f of judge.found) expect(f).toMatchObject({ isSerious: false, seconds: 1 })
    many(3, { clipped: 5 })
    expect(judge.found.at(-1)).toMatchObject({ isSerious: true, isOpen: true })
    expect(judge.found).toHaveLength(5)
  })

  test('a piece that comes late finds its place', () => {
    piece({ clipped: 5 })
    many(2)
    judge.add({ startMs: T - 4000, endMs: T, windows: Array.from({ length: 40 }, () => ({ db: -5, over: 300 })) })
    expect(judge.found).toMatchObject([{ startMs: T - 4000, endMs: T + 500, isSerious: true }])
  })
})

describe('quiet', () => {
  test('after half a minute of talking that is far too quiet', () => {
    many(9, { db: talk(-52) })
    expect(judge.found).toEqual([])
    many(3, { db: talk(-52) })
    expect(judge.found).toMatchObject([{ kind: 'quiet', startMs: T, isOpen: true, isSerious: true }])
  })

  test('it ends when they come closer', () => {
    many(12, { db: talk(-52) })
    many(8, { db: talk(-25) })
    expect(judge.found).toMatchObject([{ kind: 'quiet', isOpen: false }])
  })

  test('someone who only listens isn’t too quiet', () => {
    many(40, { db: -62 })
    expect(judge.found).toEqual([])
  })

  test('the others can be heard in their microphone', () => {
    many(40, { db: talk(-52), others: -25 })
    expect(judge.found).toEqual([])
  })
})
