import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { LiveCall } from '../../web/lib/live.ts'

class Emitter {
  handlers = new Map<string, ((...args: any[]) => void)[]>()
  on(event: string, handler: (...args: any[]) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler])
  }
  emit(event: string, ...args: unknown[]) {
    for (const handler of this.handlers.get(event) ?? []) handler(...args)
  }
}
class Track extends EventTarget {
  stopped = false
  copies: Track[] = []
  readonly kind: string
  constructor(kind: string) {
    super()
    this.kind = kind
  }
  clone() {
    const copy = new Track(this.kind)
    this.copies.push(copy)
    return copy
  }
  stop() {
    this.stopped = true
  }
}
class Devices {
  readonly video = new Track('video')
  readonly audio = new Track('audio')
  getVideoTracks = () => [this.video]
  getAudioTracks = () => [this.audio]
}
/** Like the real one, it ignores a new track while an old one is on. */
class Meeting {
  peers: object[] = []
  joinRoom = async () => {}
  left = 0
  sent: { video?: Track; audio?: Track } = {}
  self = Object.assign(new Emitter(), {
    videoEnabled: false,
    audioEnabled: false,
    enableVideo: async (track: Track) => this.#on('video', track),
    enableAudio: async (track: Track) => this.#on('audio', track),
    disableVideo: async () => void (this.self.videoEnabled = false),
    disableAudio: async () => void (this.self.audioEnabled = false),
  })
  participants = { joined: Object.assign(new Emitter(), { toArray: () => this.peers }) }
  meta = new Emitter()
  join = () => this.joinRoom()
  leave = async () => void this.left++
  #on(kind: 'video' | 'audio', track: Track) {
    const enabled = `${kind}Enabled` as const
    if (this.self[enabled]) return
    this.self[enabled] = true
    this.sent[kind] = track
  }
}

let inits: Record<string, any>[]
let meetings: Meeting[]
let makeMeeting: () => Promise<Meeting>
let token: () => Promise<string | null>
let scores: object[]
let load: () => Promise<void>
let live: LiveCall
/** For each change, the microphone that was sent at first, and what is sent now. */
let replaced: [Track, Track][]
/** How the video is sent, and each change to it. */
let sizes: number[]
let size: number
let limit: string
let setParameters: (p: RTCRtpSendParameters) => Promise<void>
beforeEach(() => {
  vi.useFakeTimers()
  inits = []
  meetings = []
  scores = []
  replaced = []
  sizes = []
  size = 3
  limit = 'none'
  setParameters = async ({ encodings }) => void sizes.push((size = encodings[0]!.scaleResolutionDownBy!))
  token = async () => 'token'
  load = async () => {}
  makeMeeting = async () => new Meeting()
  live = new LiveCall({
    token: () => token(),
    load: () => load().then(() => ({
      init: async (options: object) => {
        inits.push(options)
        const meeting = await makeMeeting()
        meetings.push(meeting)
        return meeting as never
      },
    })),
    senderOf: (track) => ({ replaceTrack: async (to: unknown) => void replaced.push([track, to] as unknown as [Track, Track]),
      getParameters: () => ({ encodings: [{ scaleResolutionDownBy: size }] }),
      setParameters: (p: RTCRtpSendParameters) => setParameters(p),
      getStats: async () => new Map([['a', { type: 'outbound-rtp', qualityLimitationReason: limit }]]),
    }) as unknown as RTCRtpSender,
    onChange: () => {},
    onScore: (score) => scores.push(score),
  })
})
afterEach(() => void vi.useRealTimers())
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const use = (devices: Devices | null) => live.use(devices as unknown as MediaStream | null)

test('joins with camera and microphone off, and then sends clones', async () => {
  const devices = new Devices()
  use(devices)
  expect(live.state).toBe('connecting')
  await settle()
  expect(live.state).toBe('on')
  expect(inits).toEqual([expect.objectContaining({
    authToken: 'token',
    defaults: { audio: false, video: false, autoSwitchAudioDevice: false },
    overrides: { simulcastConfig: { encodings: [{ scaleResolutionDownBy: 3, maxBitrate: 800_000 }] } },
  })])
  expect(meetings[0]!.sent).toEqual({ video: devices.video.copies[0], audio: devices.audio.copies[0] })
  expect(meetings[0]!.sent.video).not.toBe(devices.video)
})

