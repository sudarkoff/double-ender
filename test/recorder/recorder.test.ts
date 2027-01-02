import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Recorder } from '../../src/recorder/recorder.ts'
import { Store } from '../../src/recorder/store.ts'
import type { Alert, Transport, UploadResult } from '../../src/recorder/types.ts'
import { FakeMediaRecorder, FakeStream, settle } from './fakes.ts'
import { fragment, header } from './mp4.ts'

const ids = { sessionId: 's1', takeId: 't1', participantId: 'p1' }
let recorders: FakeMediaRecorder[]
beforeEach(() => {
  recorders = []
  vi.stubGlobal('MediaStream', FakeStream)
  vi.stubGlobal(
    'MediaRecorder',
    class extends FakeMediaRecorder {
      static isTypeSupported = () => true
      constructor(stream: MediaStream, options: MediaRecorderOptions) {
        super(stream, options)
        recorders.push(this)
      }
    },
  )
})
afterEach(() => void vi.unstubAllGlobals())

async function setup(answer: UploadResult | Promise<UploadResult> = 'sent') {
  const store = await Store.open(new IDBFactory())
  const alerts: Alert[] = []
  const locks: string[] = []
  const sent: string[] = []
  const slow: boolean[] = []
  const transport: Transport = {
    register: async () => 'sent',
    putChunk: async (t, c) => {
      sent.push(`${t.kind} ${c.seq}`)
      return answer
    },
    complete: async () => 'sent',
  }
  const recorder = new Recorder({
    store,
    transport,
    clock: () => 1000,
    clockCheck: () => ({ offsetMs: 7, roundTripMs: 9 }),
    locks: {
      request: (name: string, held: () => Promise<void>) => {
        locks.push(name)
        return held()
      },
    } as unknown as LockManager,
    onSeq: () => {},
    onAlert: (a) => alerts.push(a),
    onTakeDone: () => {},
    onSlow: (isSlow) => slow.push(isSlow),
  })
  const start = async () => {
    await recorder.start(ids, new FakeStream() as unknown as MediaStream)
    const cam = recorders.find((r) => r.options.videoBitsPerSecond)!
    const mic = recorders.find((r) => !r.options.videoBitsPerSecond)!
    cam.begin()
    mic.begin()
    return { cam, mic }
  }
  return { store, recorder, alerts, locks, sent, slow, start }
}

const full = (name: string) => () => Promise.reject(new DOMException('full', name))
const quota = full('QuotaExceededError')

test('start records cam and mic from the same audio track, on disk and locked first', async () => {
  const { store, locks, start } = await setup()
  const { cam, mic } = await start()
  expect(cam.stream.getTracks().map((t) => t.kind)).toEqual(['video', 'audio'])
  expect(mic.stream.getTracks()).toEqual(cam.stream.getAudioTracks())
  await settle()
  const tracks = await store.tracks()
  expect(tracks.map((t) => t.kind).sort()).toEqual(['cam', 'mic'])
  expect(locks.sort()).toEqual(tracks.map((t) => `double-ender:${t.trackId}`).sort())
  expect(tracks.every((t) => t.startedAtMs === 1000 && t.mimeType.endsWith(';actual') && t.participantId === 'p1')).toBe(true)
  expect(tracks.map((t) => t.clock)).toEqual(Array(2).fill({ offsetMs: 7, roundTripMs: 9 }))
  expect(tracks.find((t) => t.kind === 'cam')?.settings).toEqual({ video: { fake: 'video' }, audio: { fake: 'audio' } })
})

test('stop marks both tracks stopped with their last number, and everything uploads', async () => {
  const { store, recorder, sent, start } = await setup()
  const { cam, mic } = await start()
  cam.data('v')
  mic.data('a')
  mic.data('b')
  await recorder.stop()
  const tracks = await store.tracks()
  expect(Object.fromEntries(tracks.map((t) => [t.kind, [t.ended, t.lastSeq]]))).toEqual({
    cam: ['stopped', 0],
    mic: ['stopped', 1],
  })
  await recorder.uploader.idle()
  expect(sent.sort()).toEqual(['cam 0', 'mic 0', 'mic 1'])
})

// Chrome 159 says DataError when it is the disk that is full, not the site's share of it.
test.each(['QuotaExceededError', 'DataError'])('a full disk frees sent chunks and tries again, without an alert: %s', async (name) => {
  const { store, alerts, start } = await setup()
  const { mic } = await start()
  mic.data('a')
  await settle()
  const free = vi.spyOn(store, 'freeOldestSent')
  vi.spyOn(store, 'putChunk').mockImplementationOnce(full(name))
  mic.data('b')
  await settle()
  expect(free).toHaveBeenCalledTimes(1)
  const [t] = (await store.tracks()).filter((t) => t.kind === 'mic')
  expect(await store.chunks(t!.trackId)).toHaveLength(2)
  expect(alerts).toEqual([])
})

test('a disk with nothing to free uploads from memory and alerts once', async () => {
  const { store, alerts, sent, start } = await setup()
  const { mic } = await start()
  vi.spyOn(store, 'putChunk').mockImplementation(quota)
  mic.data('a')
  mic.data('b')
  await settle()
  expect(sent).toEqual(['mic 0', 'mic 1'])
  expect(alerts.map((a) => a.type)).toEqual(['disk-full'])
})

