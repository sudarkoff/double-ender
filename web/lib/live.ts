import type RealtimeKitClient from '@cloudflare/realtimekit'
import type { Score } from './health.ts'
import { senderOf, watchConnections } from './senders.ts'

type Sdk = Pick<typeof RealtimeKitClient, 'init'>
type Meeting = Awaited<ReturnType<Sdk['init']>>

/** Someone else in the call. */
export interface Other {
  /** Their ID in our session. */
  id: string
  video: MediaStreamTrack | null
  audio: MediaStreamTrack | null
}

export interface LiveCallOptions {
  /** Asks our server for a token. Null when it has no call to join. */
  token(): Promise<string | null>
  load?: () => Promise<Sdk>
  senderOf?: typeof senderOf
  onChange(): void
  /** How well what this computer sends gets through. */
  onScore(score: Score): void
}

const JOIN_TIMEOUT_MS = 30_000
const MAX_WAIT_S = 30

/** What is sent of a camera's picture. */
const LARGE = { scaleResolutionDownBy: 3, maxBitrate: 800_000, maxFramerate: 30 }
const SMALL = { scaleResolutionDownBy: 6, maxBitrate: 250_000, maxFramerate: 15 }

/** Loaded only when it is needed, so that a failure can't stop the page. */
let isWatching = false
const loadSdk = async (): Promise<Sdk> => {
  if (!isWatching) watchConnections()
  isWatching = true
  return (await import('@cloudflare/realtimekit')).default
}

/**
 * The live call. It works from clones of the camera and microphone, and keeps trying by itself.
 * The recording neither waits for it nor hears of its troubles.
 */
export class LiveCall {
  state: 'off' | 'connecting' | 'on' = 'off'
  readonly others = new Map<string, Other>()
  readonly #o: LiveCallOptions
  #media: MediaStream | null = null
  #meeting: Meeting | undefined
  /** The devices whose clones are in the call. */
  #sent: MediaStream | undefined
  #clones: MediaStreamTrack[] = []
  /** What the others hear in place of the microphone, and what they hear now. */
  #sound: MediaStreamTrack | null = null
  #sentSound: MediaStreamTrack | null = null
  /** What sends the microphone. Known once another sound took its place. */
  #sender: RTCRtpSender | undefined
  #isSmall = false
  #isResizing = false
  #busy = false
  #failures = 0
  #timer: ReturnType<typeof setTimeout> | undefined
  /** Put out by the host, or there is no call. It must not come back by itself. */
  #isOut = false

  constructor(options: LiveCallOptions) {
    this.#o = options
  }

