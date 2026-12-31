import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Store } from '../../src/recorder/store.ts'
import type { Alert, ChunkMeta, TrackRecord, Transport, UploadResult } from '../../src/recorder/types.ts'
import { Uploader } from '../../src/recorder/uploader.ts'
import { turns as settle } from './fakes.ts'
import { chunk, track } from './fixtures.ts'

const body = (n = 1) => new ArrayBuffer(n)
let windowEvents: EventTarget
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  windowEvents = new EventTarget()
  vi.stubGlobal('addEventListener', windowEvents.addEventListener.bind(windowEvents))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

type Answer = UploadResult | Promise<UploadResult>

async function setup(answer: (call: string) => Answer = () => 'sent') {
  const store = await Store.open(new IDBFactory())
  const calls: string[] = []
  const alerts: Alert[] = []
  const takesDone: string[] = []
  const signals: AbortSignal[] = []
  const call = async (name: string) => {
    calls.push(name)
    return answer(name)
  }
  const transport: Transport = {
    register: (t) => call(`register ${t.trackId}`),
    putChunk: (t, c, _bytes, signal) => {
      signals.push(signal)
      return call(`put ${t.trackId} ${c.seq}`)
    },
    complete: (t) => call(`complete ${t.trackId} ${t.lastSeq}`),
  }
  const uploader = new Uploader({
    store,
    transport,
    onAlert: (a) => alerts.push(a),
    onTakeDone: (s, t) => takesDone.push(`${s}/${t}`),
    random: () => 0.5,
  })
  /** Puts a track on disk with `count` chunks and queues it. */
  const record = async (over: Partial<TrackRecord> = {}, count = 2) => {
    const t = track({ lastSeq: count - 1, ended: 'stopped', ...over })
    await store.putTrack(t)
    uploader.add(t)
    for (let seq = 0; seq < count; seq++) {
      const c: ChunkMeta = chunk({ trackId: t.trackId, seq })
      await store.putChunk(c, body())
      uploader.enqueue(t, c)
    }
    return t
  }
  return { store, transport, uploader, calls, alerts, takesDone, signals, record }
}

test('a track is registered, uploaded in order and completed', async () => {
  const { uploader, calls, record, store } = await setup()
  uploader.finish(await record({}, 3))
  await settle()
  expect(calls).toEqual(['register tr1', 'put tr1 0', 'put tr1 1', 'put tr1 2', 'complete tr1 2'])
  expect((await store.chunks('tr1')).every((c) => c.sent)).toBe(true)
  expect(uploader.pending).toBe(0)
  await uploader.idle()
})

test('mic goes on while cam is stuck, and holding cam stops only new cam uploads', async () => {
  const { uploader, calls, record } = await setup((c) => (c === 'put cam 0' ? new Promise(() => {}) : 'sent'))
  uploader.holdCam(true)
  await record({ trackId: 'cam', kind: 'cam' })
  await record({ trackId: 'mic', kind: 'mic' })
  await settle()
  expect(calls).toEqual(['register mic', 'put mic 0', 'put mic 1'])
  uploader.holdCam(false)
  await settle()
  expect(calls.slice(3)).toEqual(['register cam', 'put cam 0'])
})

test('cam sends one chunk at a time, or three after the take', async () => {
  const { uploader, calls, record } = await setup((c) => (c.startsWith('put') ? new Promise(() => {}) : 'sent'))
  await record({ trackId: 'cam', kind: 'cam' }, 5)
  await settle()
  expect(calls.filter((c) => c.startsWith('put'))).toHaveLength(1)
  uploader.setCamParallel(3)
  await settle()
  expect(calls.filter((c) => c.startsWith('put'))).toEqual(['put cam 0', 'put cam 1', 'put cam 2'])
})

test('retries wait 1, 2, 4, 8, 16, 30 and 30 seconds, then start over after a success', async () => {
  let failing = true
  const { calls, record } = await setup((c) => (failing && c.startsWith('put') ? 'retry' : 'sent'))
  await record({}, 1)
  await settle()
  let expected = 1
  for (const seconds of [1, 2, 4, 8, 16, 30, 30]) {
    await vi.advanceTimersByTimeAsync(seconds * 1000 - 1)
    await settle()
    expect(calls.filter((c) => c === 'put tr1 0')).toHaveLength(expected)
    await vi.advanceTimersByTimeAsync(1)
    await settle()
    expect(calls.filter((c) => c === 'put tr1 0')).toHaveLength(++expected)
  }
  failing = false
  await vi.advanceTimersByTimeAsync(30_000)
  await settle()
  failing = true
  await record({ trackId: 'tr2' }, 1)
  await settle()
  await vi.advanceTimersByTimeAsync(1000)
  await settle()
  expect(calls.filter((c) => c === 'put tr2 0')).toHaveLength(2)
})

test('coming back online retries at once', async () => {
  let online = false
  const { calls, record } = await setup(() => (online ? 'sent' : 'retry'))
  await record({}, 1)
  await settle()
  online = true
  windowEvents.dispatchEvent(new Event('online'))
  await settle()
  expect(calls).toEqual(['register tr1', 'register tr1', 'put tr1 0'])
})

