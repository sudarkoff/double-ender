import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { Store } from '../../src/recorder/store.ts'
import { Uploader } from '../../src/recorder/uploader.ts'
import type { SessionState } from '../../src/shared/protocol.ts'
import { Call, forgetSession } from '../../web/lib/call.ts'
import { FakeMediaRecorder, FakeStream, FakeTrack } from '../recorder/fakes.ts'
import { track } from '../recorder/fixtures.ts'
import { fragment, header } from '../recorder/mp4.ts'
import { block, cluster, HEADER as webmHeader, packet } from '../recorder/webm.ts'
import { callNotice } from '../../web/lib/screens.ts'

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

describe('after 5 minutes without progress', () => {
  let now = 0
  const seconds = (count: number) => {
    for (let i = 0; i < count; i++) {
      now += 1000
      vi.advanceTimersByTime(1000)
    }
  }
  const files: string[] = []
  beforeEach(() => {
    now = 0
    files.length = 0
    vi.useFakeTimers({ toFake: ['setInterval'] })
    vi.stubGlobal('fetch', () => new Promise(() => {}))
    vi.stubGlobal('window', { showSaveFilePicker: async () => {
      let text = ''
      return { createWritable: async () => new WritableStream<Uint8Array>({ write: (b) => void (text += new TextDecoder().decode(b)), close: () => void files.push(text) }) }
    } })
  })
  afterEach(() => void vi.useRealTimers())

  /** A take of two chunks each, none of which can be sent. */
  async function stalled() {
    const call = await inCall()
    Object.assign(call.clock, { local: () => now })
    state(take('t1'))
    await expect.poll(() => call.takeId).toBe('t1')
    for (const r of recorders) r.begin()
    for (const r of recorders) r.data('one ')
    await expect.poll(() => call.pending).toBe(2)
    return call
  }
  const kinds = (call: Call) => call.failing.map((t) => `${t.kind} ${t.isSaved}`).sort()

  test('what is left can be saved, while it goes on trying', async () => {
    const call = await stalled()
    seconds(400)
    // During a take nothing is said about it. The host sees how far it got.
    expect(kinds(call)).toEqual([])
    state({ ended: true })
    await expect.poll(() => call.takeId).toBe(null)
    seconds(299)
    expect(kinds(call)).toEqual([])
    seconds(2)
    expect(kinds(call)).toEqual(['cam false', 'mic false'])
    await call.save(call.failing.find((t) => t.kind === 'mic')!)
    expect(files).toEqual(['one '])
    expect(kinds(call)).toEqual(['cam false', 'mic true'])
    // It is still on its way, so it doesn't count as refused.
    expect(call.stuck.size).toBe(0)
  })

  test('that goes for a guest who was removed, too', async () => {
    const call = await stalled()
    socket.dispatchEvent(Object.assign(new Event('close'), { code: 4003 }))
    await expect.poll(() => call.takeId).toBe(null)
    expect(call.joined).toBe(false)
    seconds(302)
    expect(kinds(call)).toEqual(['cam false', 'mic false'])
  })

  test('a file has what the disk had no room for, and one with gaps does not count as saved', async () => {
    const call = await stalled()
    const put = vi.spyOn(Store.prototype, 'putChunk').mockRejectedValue(new DOMException('full', 'QuotaExceededError'))
    for (const r of recorders) r.data('two ')
    await expect.poll(() => call.pending).toBe(4)
    put.mockRestore()
    state({ ended: true })
    await expect.poll(() => call.takeId).toBe(null)
    seconds(302)
    const mic = call.failing.find((t) => t.kind === 'mic')!
    await call.save(mic)
    expect(files).toEqual(['one two '])
    expect(call.hasGap).toBe(false)
    const cam = call.failing.find((t) => t.kind === 'cam')!
    const read = vi.spyOn(Store.prototype, 'bytes').mockResolvedValue(undefined)
    await call.save(cam)
    read.mockRestore()
    expect(call.hasGap).toBe(true)
    expect(kinds(call)).toEqual(['cam false', 'mic true'])
  })

  test('nobody is asked to send this host what they recorded for another', async () => {
    const store = await Store.open()
    const old = track({ trackId: 'old', sessionId: 'other', participantId: 'q', ended: 'stopped', lastSeq: 0 })
    await store.putTrack(old)
    await store.putChunk({ trackId: 'old', seq: 0, startMs: 0, endMs: 1, size: 1, sha256: 'x', sent: false }, new ArrayBuffer(1), old)
    saved.set('member:q', JSON.stringify({ participantId: 'q', secret: 'y' }))
    const call = await connected()
    Object.assign(call.clock, { local: () => now })
    state({ ended: true })
    seconds(302)
    expect(call.pending).toBeGreaterThan(0)
    expect(kinds(call)).toEqual([])
  })
})

