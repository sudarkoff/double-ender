import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { expect, test } from 'vitest'
import { recover, saveCopy } from '../../src/recorder/recovery.ts'
import { Store } from '../../src/recorder/store.ts'
import type { TrackRecord, Transport } from '../../src/recorder/types.ts'
import { Uploader } from '../../src/recorder/uploader.ts'
import { chunk, track } from './fixtures.ts'

const encode = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer

async function setup(lockedElsewhere: string[] = []) {
  const store = await Store.open(new IDBFactory())
  const calls: string[] = []
  const takesDone: string[] = []
  const requested: [string, LockOptions][] = []
  const transport: Transport = {
    register: async () => 'sent',
    putChunk: async (t, c) => (calls.push(`put ${t.trackId} ${c.seq}`), 'sent'),
    complete: async (t) => (calls.push(`complete ${t.trackId} ${t.ended} ${t.lastSeq}`), 'sent'),
  }
  const uploader = new Uploader({ store, transport, onAlert: () => {}, onTakeDone: (_s, t) => takesDone.push(t) })
  const locks = {
    request: async (name: string, options: LockOptions, use: (lock: Lock | null) => unknown) => {
      requested.push([name, options])
      return use(lockedElsewhere.includes(name) ? null : ({ name } as Lock))
    },
  } as unknown as LockManager
  const save = async (t: Partial<TrackRecord>, texts: string[], sent = 0) => {
    const full = track(t)
    await store.putTrack(full)
    for (const [seq, text] of texts.entries())
      await store.putChunk(chunk({ trackId: full.trackId, seq, sent: seq < sent }), encode(text))
  }
  const run = async () => {
    const recovered = await recover({ store, uploader, locks })
    await uploader.idle()
    return recovered
  }
  return { store, uploader, calls, takesDone, requested, save, run }
}

test('a track cut off by a crash becomes interrupted, and only its unsent chunks upload', async () => {
  const { store, calls, requested, save, run } = await setup()
  await save({ ended: null }, ['a', 'b', 'c', 'd', 'e'], 3)
  const recovered = await run()
  expect(calls).toEqual(['put tr1 3', 'put tr1 4', 'complete tr1 interrupted 4'])
  expect(recovered).toEqual([track({ ended: 'interrupted', lastSeq: 4 })])
  expect(await store.tracks()).toEqual(recovered)
  expect(requested).toEqual([['double-ender:tr1', { ifAvailable: true }]])
})

test('a track in use by another tab is left alone', async () => {
  const { store, calls, save, run } = await setup(['double-ender:tr1'])
  await save({ ended: null }, ['a'])
  expect(await run()).toEqual([])
  expect(calls).toEqual([])
  expect(await store.tracks()).toEqual([track({ ended: null })])
})

test('a finished track with everything sent is only reported complete', async () => {
  const { calls, save, run } = await setup()
  await save({ ended: 'stopped', lastSeq: 1 }, ['a', 'b'], 2)
  await run()
  expect(calls).toEqual(['complete tr1 stopped 1'])
})

test('a track with no chunks completes, and its take is done', async () => {
  const { uploader, calls, takesDone, save, run } = await setup()
  await save({ ended: null }, [])
  await run()
  expect(calls).toEqual(['complete tr1 interrupted -1'])
  expect(uploader.pending).toBe(0)
  expect(takesDone).toEqual(['t1'])
})

function sink() {
  const written: string[] = []
  let state = 'open'
  const out = new WritableStream<Uint8Array>({
    write: (bytes) => void written.push(new TextDecoder().decode(bytes)),
    close: () => void (state = 'closed'),
    abort: () => void (state = 'aborted'),
  })
  return { out, written, state: () => state }
}

test('saveCopy writes the chunks in order and closes the file', async () => {
  const { store, save } = await setup()
  await save({ ended: 'stopped', lastSeq: 2 }, ['a', 'b', 'c'], 3)
  const file = sink()
  await saveCopy(store, 'tr1', file.out)
  expect(file.written).toEqual(['a', 'b', 'c'])
  expect(file.state()).toBe('closed')
})

test('saveCopy takes pieces that the disk had no room for from memory', async () => {
  const { store, save } = await setup()
  await save({ ended: null }, ['a', 'b'], 0)
  const file = sink()
  expect(await saveCopy(store, 'tr1', file.out, new Map([[2, encode('c')], [4, encode('e')]]))).toEqual([3])
  expect(file.written).toEqual(['a', 'b', 'c', 'e'])
})

test('saveCopy leaves out missing chunks and says which', async () => {
  const { store, save } = await setup()
  await save({ ended: 'stopped', lastSeq: 4 }, ['a', 'b', 'c', 'd'], 1)
  await store.freeOldestSent()
  const read = store.bytes.bind(store)
  store.bytes = async (trackId, seq) => (seq === 2 ? Promise.reject(new Error('unreadable')) : read(trackId, seq))
  const file = sink()
  expect(await saveCopy(store, 'tr1', file.out)).toEqual([0, 2, 4])
  expect(file.written).toEqual(['b', 'd'])
  expect(file.state()).toBe('closed')
})

test('a full disk does not stop recovery', async () => {
  const { store, calls, save, run } = await setup()
  await save({ ended: null }, ['a', 'b'], 1)
  store.patchTrack = () => Promise.reject(new DOMException('full', 'QuotaExceededError'))
  expect(await run()).toEqual([track({ ended: 'interrupted', lastSeq: 1 })])
  expect(calls).toEqual(['put tr1 1', 'complete tr1 interrupted 1'])
})

test('one unreadable track does not stop the others', async () => {
  const { store, calls, save, run } = await setup()
  await save({ trackId: 'a', takeId: 'ta', ended: null }, ['x'])
  await save({ trackId: 'b', takeId: 'tb', ended: null }, ['y'])
  const chunks = store.chunks.bind(store)
  store.chunks = async (id) => (id === 'a' ? Promise.reject(new Error('unreadable')) : chunks(id))
  await run()
  expect(calls).toEqual(['put b 0', 'complete b interrupted 0'])
  expect((await store.tracks()).find((t) => t.trackId === 'a')?.ended).toBeNull()
})