test('tries again, waiting longer each time, whatever fails', async () => {
  let tries = 0
  token = async () => {
    tries++
    throw new Error('Down')
  }
  use(new Devices())
  await settle()
  for (const [seconds, expected] of [[2, 2], [4, 3], [8, 4], [16, 5], [30, 6], [30, 7]] as const) {
    await settle(seconds * 1000 - 1)
    expect(tries).toBe(expected - 1)
    await settle(1)
    expect(tries).toBe(expected)
  }
  expect(live.state).toBe('connecting')
  token = async () => 'token'
  makeMeeting = async () => Object.assign(new Meeting(), { joinRoom: () => Promise.reject(new Error('No')) })
  await settle(30_000)
  expect(meetings).toHaveLength(1)
  makeMeeting = async () => new Meeting()
  await settle(30_000)
  expect(live.state).toBe('on')
})

test('gives up on joining after 30 seconds, and leaves if it works after all', async () => {
  const slow = Promise.withResolvers<Meeting>()
  makeMeeting = () => slow.promise
  use(new Devices())
  await settle(30_000)
  makeMeeting = async () => new Meeting()
  await settle(2000)
  expect(live.state).toBe('on')
  const late = new Meeting()
  slow.resolve(late)
  await settle()
  expect(late.left).toBe(1)
  expect(live.state).toBe('on')
})

test.each(['disconnected', 'failed', 'ended'])('joins again when the room is lost: %s', async (state) => {
  const devices = new Devices()
  use(devices)
  await settle()
  meetings[0]!.self.emit('roomLeft', { state })
  expect(live.state).toBe('connecting')
  expect(devices.video.copies[0]!.stopped).toBe(true)
  await settle(2000)
  expect(meetings).toHaveLength(2)
  expect(live.state).toBe('on')
})

test('leaves no clones behind when the room is lost while devices change', async () => {
  const [first, second] = [new Devices(), new Devices()]
  use(first)
  await settle()
  const meeting = meetings[0]!
  meeting.self.disableVideo = async () => void meeting.self.emit('roomLeft', { state: 'disconnected' })
  makeMeeting = () => new Promise(() => {})
  use(second)
  await settle()
  expect([...first.video.copies, ...second.video.copies].every((c) => c.stopped)).toBe(true)
})

test('stays out after being put out', async () => {
  use(new Devices())
  await settle()
  meetings[0]!.self.emit('roomLeft', { state: 'kicked' })
  await settle(120_000)
  expect(meetings).toHaveLength(1)
  expect(live.state).toBe('off')
})

test('shows that the line is being restored', async () => {
  use(new Devices())
  await settle()
  meetings[0]!.meta.emit('socketConnectionUpdate', { state: 'reconnecting' })
  expect(live.state).toBe('connecting')
  meetings[0]!.meta.emit('socketConnectionUpdate', { state: 'connected' })
  expect(live.state).toBe('on')
  meetings[0]!.meta.emit('socketConnectionUpdate', { state: 'failed' })
  await settle(2000)
  expect(meetings[0]!.left).toBe(1)
  expect(meetings).toHaveLength(2)
})

test('changes to other devices without joining again', async () => {
  const [first, second] = [new Devices(), new Devices()]
  use(first)
  await settle()
  use(first)
  use(second)
  await settle()
  expect(meetings).toHaveLength(1)
  expect(meetings[0]!.sent.video).toBe(second.video.copies[0])
  expect(meetings[0]!.sent.audio).toBe(second.audio.copies[0])
  expect([first.video, first.audio].map((t) => t.copies.map((c) => c.stopped))).toEqual([[true], [true]])
})

test('leaves without devices, also while it was still joining', async () => {
  const devices = new Devices()
  use(devices)
  use(null)
  await settle()
  expect(live.state).toBe('off')
  expect(meetings.every((m) => m.left === 1)).toBe(true)
  use(devices)
  await settle()
  expect(live.state).toBe('on')
  use(null)
  await settle()
  expect(meetings.at(-1)!.left).toBe(1)
  expect(devices.video.copies.every((c) => c.stopped)).toBe(true)
  expect(devices.video.stopped).toBe(false)
  await settle(60_000)
  expect(live.state).toBe('off')
})

test('shows each other person once, as the newest of their pages, and nobody we don’t know', async () => {
  use(new Devices())
  await settle()
  const peer = (customParticipantId: string | undefined, videoTrack: string, on = true) => ({
    customParticipantId, videoTrack, audioTrack: `${videoTrack} sound`, videoEnabled: on, audioEnabled: on,
  })
  meetings[0]!.peers = [peer('p1', 'old'), peer(undefined, 'recorder'), peer('p1', 'new'), peer('p2', 'x', false)]
  meetings[0]!.participants.joined.emit('participantJoined')
  expect([...live.others]).toEqual([
    ['p1', { id: 'p1', video: 'new', audio: 'new sound' }],
    ['p2', { id: 'p2', video: null, audio: null }],
  ])
  use(null)
  await settle()
  expect(live.others.size).toBe(0)
})