test('any other write error also uploads from memory', async () => {
  const { store, alerts, sent, start } = await setup()
  const { mic } = await start()
  vi.spyOn(store, 'putChunk').mockImplementation(() => Promise.reject(new DOMException('bad', 'UnknownError')))
  mic.data('a')
  await settle()
  expect(sent).toEqual(['mic 0'])
  expect(alerts.map((a) => a.type)).toEqual(['write-failed'])
})

test('past 200 MB in memory, cam stops and mic goes on', async () => {
  const { store, recorder, alerts, start } = await setup(new Promise<UploadResult>(() => {}))
  const { cam, mic } = await start()
  vi.spyOn(store, 'putChunk').mockImplementation(quota)
  const memory = vi.spyOn(recorder.uploader, 'memoryBytes', 'get')
  memory.mockReturnValue(200 * 1024 * 1024)
  cam.data('v')
  await settle()
  expect(cam.state).toBe('recording')
  memory.mockReturnValue(200 * 1024 * 1024 + 1)
  mic.data('a')
  await settle()
  expect([cam.state, mic.state]).toEqual(['inactive', 'recording'])
  expect(alerts.filter((a) => a.type === 'cam-dropped')).toHaveLength(1)
})

test('a track record that failed to save is saved with its next chunk', async () => {
  const { store, start } = await setup()
  vi.spyOn(store, 'putTrack').mockImplementation(quota)
  const { mic } = await start()
  mic.data('a')
  await settle()
  const [saved] = await store.tracks()
  expect(saved).toMatchObject({ kind: 'mic', startedAtMs: 1000 })
  expect(await store.chunks(saved!.trackId)).toHaveLength(1)
})

test('a full disk makes room for the track record too', async () => {
  const { store, alerts, start } = await setup()
  const free = vi.spyOn(store, 'freeOldestSent').mockResolvedValue(1)
  vi.spyOn(store, 'putTrack').mockImplementationOnce(quota)
  await start()
  await settle()
  expect(free).toHaveBeenCalledTimes(1)
  expect(await store.tracks()).toHaveLength(2)
  expect(alerts).toEqual([])
})

test('a disk write that never answers falls back to memory, and stop() still works', async () => {
  const { store, recorder, alerts, sent, start } = await setup()
  const { mic } = await start()
  await settle()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const never = () => new Promise<never>(() => {})
    vi.spyOn(store, 'putChunk').mockImplementation(never)
    vi.spyOn(store, 'putTrack').mockImplementation(never)
    vi.spyOn(store, 'markSent').mockImplementation(never)
    mic.data('a')
    mic.data('bcd')
    expect(recorder.pending).toBe(2)
    await settle()
    await vi.advanceTimersByTimeAsync(10_000)
    await settle()
    expect(sent).toEqual(['mic 0'])
    // Once the disk is known to be stuck, later chunks wait only a second for it.
    await vi.advanceTimersByTimeAsync(1000)
    await settle()
    expect(sent).toEqual(['mic 0', 'mic 1'])
    expect(alerts.map((a) => a.type)).toEqual(['write-failed'])
    let stopped = false
    void recorder.stop().then(() => (stopped = true))
    await settle()
    await vi.advanceTimersByTimeAsync(5000)
    await settle()
    expect(stopped).toBe(true)
    expect(recorder.pending).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

test('if the camera fails to start, the microphone is stopped and start() fails', async () => {
  const { store, recorder } = await setup()
  const original = FakeMediaRecorder.prototype.start
  vi.spyOn(FakeMediaRecorder.prototype, 'start').mockImplementation(function (this: FakeMediaRecorder, ms) {
    if (this.options.videoBitsPerSecond) throw new DOMException('no', 'NotSupportedError')
    original.call(this, ms)
  })
  await expect(recorder.start(ids, new FakeStream() as unknown as MediaStream)).rejects.toThrow('no')
  vi.restoreAllMocks()
  expect(recorders.every((r) => r.state === 'inactive')).toBe(true)
  await recorder.stop()
  await recorder.uploader.idle()
  expect((await store.tracks()).every((t) => t.ended !== null)).toBe(true)
})

test('recording goes on when the track record cannot be written', async () => {
  const { store, sent, alerts, start } = await setup()
  vi.spyOn(store, 'putChunk').mockImplementation(quota)
  vi.spyOn(store, 'putTrack').mockImplementation(quota)
  const { mic } = await start()
  mic.data('a')
  await settle()
  expect(sent).toContain('mic 0')
  expect(alerts.map((a) => a.type)).toEqual(['disk-full'])
})

test('leaving for another browser ends the tracks as interrupted, without an alarm', async () => {
  const { recorder, store, alerts, start } = await setup(new Promise<UploadResult>(() => {}))
  await start()
  await recorder.stop('interrupted')
  expect((await store.tracks()).map((t) => t.ended)).toEqual(['interrupted', 'interrupted'])
  expect(alerts).toEqual([])
})

test('a slow picture is reported once, and so is its return, and everything is still sent', async () => {
  const { start, slow, sent } = await setup()
  const { cam, mic } = await start()
  for (const piece of [header(), fragment(4, 120), fragment(4, 5), fragment(4, 5), fragment(4, 120)]) cam.data(piece)
  mic.data('sound')
  // All of it is real work, which takes longer on a busy computer.
  await expect.poll(() => slow).toEqual([true, false])
  await expect.poll(() => sent.length).toBe(6)
})
