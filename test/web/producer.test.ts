import { beforeEach, expect, test, vi } from 'vitest'
import type { Found } from '../../src/shared/protocol.ts'
import { Producer } from '../../web/lib/producer.ts'
import { track } from '../recorder/fixtures.ts'
import { block, cluster, HEADER, packet } from '../recorder/webm.ts'

const first = Uint8Array.from([...HEADER, ...cluster(0), ...block(0, packet(1))]).buffer
const good = Array.from({ length: 40 }, () => ({ db: -25, over: 0 }))
const bad = good.map((w) => ({ ...w, over: 500 }))
const mic = (takeId = 't') => ({ ...track(), trackId: `mic-${takeId}`, takeId, kind: 'mic' as const })
const chunk = (seq: number, trackId = 'mic-t') => ({ trackId, seq, startMs: seq * 4000, endMs: (seq + 1) * 4000, size: 1, sha256: '', sent: false })

let found: [string, string, Found[]][]
/** Each piece that is being opened, to be answered by the test. */
let opening: PromiseWithResolvers<typeof good | undefined>[]
let reads: number[]
let producer: Producer
const settle = () => new Promise((r) => setTimeout(r))

beforeEach(() => {
  found = []
  opening = []
  reads = []
  producer = new Producer({
    read: async (_, seq) => {
      reads.push(seq)
      return first
    },
    live: () => [],
    onFound: (...args) => found.push(args),
    open: () => {
      const one = Promise.withResolvers<typeof good | undefined>()
      opening.push(one)
      return one.promise
    },
  })
})
const answer = async (windows: typeof good | undefined) => {
  opening.shift()!.resolve(windows)
  await settle()
}

test('tells what it found, and only when that changes', async () => {
  for (const [seq, windows] of [good, bad, good].entries()) {
    producer.add(mic(), chunk(seq), first)
    await settle()
    await answer(windows)
  }
  expect(found).toMatchObject([['t', 'mic-t', [{ kind: 'distorted', startMs: 4000, endMs: 8000 }]]])
})

test('opens one piece at a time, and puts off what it can’t manage until the end', async () => {
  for (let seq = 0; seq < 6; seq++) producer.add(mic(), chunk(seq), first)
  expect(opening).toHaveLength(1)
  await settle()
  // The one it was at, and the newest.
  while (opening.length) await answer(good)
  expect(reads).toEqual([])
  let isDone = false
  void producer.finish('t').then(() => (isDone = true))
  await settle()
  expect(isDone).toBe(false)
  while (opening.length) await answer(bad)
  expect(isDone).toBe(true)
  expect(reads).toEqual([1, 2, 3, 4])
  expect(found.at(-1)).toMatchObject(['t', 'mic-t', [{ startMs: 4000, endMs: 20_000 }]])
})

test('a new take goes before what is left of the last one', async () => {
  for (let seq = 0; seq < 6; seq++) producer.add(mic(), chunk(seq), first)
  void producer.finish('t')
  producer.add(mic('u'), chunk(0, 'mic-u'), first)
  await answer(good)
  await answer(good)
  await answer(bad)
  expect(found.at(-1)![0]).toBe('u')
})

test('a piece that fails to open for another reason is left out, and the rest goes on', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  producer.add(mic(), chunk(0), first)
  opening.shift()!.reject(new Error('No sound here'))
  await settle()
  producer.add(mic(), chunk(1), first)
  await answer(undefined)
  expect(found).toMatchObject([['t', 'mic-t', [{ kind: 'unreadable', startMs: 4000 }]]])
  await producer.finish('t')
})

test('a take with nothing to look at is finished at once', async () => {
  await producer.finish('t')
})