  /** Joins with these devices, changes to them, or leaves. */
  use(media: MediaStream | null): void {
    if (media === this.#media) return
    this.#media = media
    if (!media) {
      this.#isOut = false
      this.#failures = 0
      clearTimeout(this.#timer)
      this.#timer = undefined
      // At once, because the SDK can take long to answer and the camera's light would stay on.
      this.#drop()
      this.#set('off')
    }
    void this.#work()
  }

  /** Sends this sound in place of the microphone, or the microphone again. The recording never hears of it. */
  async useSound(sound: MediaStreamTrack | null): Promise<void> {
    this.#sound = sound
    await this.#work()
  }

  /**
   * Sends a smaller picture, which is less work for this computer. The recording stays as it is.
   * Call it again and again, because the SDK starts with the large one whenever it connects anew by itself.
   */
  shrink(isSmall: boolean): void {
    this.#isSmall = isSmall
    void this.#resize()
  }

  /** The call would send a better picture if the processor had time for it. */
  async isHeldBack(): Promise<boolean> {
    const stats = await this.#videoSender?.getStats()
    return [...(stats?.values() ?? [])].some((s) => s.type === 'outbound-rtp' && s.qualityLimitationReason === 'cpu')
  }

  get #videoSender(): RTCRtpSender | undefined {
    const video = this.#clones.find((t) => t.kind === 'video')
    return video && (this.#o.senderOf ?? senderOf)(video)
  }

  /** If it fails, the call goes on with the picture it has. */
  async #resize(): Promise<void> {
    if (this.#isResizing) return
    this.#isResizing = true
    try {
      const size = this.#isSmall ? SMALL : LARGE
      const sender = this.#videoSender
      const parameters = sender?.getParameters()
      if (sender && parameters?.encodings.some((e) => e.scaleResolutionDownBy !== size.scaleResolutionDownBy)) {
        for (const encoding of parameters.encodings) Object.assign(encoding, size)
        await sender.setParameters(parameters)
      }
    } catch (error) {
      console.warn(error)
    }
    this.#isResizing = false
  }

  /** Brings the call in line with what is wanted, one step after another. */
  async #work(): Promise<void> {
    if (this.#busy || this.#timer) return
    this.#busy = true
    try {
      for (;;) {
        const media = this.#isOut ? null : this.#media
        if (!media) {
          this.#drop()
          this.#set('off')
          break
        }
        if (!this.#meeting) {
          this.#set('connecting')
          await this.#join()
        } else if (this.#sent !== media) await this.#send(this.#meeting, media)
        else if (this.#sentSound !== this.#sound) await this.#changeSound()
        else break
      }
    } catch (error) {
      console.error(error)
      this.#drop()
      this.#retry()
    }
    this.#busy = false
    // The devices may have gone while it failed.
    if (!this.#media && this.state !== 'off') void this.#work()
  }

  #retry(): void {
    if (this.#timer || !this.#media) return
    const seconds = Math.min(2 ** ++this.#failures, MAX_WAIT_S)
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      void this.#work()
    }, seconds * 1000)
  }

  async #join(): Promise<void> {
    let isLate = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        isLate = true
        reject(new Error('Joining the call took too long'))
      }, JOIN_TIMEOUT_MS)
    })
    const connect = async () => {
      // The token comes last, because the server times them so that no two people come in at the same moment.
      const sdk = await (this.#o.load ?? loadSdk)()
      if (isLate) return
      const authToken = await this.#o.token()
      if (isLate) return
      if (authToken === null) {
        this.#isOut = true
        return
      }
      const meeting = await sdk.init({
        authToken,
        defaults: { audio: false, video: false, autoSwitchAudioDevice: false },
        // Shrinks what is sent. Changing the camera itself would change the recording.
        overrides: { simulcastConfig: { encodings: [{ scaleResolutionDownBy: LARGE.scaleResolutionDownBy, maxBitrate: LARGE.maxBitrate }] } },
      })
      try {
        if (!isLate) await meeting.join()
      } catch (error) {
        leave(meeting)
        throw error
      }
      if (isLate) return leave(meeting)
      this.#meeting = meeting
      this.#listen(meeting)
    }
    try {
      await Promise.race([connect(), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  #listen(meeting: Meeting): void {
    const isCurrent = () => meeting === this.#meeting
    const lost = () => {
      if (!isCurrent()) return
      this.#drop()
      this.#set('connecting')
      this.#retry()
    }
    meeting.self.on('roomLeft', ({ state }) => {
      if (!isCurrent()) return
      if (state !== 'kicked') return lost()
      this.#isOut = true
      void this.#work()
    })
    meeting.meta.on('socketConnectionUpdate', ({ state }) => {
      if (!isCurrent()) return
      if (state === 'failed') lost()
      else this.#set(state === 'connected' ? 'on' : 'connecting')
    })
    meeting.self.on('mediaScoreUpdate', ({ kind, isScreenshare, score, scoreStats }) => {
      if (isCurrent() && !isScreenshare) this.#o.onScore({ kind, score, lossPercent: scoreStats.packetsLostPercentage })
    })
    const refresh = () => {
      if (!isCurrent()) return
      this.others.clear()
      for (const peer of meeting.participants.joined.toArray()) {
        const id = peer.customParticipantId
        // Someone who reloaded can be there twice for a while. The later one is the page they use.
        if (id) this.others.set(id, { id, video: (peer.videoEnabled && peer.videoTrack) || null, audio: (peer.audioEnabled && peer.audioTrack) || null })
      }
      this.#o.onChange()
    }
    for (const event of ['participantJoined', 'participantLeft', 'videoUpdate', 'audioUpdate'] as const) meeting.participants.joined.on(event, refresh)
    refresh()
  }

  async #send(meeting: Meeting, media: MediaStream): Promise<void> {
    const { self } = meeting
    // While a track is on, the SDK ignores a new one.
    if (self.videoEnabled) await self.disableVideo()
    if (self.audioEnabled) await self.disableAudio()
    if (meeting !== this.#meeting) return
    this.#stopClones()
    const [audio, video] = [media.getAudioTracks()[0]?.clone(), media.getVideoTracks()[0]?.clone()]
    this.#clones = [audio, video].filter((t) => t !== undefined)
    this.#sent = media
    this.#sentSound = null
    this.#sender = undefined
    // The SDK would open any other microphone when this one ends, and the others would hear what isn't recorded.
    audio?.addEventListener('ended', (event) => event.stopImmediatePropagation())
    if (audio) await self.enableAudio(audio)
    if (meeting !== this.#meeting) return
    if (video) await self.enableVideo(video)
    // The SDK keeps its errors to itself.
    if (meeting === this.#meeting && ((audio && !self.audioEnabled) || (video && !self.videoEnabled))) throw new Error('The call didn’t take the camera or microphone')
    if (meeting !== this.#meeting) return
    if (this.#isSmall) void this.#resize()
    this.#failures = 0
    this.#set('on')
  }

  /**
   * Changes the sound inside the running stream. With a new stream, which is all that the SDK offers, the others
   * sometimes heard nothing any more.
   */
  async #changeSound(): Promise<void> {
    const sound = this.#sound
    const microphone = this.#clones.find((t) => t.kind === 'audio')
    if (microphone) {
      this.#sender ??= (this.#o.senderOf ?? senderOf)(microphone)
      if (!this.#sender) throw new Error('Nothing sends the microphone to the call')
      await this.#sender.replaceTrack(sound ?? microphone)
    }
    this.#sentSound = sound
  }

  #drop(): void {
    const meeting = this.#meeting
    this.#meeting = undefined
    this.#sent = undefined
    this.#stopClones()
    if (this.others.size > 0) {
      this.others.clear()
      this.#o.onChange()
    }
    if (meeting) leave(meeting)
  }

  #stopClones(): void {
    for (const track of this.#clones.splice(0)) track.stop()
  }

  #set(state: LiveCall['state']): void {
    if (state === this.state) return
    this.state = state
    this.#o.onChange()
  }
}

function leave(meeting: Meeting): void {
  Promise.resolve(meeting.leave()).catch(console.error)
}
