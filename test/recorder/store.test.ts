import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Store } from '../../src/recorder/store.ts'
import { chunk, track } from './fixtures.ts'

let store: Store
beforeEach(async () => {
  store = await Store.open(new IDBFactory())
})
afterEach(() => vi.restoreAllMocks())

const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer

test('a saved chunk reads back, in one strict transaction', async () => {
  const open = vi.spyOn(IDBDatabase.prototype, 'transaction')
  const c = chunk({ seq: 0 })
  await store.putChunk(c, bytes('abc'))
  expect(open.mock.calls).toEqual([[['chunks', 'data'], 'readwrite', { durability: 'strict' }]])
  expect(await store.chunks('tr1')).toEqual([c])
  expect(await store.bytes('tr1', 0)).toEqual(bytes('abc'))
})

test('chunks come back in number order, for one track only', async () => {
  for (const seq of [2, 0, 1]) await store.putChunk(chunk({ seq }), bytes('x'))
  await store.putChunk(chunk({ trackId: 'tr10', seq: 0 }), bytes('x'))
  expect((await store.chunks('tr1')).map((c) => c.seq)).toEqual([0, 1, 2])
})

test('markSent changes only that chunk', async () => {
  await store.putChunk(chunk({ seq: 0 }), bytes('x'))
  await store.putChunk(chunk({ seq: 1 }), bytes('x'))
  await store.markSent('tr1', 1)
  expect((await store.chunks('tr1')).map((c) => c.sent)).toEqual([false, true])
})

test('freeOldestSent removes the bytes of the oldest sent chunk and keeps its row', async () => {
  await store.putChunk(chunk({ seq: 0, endMs: 50, sent: false }), bytes('a'))
  await store.putChunk(chunk({ seq: 1, endMs: 200, sent: true }), bytes('bb'))
  await store.putChunk(chunk({ trackId: 'tr2', seq: 0, endMs: 100, size: 3, sent: true }), bytes('ccc'))
  expect(await store.freeOldestSent()).toBe(3)
  expect(await store.bytes('tr2', 0)).toBeUndefined()
  expect(await store.chunks('tr2')).toHaveLength(1)
  expect(await store.bytes('tr1', 0)).toBeDefined()
  expect(await store.bytes('tr1', 1)).toBeDefined()
})

test('freeOldestSent moves on to the next chunk, then returns 0', async () => {
  await store.putChunk(chunk({ seq: 0, endMs: 1, size: 5, sent: true }), bytes('aaaaa'))
  await store.putChunk(chunk({ seq: 1, endMs: 2, size: 7, sent: true }), bytes('bbbbbbb'))
  expect([await store.freeOldestSent(), await store.freeOldestSent(), await store.freeOldestSent()]).toEqual([5, 7, 0])
})

test('deleteTake refuses while a chunk is unsent, unless forced', async () => {
  await store.putTrack(track())
  await store.putChunk(chunk({ seq: 0, sent: true }), bytes('a'))
  await store.putChunk(chunk({ seq: 1 }), bytes('b'))
  await expect(store.deleteTake('s1', 't1')).rejects.toThrow('unsent')
  expect(await store.tracks()).toHaveLength(1)
  expect(await store.bytes('tr1', 0)).toBeDefined()
  await store.deleteTake('s1', 't1', { force: true })
  expect(await store.tracks()).toEqual([])
  expect(await store.chunks('tr1')).toEqual([])
})

test('a chunk can bring its track record with it', async () => {
  await store.putChunk(chunk(), bytes('a'), track())
  expect(await store.tracks()).toEqual([track()])
  expect(await store.chunks('tr1')).toHaveLength(1)
})

test('deleteTake removes one take and leaves the other', async () => {
  await store.putTrack(track({ trackId: 'a', takeId: 't1' }))
  await store.putTrack(track({ trackId: 'b', takeId: 't2' }))
  await store.putChunk(chunk({ trackId: 'a', seq: 0, sent: true }), bytes('a'))
  await store.putChunk(chunk({ trackId: 'b', seq: 0 }), bytes('b'))
  await store.deleteTake('s1', 't1')
  expect((await store.tracks()).map((t) => t.trackId)).toEqual(['b'])
  expect(await store.chunks('a')).toEqual([])
  expect(await store.bytes('a', 0)).toBeUndefined()
  expect(await store.bytes('b', 0)).toEqual(bytes('b'))
})

test('patchTrack updates a track and rejects an unknown one', async () => {
  await store.putTrack(track())
  await store.patchTrack('tr1', { lastSeq: 7 })
  expect(await store.tracks()).toEqual([track({ lastSeq: 7 })])
  await expect(store.patchTrack('nope', {})).rejects.toThrow('Unknown track')
})

test('when the browser closes the database, the next access opens it again', async () => {
  const factory = new IDBFactory()
  const connections: IDBDatabase[] = []
  const open = factory.open.bind(factory)
  factory.open = (name, version) => {
    const request = open(name, version)
    request.addEventListener('success', () => connections.push(request.result))
    return request
  }
  const store = await Store.open(factory)
  await store.putChunk(chunk({ seq: 0 }), new ArrayBuffer(3))
  connections[0]!.close()
  expect((await store.bytes('tr1', 0))?.byteLength).toBe(3)
  connections[1]!.close()
  await Promise.all([store.markSent('tr1', 0), store.putChunk(chunk({ seq: 1 }), new ArrayBuffer(3))])
  expect((await store.chunks('tr1')).map((c) => c.sent)).toEqual([true, false])
  // Two at once share one new connection.
  expect(connections).toHaveLength(3)
})