test('someone who was removed can come back on the same page with a new link', async () => {
  const call = await inCall()
  state(take('t1'))
  await expect.poll(() => call.takeId).toBe('t1')
  socket.dispatchEvent(Object.assign(new Event('close'), { code: 4003 }))
  await expect.poll(lights).toEqual([['ended', 'ended']])
  saved.set('member:p', JSON.stringify({ ...member, secret: 'new' }))
  call.connect({ ...member, secret: 'new' })
  expect(call).toMatchObject({ closed: undefined, state: undefined, joined: false })
  socket.dispatchEvent(new Event('open'))
  receive({ type: 'pong', sentAt: 0, serverMs: 0 })
  state()
  await call.openDevices({ headphones: true })
  call.join({ headphones: true })
  state(take('t2'))
  await expect.poll(() => call.takeId).toBe('t2')
})

test('a page that was put out leaves the secret of a newer one alone', async () => {
  const call = await inCall()
  const newer = JSON.stringify({ ...member, secret: 'new' })
  saved.set('member:p', newer)
  call.backToSetup()
  expect(saved.get('member:p')).toBe(newer)
})

test('a camera that slows down is told to the person and the host, until it is over or the take is', async () => {
  const call = await inCall()
  const told = () => socket.sent.filter((m) => m.type === 'trouble').map((m) => m.trouble)
  const cam = () => recorders.filter((r) => r.options.videoBitsPerSecond).at(-1)!
  const warning = 'Your camera has slowed down. Reload this page to fix it. The recording so far is safe.'
  state(take('t1'))
  await expect.poll(() => recorders.length).toBe(2)
  for (const r of recorders) r.begin()
  cam().data(header())
  cam().data(fragment(4, 5))
  await expect.poll(told).toEqual(['slow-camera'])
  expect(callNotice(call, 'offline')).toBe(warning)
  // Reloading needs a connection, so that comes first.
  call.online = false
  expect(callNotice(call, 'offline')).toBe('offline')
  call.online = true
  // With the disk full, some of it is only in memory, and a reload would lose that.
  call.trouble = 'disk-full'
  expect(callNotice(call, 'offline')).not.toBe(warning)
  // An older recording that can't be sent changes nothing.
  call.trouble = 'auth'
  expect(callNotice(call, 'offline')).toBe(warning)
  call.trouble = null
  cam().data(fragment(4, 120))
  await expect.poll(told).toEqual(['slow-camera', null])
  expect(callNotice(call, 'offline')).not.toBe(warning)
  cam().data(fragment(4, 5))
  await expect.poll(told).toEqual(['slow-camera', null, 'slow-camera'])
  state()
  await expect.poll(told).toEqual(['slow-camera', null, 'slow-camera', null])
  expect(callNotice(call, 'offline')).not.toBe(warning)
})

describe('looking at what was recorded', () => {
  const piece = Uint8Array.from([...webmHeader, ...cluster(0), ...block(0, packet(1))])
  const mic = () => recorders.filter((r) => !r.options.videoBitsPerSecond).at(-1)!
  const sent = (type: string) => socket.sent.filter((m) => m.type === type)
  const ended = (id: string) => ({ takes: [{ id }] }) as unknown as Partial<SessionState>
  /** What the browser makes of a piece: this much sound, or an answer that comes later. */
  let decode: () => Promise<object>
  beforeEach(() => {
    decode = async () => ({ numberOfChannels: 1, sampleRate: 48_000, getChannelData: () => new Float32Array(4800).fill(1) })
    vi.stubGlobal('OfflineAudioContext', class {
      decodeAudioData = () => decode()
    })
  })

  test('it says so after Stop, and only once the last piece was looked at', async () => {
    const call = await inCall()
    state(take('t1'))
    await expect.poll(() => call.takeId).toBe('t1')
    const late = Promise.withResolvers<object>()
    decode = () => late.promise
    for (const r of recorders) r.begin()
    mic().data(piece)
    state(ended('t1'))
    await expect.poll(() => call.takeId).toBeNull()
    await new Promise((r) => setTimeout(r, 20))
    expect(sent('checked')).toEqual([])
    late.resolve({ numberOfChannels: 1, sampleRate: 48_000, getChannelData: () => new Float32Array(4800 * 3).fill(1) })
    await expect.poll(() => sent('checked')).toEqual([{ type: 'checked', takeId: 't1' }])
    expect(sent('found').at(-1)).toMatchObject({ takeId: 't1', found: [{ kind: 'distorted', isSerious: false }] })
    // Nothing is said twice, unless the line was down.
    state(ended('t1'))
    await new Promise((r) => setTimeout(r, 20))
    expect(sent('checked')).toHaveLength(1)
    socket.sent = []
    socket.dispatchEvent(new Event('open'))
    expect([...sent('found'), ...sent('checked')]).toMatchObject([{ takeId: 't1' }, { takeId: 't1' }])
  })

  test('a page that wasn’t in the take has nothing left to look at', async () => {
    await connected()
    state({ ...take('t2'), ...ended('t1') })
    await new Promise((r) => setTimeout(r, 20))
    expect(sent('checked')).toEqual([])
    state(ended('t2'))
    await expect.poll(() => sent('checked')).toEqual([{ type: 'checked', takeId: 't2' }])
  })
})