test('asks for the token last, because the server times when people come in', async () => {
  const loading = Promise.withResolvers<void>()
  load = () => loading.promise
  let asked = false
  token = async () => ((asked = true), 'token')
  use(new Devices())
  await settle(1000)
  expect(asked).toBe(false)
  loading.resolve()
  await settle()
  expect(live.state).toBe('on')
})

test('stays off, without trying again, when there is no call to join', async () => {
  let asked = 0
  token = async () => (asked++, null)
  use(new Devices())
  await settle(120_000)
  expect(live.state).toBe('off')
  expect(asked).toBe(1)
})

test('lets go of the camera at once, although the call is slow to answer', async () => {
  const devices = new Devices()
  makeMeeting = async () => {
    const meeting = new Meeting()
    meeting.self.enableVideo = () => new Promise(() => {})
    return meeting
  }
  use(devices)
  await settle()
  use(null)
  expect([...devices.video.copies, ...devices.audio.copies].map((c) => c.stopped)).toEqual([true, true])
  expect(meetings[0]!.left).toBe(1)
  expect(live.state).toBe('off')
})

test('does not let the SDK open another microphone when this one is unplugged', async () => {
  const devices = new Devices()
  let sdkHeard = false
  makeMeeting = async () => {
    const meeting = new Meeting()
    const { enableAudio } = meeting.self
    meeting.self.enableAudio = async (track) => {
      track.addEventListener('ended', () => (sdkHeard = true))
      await enableAudio(track)
    }
    return meeting
  }
  use(devices)
  await settle()
  devices.audio.copies[0]!.dispatchEvent(new Event('ended'))
  expect(sdkHeard).toBe(false)
})

test('passes on how well our own picture and sound get through', async () => {
  use(new Devices())
  await settle()
  meetings[0]!.self.emit('mediaScoreUpdate', { kind: 'video', isScreenshare: false, score: 4, scoreStats: { packetsLostPercentage: 7 } })
  expect(scores).toEqual([{ kind: 'video', score: 4, lossPercent: 7 }])
})

test('another sound takes the place of the microphone for a while, inside the same stream', async () => {
  const devices = new Devices()
  use(devices)
  await settle()
  const before = { ...meetings[0]!.sent }
  const clip = new Track('audio')
  await live.useSound(clip as unknown as MediaStreamTrack)
  expect(replaced).toEqual([[before.audio, clip]])
  await live.useSound(null)
  expect(replaced).toEqual([[before.audio, clip], [before.audio, before.audio]])
  expect(meetings[0]!.sent).toEqual(before)
  expect([before.audio!.stopped, devices.audio.stopped]).toEqual([false, false])
  expect(meetings).toHaveLength(1)
})

test('a sound that should end while the call is away doesn’t come back with it', async () => {
  const devices = new Devices()
  use(devices)
  await settle()
  await live.useSound(new Track('audio') as unknown as MediaStreamTrack)
  meetings[0]!.meta.emit('socketConnectionUpdate', { state: 'failed' })
  await live.useSound(null)
  await settle(10_000)
  expect(meetings).toHaveLength(2)
  expect(meetings[1]!.sent.audio).toBe(devices.audio.copies.at(-1))
  expect(replaced).toHaveLength(1)
})

test('the picture shrinks and grows in the running call, and stays small in the next one', async () => {
  live.shrink(true)
  use(new Devices())
  await settle()
  expect(sizes).toEqual([6])
  for (const isSmall of [false, false, true, true]) {
    live.shrink(isSmall)
    await settle()
  }
  expect(sizes).toEqual([6, 3, 6])
  size = 3
  use(new Devices())
  await settle()
  expect(sizes).toEqual([6, 3, 6, 6])
  // The SDK made a new connection and said nothing.
  size = 3
  live.shrink(true)
  await settle()
  expect(sizes).toEqual([6, 3, 6, 6, 6])
  expect(meetings).toHaveLength(1)
})

test('a picture that can’t shrink doesn’t end the call', async () => {
  use(new Devices())
  await settle()
  setParameters = async () => {
    throw new Error('no')
  }
  live.shrink(true)
  await settle()
  expect(live.state).toBe('on')
  // The next time it may work.
  setParameters = async ({ encodings }) => void sizes.push(encodings[0]!.scaleResolutionDownBy!)
  live.shrink(true)
  await settle()
  expect(sizes).toEqual([6])
  expect(meetings).toHaveLength(1)
})

test('it knows whether the processor holds the picture back', async () => {
  expect(await live.isHeldBack()).toBe(false)
  use(new Devices())
  await settle()
  limit = 'bandwidth'
  expect(await live.isHeldBack()).toBe(false)
  limit = 'cpu'
  expect(await live.isHeldBack()).toBe(true)
})
