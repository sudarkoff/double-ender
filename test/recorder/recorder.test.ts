import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Recorder } from '../../src/recorder/recorder.ts'
import { Store } from '../../src/recorder/store.ts'
import type { Alert, Transport, UploadResult } from '../../src/recorder/types.ts'
import { FakeMediaRecorder, FakeStream, settle } from './fakes.ts'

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
    locks: {
      request: (name: string, held: () => Promise<void>) => {
        locks.push(name)
        return held()
      },
    } as unknown as LockManager,
    onSeq: () => {},
    onAlert: (a) => alerts.push(a),
    onTakeDone: () => {},
  })
  const start = async () => {
    await recorder.start(ids, new FakeStream() as unknown as MediaStream)
    const cam = recorders.find((r) => r.options.videoBitsPerSecond)!
    const mic = recorders.find((r) => !r.options.videoBitsPerSecond)!
    cam.begin()
    mic.begin()
    return { cam, mic }
  }
  return { store, recorder, alerts, locks, sent, start }
}

const quota = () => Promise.reject(new DOMException('full', 'QuotaExceededError'))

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

test('a full disk frees sent chunks and tries again, without an alert', async () => {
  const { store, alerts, start } = await setup()
  const { mic } = await start()
  mic.data('a')
  await settle()
  const free = vi.spyOn(store, 'freeOldestSent')
  vi.spyOn(store, 'putChunk').mockImplementationOnce(quota)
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

test('recording goes on when the track record cannot be written', async () => {
  const { store, sent, alerts, start } = await setup()
  vi.spyOn(store, 'putTrack').mockImplementation(quota)
  const { mic } = await start()
  mic.data('a')
  await settle()
  expect(sent).toContain('mic 0')
  expect(alerts.map((a) => a.type)).toContain('write-failed')
})
