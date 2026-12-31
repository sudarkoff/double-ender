import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Store } from '../../src/recorder/store.ts'
import { Uploader } from '../../src/recorder/uploader.ts'
import type { SessionState } from '../../src/shared/protocol.ts'
import { Call, forgetSession } from '../../web/lib/call.ts'
import { FakeMediaRecorder, FakeStream, FakeTrack } from '../recorder/fakes.ts'
import { track } from '../recorder/fixtures.ts'

const sdk = vi.hoisted(() => ({ init: async (_: object): Promise<object> => ({}) }))
vi.mock('@cloudflare/realtimekit', () => ({ default: { init: (options: object) => sdk.init(options) } }))

class LiveTrack extends FakeTrack {
  readyState = 'live'
  stop() {
    this.readyState = 'ended'
  }
  clone() {
    return new LiveTrack(this.kind as 'video')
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
  sdk.init = () => Promise.reject(new Error('No live call'))
  saved.clear()
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('addEventListener', () => {})
  vi.stubGlobal('location', { href: 'https://x.test/guest/t' })
  vi.stubGlobal('document', { visibilityState: 'hidden' })
  const storage = { setItem: (k: string, v: string) => saved.set(k, v), getItem: (k: string) => saved.get(k) ?? null, removeItem: (k: string) => saved.delete(k) }
  // Like the real one, it lists what is saved as its own keys.
  vi.stubGlobal('localStorage', new Proxy(storage, {
    ownKeys: () => [...saved.keys()],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
  }))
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

/** A live call that only notes what happens to it. */
function fakeMeeting() {
  const handlers = new Map<string, (payload: object) => void>()
  const target = { on: (event: string, handler: (payload: object) => void) => void handlers.set(event, handler) }
  const meeting = {
    left: 0,
    self: {
      ...target, videoEnabled: false, audioEnabled: false, sent: [] as unknown[],
      async enableVideo(track: unknown) { this.videoEnabled = true; this.sent.push(track) },
      async enableAudio(track: unknown) { this.audioEnabled = true; this.sent.push(track) },
      async disableVideo() { this.videoEnabled = false },
      async disableAudio() { this.audioEnabled = false },
    },
    meta: target,
    participants: { joined: { ...target, toArray: () => [] } },
    join: async () => {},
    leave: async () => void meeting.left++,
    emit: (event: string, payload: object) => handlers.get(event)!(payload),
  }
  return meeting
}

test('the live call starts on Join, not before, and is left when the call ends', async () => {
  const meeting = fakeMeeting()
  const tokens: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    tokens.push(`${init.method} ${url} ${new Headers(init.headers).get('Authorization')}`)
    return Response.json({ token: 'token' })
  })
  let options = {}
  sdk.init = async (o) => {
    options = o
    return meeting
  }
  const call = await connected()
  await call.openDevices({ headphones: true })
  await new Promise((r) => setTimeout(r, 20))
  expect(tokens).toEqual([])
  call.join({ headphones: true })
  await expect.poll(() => call.live.state).toBe('on')
  expect(tokens).toEqual(['POST /api/s/s/call Bearer x'])
  expect(options).toMatchObject({ authToken: 'token' })
  expect(meeting.self.sent).toHaveLength(2)
  expect(meeting.self.sent).not.toContain(streams[0]![0])
  state({ ended: true })
  await expect.poll(() => meeting.left).toBe(1)
  expect(call.live.state).toBe('off')
})

test('it is also left when this person joins in another window', async () => {
  const meeting = fakeMeeting()
  vi.stubGlobal('fetch', async () => Response.json({ token: 'token' }))
  sdk.init = async () => meeting
  const call = await inCall()
  await expect.poll(() => call.live.state).toBe('on')
  socket.dispatchEvent(Object.assign(new Event('close'), { code: 4001 }))
  await expect.poll(() => meeting.left).toBe(1)
})

test('without the live call everything is recorded all the same, and the page can say so', async () => {
  vi.stubGlobal('fetch', async (url: string) => new Response('No', { status: url.endsWith('/call') ? 502 : 200 }))
  const call = await inCall()
  expect(call.isCallDown).toBe(false)
  state(take('t1'))
  await expect.poll(() => call.takeId).toBe('t1')
  expect(recorders).toHaveLength(2)
  const now = Date.now()
  vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 5100)
  expect(call.isCallDown).toBe(true)
  vi.restoreAllMocks()
  expect(Date.now()).toBeGreaterThanOrEqual(now)
  state({ ended: true })
  expect(call.isCallDown).toBe(false)
})

