import { beforeEach, expect, test, vi } from 'vitest'
import type { Found } from '../../src/shared/protocol.ts'
import { type Answer, Eyes, type Helper, type Question } from '../../web/lib/eyes.ts'
import type { Look } from '../../web/lib/look.ts'
import { track } from '../recorder/fixtures.ts'

const cam = (takeId = 't') => ({ ...track(), trackId: `cam-${takeId}`, takeId, kind: 'cam' as const })
const chunk = (seq: number) => ({ trackId: 'cam-t', seq, startMs: seq * 4000, endMs: (seq + 1) * 4000, size: 1, sha256: '', sent: false })
const black: Look = { light: 0, spread: 0, change: undefined, sharpest: { fine: 0, share: 0 }, middle: { fine: 0, share: 0 } }

let asked: Question[]
let helper: Helper & { isOver: boolean }
let found: [string, string, Found[]][]
let isStruggling: boolean
let eyes: Eyes
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  asked = []
  found = []
  isStruggling = false
  helper = { onmessage: null, onerror: null, isOver: false, postMessage: (q) => void asked.push(q), terminate: () => void (helper.isOver = true) }
  eyes = new Eyes({ onFound: (...args) => found.push(args), isStruggling: () => isStruggling, open: () => helper })
  return () => vi.restoreAllMocks()
})
const add = (seq: number) => eyes.add(cam(), chunk(seq), new ArrayBuffer(1))
const answer = (look?: Look) => helper.onmessage!({ data: { id: asked.filter((q) => q.bytes).at(-1)!.id, look } } as MessageEvent<Answer>)

test('tells what it found', () => {
  for (const seq of [0, 1]) {
    add(seq)
    answer(black)
  }
  expect(found).toMatchObject([['t', 'cam-t', [{ kind: 'black', startMs: 0, endMs: 8000 }]]])
})

test('it passes pieces over when it can’t keep up, but every byte is read', () => {
  for (let seq = 0; seq < 5; seq++) add(seq)
  expect(asked.map((q) => q.isLooking)).toEqual([true, true, false, false, false])
  expect(asked.every((q) => q.bytes)).toBe(true)
})

test('it seldom looks while the computer struggles', () => {
  isStruggling = true
  for (let seq = 0; seq < 9; seq++) {
    add(seq)
    answer()
  }
  expect(asked.flatMap((q, i) => (q.isLooking ? [i] : []))).toEqual([3, 7])
})

test('the end of the take waits for the last answer, and then the track is forgotten', async () => {
  add(0)
  const done = vi.fn()
  const end = eyes.finish('t').then(done)
  await Promise.resolve()
  expect(done).not.toHaveBeenCalled()
  answer()
  await end
  expect(asked.at(-1)).toEqual({ id: -1, trackId: 'cam-t' })
  await eyes.finish('t')
})

test('someone who comes back into the take while it ends keeps being looked at, and nobody waits for them', async () => {
  add(0)
  const first = asked[0]!.id
  const end = eyes.finish('t')
  eyes.add({ ...cam(), trackId: 'cam-2' }, chunk(0), new ArrayBuffer(1))
  helper.onmessage!({ data: { id: first } } as MessageEvent<Answer>)
  await end
  expect(asked.filter((q) => !q.bytes).map((q) => q.trackId)).toEqual(['cam-t'])
})

test('a helper that hangs during a take doesn’t pile up pieces', () => {
  for (let seq = 0; seq < 900; seq++) add(seq)
  expect(asked).toHaveLength(6)
  expect(helper.isOver).toBe(true)
})

test('a helper that breaks, hangs or can’t be had holds nothing up', async () => {
  add(0)
  const end = eyes.finish('t')
  helper.onerror!({ message: 'not found' } as ErrorEvent)
  await end
  expect(helper.isOver).toBe(true)
  add(1)
  expect(asked.filter((q) => q.bytes)).toHaveLength(1)

  vi.useFakeTimers()
  const hanging = new Eyes({ onFound: () => {}, isStruggling: () => false, open: () => ({ ...helper }) })
  hanging.add(cam(), chunk(0), new ArrayBuffer(1))
  const late = hanging.finish('t')
  await vi.advanceTimersByTimeAsync(10_000)
  await late
  vi.useRealTimers()

  for (const open of [() => undefined, () => { throw new Error('no') }]) {
    const none = new Eyes({ onFound: () => {}, isStruggling: () => false, open })
    none.add(cam(), chunk(0), new ArrayBuffer(1))
    await none.finish('t')
  }
})
