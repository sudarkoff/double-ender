import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { SessionState } from '../../src/shared/protocol.ts'
import { Call } from '../../web/lib/call.ts'
import { FakeMediaRecorder, FakeStream, FakeTrack } from '../recorder/fakes.ts'

class LiveTrack extends FakeTrack {
  readyState = 'live'
  stop() {
    this.readyState = 'ended'
  }
  override unplug() {
    this.readyState = 'ended'
    super.unplug()
  }
}
class FakeSocket extends EventTarget {
  sent: { type: string; [key: string]: unknown }[] = []
  send(text: string) {
    this.sent.push(JSON.parse(text))
  }
  close() {}
}

let socket: FakeSocket
let streams: LiveTrack[][]
let recorders: FakeMediaRecorder[]
let openCamera: () => Promise<void>
const saved = new Map<string, string>()
const member = { sessionId: 's', participantId: 'p', secret: 'x', role: 'guest' as const }

beforeEach(() => {
  streams = []
  recorders = []
  openCamera = async () => {}
  saved.clear()
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('addEventListener', () => {})
  vi.stubGlobal('location', { href: 'https://x.test/guest/t' })
  vi.stubGlobal('document', { visibilityState: 'hidden' })
  vi.stubGlobal('localStorage', { setItem: (k: string, v: string) => saved.set(k, v), getItem: (k: string) => saved.get(k) ?? null })
  vi.stubGlobal('fetch', async () => new Response('{}'))
  vi.stubGlobal('navigator', {
    locks: { request: async (_: string, a: unknown, b?: unknown) => ((b ?? a) as (lock: object) => unknown)({}) },
    mediaDevices: {
      getUserMedia: async () => {
        const tracks = [new LiveTrack('video'), new LiveTrack('audio')]
        await openCamera()
        streams.push(tracks)
        return new FakeStream(tracks)
      },
    },
  })
  vi.stubGlobal('WebSocket', class extends FakeSocket {
    constructor() {
      super()
      socket = this
    }
  })
  vi.stubGlobal('MediaStream', FakeStream)
  vi.stubGlobal('MediaRecorder', class extends FakeMediaRecorder {
    static isTypeSupported = () => true
    constructor(stream: MediaStream, options: MediaRecorderOptions) {
      super(stream, options)
      recorders.push(this)
    }
  })
})
afterEach(() => void vi.unstubAllGlobals())

const receive = (message: object) => socket.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(message) }))
const state = (over: Partial<SessionState> = {}) => receive({ type: 'state', state: { sessionId: 's', you: 'p', ended: false, take: null, takes: [], people: [], ...over } })
const take = (id: string) => ({ take: { id, startedAtMs: 0 } })
const lights = () => streams.map((tracks) => tracks.map((t) => t.readyState))
const ready = () => socket.sent.filter((m) => m.type === 'ready').map((m) => m.ready)

async function connected() {
  const call = await Call.open(() => {})
  call.connect(member)
  socket.dispatchEvent(new Event('open'))
  receive({ type: 'pong', sentAt: 0, serverMs: 0 })
  state()
  return call
}
async function inCall() {
  const call = await connected()
  await call.openDevices({ headphones: true })
  call.join({ headphones: true })
  return call
}

test('the end of the call turns the camera off, and a reopened call does not turn it on', async () => {
  const call = await inCall()
  state({ ended: true })
  await expect.poll(lights).toEqual([['ended', 'ended']])
  state()
  await new Promise((r) => setTimeout(r, 20))
  expect(lights()).toHaveLength(1)
  expect(call).toMatchObject({ joined: false, wasOver: true })
  expect(JSON.parse(saved.get('member:p')!)).toMatchObject({ inCall: false })
  expect(ready()).toEqual([true, false])
})

test('the camera also goes off when the call ends during setup, or while the camera is opening', async () => {
  const call = await connected()
  await call.openDevices({ headphones: true })
  state({ ended: true })
  await expect.poll(lights).toEqual([['ended', 'ended']])
  state()
  let open = () => {}
  openCamera = () => new Promise((resolve) => (open = resolve))
  const opening = call.openDevices({ headphones: true })
  state({ ended: true })
  open()
  await expect(opening).rejects.toThrow('AbortError')
  expect(lights()[1]).toEqual(['ended', 'ended'])
  expect(call.media).toBeNull()
})

test('a camera that dies between takes is opened again before the next one', async () => {
  const call = await inCall()
  streams[0]![0]!.unplug()
  state(take('t1'))
  await expect.poll(() => call.takeId).toBe('t1')
  expect(lights()).toEqual([['ended', 'ended'], ['live', 'live']])
  expect(recorders).toHaveLength(2)
  expect(recorders[0]!.stream.getTracks()[0]).toBe(streams[1]![0])
})

test('a camera that dies during a take is opened again after it, and without one they go back to setup', async () => {
  const call = await inCall()
  state(take('t1'))
  await expect.poll(() => call.takeId).toBe('t1')
  streams[0]![0]!.unplug()
  await new Promise((r) => setTimeout(r, 20))
  expect(lights()).toHaveLength(1)
  openCamera = async () => {
    throw new DOMException('gone', 'NotFoundError')
  }
  state()
  await expect.poll(() => call.joined).toBe(false)
  expect(ready()).toEqual([true, false])
  // It must not go straight back in with the next message.
  state(take('t2'))
  await new Promise((r) => setTimeout(r, 20))
  expect(call).toMatchObject({ joined: false, takeId: null })
})

test('the part that was sent never goes below zero while more is recorded', async () => {
  vi.stubGlobal('fetch', () => new Promise(() => {}))
  const call = await inCall()
  state(take('t1'))
  await expect.poll(() => call.takeId).toBe('t1')
  for (const r of recorders) r.begin()
  await new Promise((r) => setTimeout(r, 1100))
  for (let i = 0; i < 4; i++) recorders[0]!.data('x')
  expect(call.pending).toBeGreaterThan(3)
  expect(call.percentSent).toBe(0)
})