test('a struggling call holds the video uploads, and leaving it lets them go', async () => {
  const meeting = fakeMeeting()
  const holds: boolean[] = []
  vi.spyOn(Uploader.prototype, 'holdCam').mockImplementation((hold) => void holds.push(hold))
  vi.stubGlobal('fetch', async () => Response.json({ token: 'token' }))
  sdk.init = async () => meeting
  const call = await inCall()
  await expect.poll(() => call.live.state).toBe('on')
  const from = performance.now()
  const clock = vi.spyOn(performance, 'now')
  for (const ms of [0, 5000]) {
    clock.mockReturnValue(from + ms)
    meeting.emit('mediaScoreUpdate', { kind: 'video', isScreenshare: false, score: 2, scoreStats: { packetsLostPercentage: 0 } })
  }
  expect(holds).toEqual([true])
  state({ ended: true })
  expect(holds).toEqual([true, false])
  vi.restoreAllMocks()
})

const onDisk = async () => (await (await Store.open()).tracks()).map((t) => t.sessionId)

test('a session that is deleted leaves nothing on this computer', async () => {
  vi.stubGlobal('fetch', () => new Promise(() => {}))
  const call = await inCall()
  state(take('t1'))
  await expect.poll(() => call.takeId).toBe('t1')
  for (const r of recorders) r.begin()
  recorders[0]!.data('x')
  await expect.poll(onDisk).toEqual(['s', 's'])
  socket.dispatchEvent(Object.assign(new Event('close'), { code: 4010 }))
  await expect.poll(onDisk).toEqual([])
  expect(saved.has('member:p')).toBe(false)
  expect(call.pending).toBe(0)
})

test('a piece that could not be read for a while need not be saved by hand once it is in', async () => {
  const call = await inCall()
  const read = vi.spyOn(Store.prototype, 'bytes').mockRejectedValueOnce(new DOMException('full', 'UnknownError'))
  state(take('t1'))
  await expect.poll(() => call.takeId).toBe('t1')
  for (const r of recorders) r.begin()
  for (const r of recorders) r.data('x')
  await expect.poll(() => call.stuck.size).toBe(1)
  state({ ended: true })
  await expect.poll(() => call.pending, { timeout: 5000 }).toBe(0)
  await expect.poll(() => call.stuck.size).toBe(0)
  read.mockRestore()
})

test('a deleted session is forgotten for everyone who shares this browser, even if none of them is known any more', async () => {
  const store = await Store.open()
  const left = (trackId: string, sessionId: string) => store.putTrack(track({ trackId, sessionId }))
  await left('a', 's')
  await left('b', 'other')
  const member = (participantId: string, sessionId = 's') => saved.set(`member:${participantId}`, JSON.stringify({ participantId, sessionId }))
  member('kim')
  member('sam')
  member('ann', 'other')
  await forgetSession('s')
  expect([...saved.keys()]).toEqual(['member:ann'])
  expect(await onDisk()).toEqual(['other'])
  await left('c', 's')
  await forgetSession('s')
  expect(await onDisk()).toEqual(['other'])
})

test('after 5 minutes without progress, what is left can be saved while it goes on trying', async () => {
  vi.stubGlobal('fetch', () => new Promise(() => {}))
  vi.useFakeTimers({ toFake: ['setInterval'] })
  const call = await inCall()
  let now = 0
  Object.assign(call.clock, { local: () => now })
  const seconds = (count: number) => {
    for (let i = 0; i < count; i++) {
      now += 1000
      vi.advanceTimersByTime(1000)
    }
  }
  try {
    state(take('t1'))
    await expect.poll(() => call.takeId).toBe('t1')
    for (const r of recorders) r.begin()
    for (const r of recorders) r.data('x')
    await expect.poll(() => call.pending).toBe(2)
    seconds(400)
    // During a take nothing is said about it. The host sees how far it got.
    expect(call.failing).toEqual([])
    state({ ended: true })
    await expect.poll(() => call.takeId).toBe(null)
    seconds(299)
    expect(call.failing).toEqual([])
    seconds(2)
    expect(call.failing.map((t) => [t.kind, t.isSaved]).sort()).toEqual([['cam', false], ['mic', false]])
    const bytes: number[] = []
    vi.stubGlobal('window', { showSaveFilePicker: async () => ({ createWritable: async () => new WritableStream<Uint8Array>({ write: (b) => void bytes.push(...b) }) }) })
    await call.save(call.failing.find((t) => t.kind === 'mic')!)
    expect(bytes.length).toBeGreaterThan(0)
    expect(call.failing.find((t) => t.kind === 'mic')!.isSaved).toBe(true)
    // It is still on its way, so it doesn't count as refused.
    expect(call.stuck.size).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