test('a transport that throws counts as a retry', async () => {
  let first = true
  const { calls, record } = await setup((c) => {
    if (c.startsWith('put') && first) {
      first = false
      throw new Error('network')
    }
    return 'sent'
  })
  await record({}, 1)
  await settle()
  await vi.advanceTimersByTimeAsync(1000)
  await settle()
  expect(calls.filter((c) => c === 'put tr1 0')).toHaveLength(2)
})

test('an upload with no answer is aborted after 120 seconds and retried', async () => {
  let stuck = true
  const { calls, signals, record } = await setup((c) => (c.startsWith('put') && stuck ? new Promise(() => {}) : 'sent'))
  await record({}, 1)
  await settle()
  await vi.advanceTimersByTimeAsync(119_999)
  expect(signals[0]?.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(signals[0]?.aborted).toBe(true)
  stuck = false
  await settle()
  await vi.advanceTimersByTimeAsync(1000)
  await settle()
  expect(calls.filter((c) => c === 'put tr1 0')).toHaveLength(2)
})

test('401 pauses both lanes with one alert, and resume() carries on', async () => {
  let allowed = false
  const { uploader, calls, alerts, record } = await setup(() => (allowed ? 'sent' : 'auth'))
  await record({ trackId: 'mic' }, 1)
  await record({ trackId: 'cam', kind: 'cam' }, 1)
  await settle()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(alerts).toEqual([{ type: 'auth', sessionId: 's1' }])
  const before = calls.length
  allowed = true
  uploader.resume()
  await settle()
  expect(calls.slice(before).sort()).toEqual(['put cam 0', 'put mic 0', 'register cam', 'register mic'])
})

test('401 for one session leaves the others uploading', async () => {
  const { uploader, calls, alerts, record } = await setup((c) => (c.includes('old') ? 'auth' : 'sent'))
  uploader.finish(await record({ trackId: 'old', sessionId: 'old' }))
  uploader.finish(await record({ trackId: 'new', sessionId: 'new' }))
  await settle()
  expect(alerts).toEqual([{ type: 'auth', sessionId: 'old' }])
  // Nothing more will happen for the old one, so nobody has to wait for it.
  expect(uploader.pending).toBe(0)
  await uploader.idle()
  expect(calls).toEqual(['register old', 'register new', 'put new 0', 'put new 1', 'complete new 1'])
})

test('a refused chunk is skipped and kept, and the take is not declared done', async () => {
  const { uploader, store, calls, alerts, takesDone, record } = await setup((c) => (/put a [01]/.test(c) ? 'refused' : 'sent'))
  uploader.finish(await record({ trackId: 'a' }, 3))
  await settle()
  expect(calls).toEqual(['register a', 'put a 0', 'put a 1', 'put a 2', 'complete a 2'])
  expect(alerts).toEqual([{ type: 'refused', trackId: 'a' }])
  expect((await store.chunks('a')).map((c) => c.sent)).toEqual([false, false, true])
  expect(takesDone).toEqual([])
})

test('a refused track stops, and later ones go on', async () => {
  const { uploader, calls, alerts, record } = await setup((c) => (c === 'register a' ? 'refused' : 'sent'))
  uploader.finish(await record({ trackId: 'a' }))
  uploader.finish(await record({ trackId: 'b' }))
  await settle()
  expect(alerts).toEqual([{ type: 'refused', trackId: 'a' }])
  expect(calls).toEqual(['register a', 'register b', 'put b 0', 'put b 1', 'complete b 1'])
})

test('409 stops that track only and keeps its bytes', async () => {
  const { uploader, store, calls, alerts, record } = await setup((c) => (c === 'put a 0' ? 'conflict' : 'sent'))
  uploader.finish(await record({ trackId: 'a' }))
  uploader.finish(await record({ trackId: 'b' }))
  await settle()
  expect(alerts).toEqual([{ type: 'conflict', trackId: 'a' }])
  expect(calls).not.toContain('put a 1')
  expect(calls).toContain('complete b 1')
  expect(await store.bytes('a', 0)).toBeDefined()
})

test('410 deletes the session locally and stops', async () => {
  const { uploader, store, calls, record } = await setup((c) => (c === 'put tr1 0' ? 'gone' : 'sent'))
  uploader.finish(await record())
  await settle()
  expect(await store.tracks()).toEqual([])
  expect(calls).toEqual(['register tr1', 'put tr1 0'])
  await uploader.idle()
})

test('chunks held in memory go first and are released once sent', async () => {
  const { uploader, store, calls } = await setup()
  const t = track()
  await store.putTrack(t)
  uploader.holdCam(true)
  const cam = { ...t, trackId: 'cam', kind: 'cam' as const }
  uploader.add(cam)
  await store.putChunk(chunk({ trackId: 'cam', seq: 0 }), body())
  uploader.enqueue(cam, chunk({ trackId: 'cam', seq: 0 }))
  uploader.enqueue(cam, chunk({ trackId: 'cam', seq: 1, size: 9 }), body(9))
  expect(uploader.memoryBytes).toBe(9)
  uploader.holdCam(false)
  await settle()
  expect(calls).toEqual(['register cam', 'put cam 1', 'put cam 0'])
  expect(uploader.memoryBytes).toBe(0)
})

test('a chunk whose bytes are gone is skipped with an alert, and the take is not declared done', async () => {
  const { uploader, calls, alerts, takesDone, store } = await setup()
  const t = track({ lastSeq: 0, ended: 'interrupted' })
  await store.putTrack(t)
  uploader.add(t)
  uploader.enqueue(t, chunk({ seq: 0 }))
  uploader.finish(t)
  await settle()
  expect(calls).toEqual(['register tr1', 'complete tr1 0'])
  expect(alerts).toEqual([{ type: 'read-failed', trackId: 'tr1' }])
  expect(takesDone).toEqual([])
})

test('a chunk that cannot be read is tried again later, after the readable ones', async () => {
  const { uploader, store, calls, alerts, record } = await setup()
  const read = store.bytes.bind(store)
  let broken = true
  store.bytes = async (trackId, seq) => {
    if (broken && seq === 0) throw new DOMException('closed', 'InvalidStateError')
    return read(trackId, seq)
  }
  uploader.finish(await record({}, 3))
  await settle()
  await vi.advanceTimersByTimeAsync(40_000)
  await settle()
  expect(calls).toEqual(['register tr1', 'put tr1 1', 'put tr1 2'])
  expect(uploader.pending).toBe(2)
  expect(alerts).toEqual([{ type: 'read-failed', trackId: 'tr1' }])
  broken = false
  await vi.advanceTimersByTimeAsync(40_000)
  await settle()
  expect(calls.slice(3)).toEqual(['put tr1 0', 'complete tr1 2'])
})

test('a take is not declared done when the disk cannot be read', async () => {
  const { uploader, store, takesDone, record } = await setup()
  const mic = await record({ trackId: 'mic' })
  await store.putTrack(track({ trackId: 'cam', kind: 'cam' }))
  store.tracks = () => Promise.reject(new DOMException('bad', 'UnknownError'))
  uploader.finish(mic)
  await settle()
  expect(takesDone).toEqual([])
})

test('a slow line still gets three parallel chunks through', async () => {
  // 50 KB/s shared by every upload under way. One 3 MB chunk alone takes 60 seconds.
  const active = new Set<{ left: number; done: (r: UploadResult) => void }>()
  const { uploader, store, calls, transport } = await setup()
  const arrived: number[] = []
  const slow: Transport['putChunk'] = (_t, c, _b, signal) =>
    new Promise((resolve) => {
      const upload = { left: 3_000_000, done: (r: UploadResult) => (arrived.push(c.seq), resolve(r)) }
      active.add(upload)
      signal.addEventListener('abort', () => active.delete(upload))
    })
  transport.putChunk = slow
  const t = track({ trackId: 'cam', kind: 'cam', lastSeq: 5, ended: 'stopped' })
  await store.putTrack(t)
  uploader.setCamParallel(3)
  for (let seq = 0; seq < 6; seq++) {
    await store.putChunk(chunk({ trackId: 'cam', seq }), body())
    uploader.enqueue(t, chunk({ trackId: 'cam', seq }))
  }
  uploader.finish(t)
  for (let second = 0; second < 900; second++) {
    await settle(3)
    await vi.advanceTimersByTimeAsync(1000)
    for (const upload of [...active]) {
      upload.left -= 50_000 / active.size
      if (upload.left > 0) continue
      active.delete(upload)
      upload.done('sent')
    }
  }
  await settle()
  expect(arrived.sort()).toEqual([0, 1, 2, 3, 4, 5])
  expect(calls).toContain('complete cam 5')
})

test('the take is done once, after every track on disk is complete', async () => {
  const { uploader, takesDone, record } = await setup()
  const a = await record({ trackId: 'a' })
  const b = await record({ trackId: 'b', kind: 'cam' })
  uploader.finish(a)
  await settle()
  expect(takesDone).toEqual([])
  uploader.finish(b)
  await settle()
  expect(takesDone).toEqual(['s1/t1'])
})

test('tracks that join a take after it was done, as after a reload, make it done again', async () => {
  const { uploader, takesDone, record } = await setup()
  uploader.finish(await record({ trackId: 'a' }))
  await settle()
  uploader.finish(await record({ trackId: 'b' }))
  await settle()
  expect(takesDone).toEqual(['s1/t1', 's1/t1'])
})

test('forget() deletes one session from this computer and sends no more of it', async () => {
  const { uploader, store, calls, record } = await setup(() => new Promise(() => {}))
  await record({ trackId: 'a' })
  await store.putTrack(track({ trackId: 'other', sessionId: 's2' }))
  await uploader.forget('s1')
  expect((await store.tracks()).map((t) => t.trackId)).toEqual(['other'])
  expect(uploader.pending).toBe(0)
  expect(calls).toEqual(['register a'])
})
