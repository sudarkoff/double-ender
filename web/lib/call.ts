import { type Alert, Recorder, recover, saveCopy, ServerClock, Store, type TrackRecord } from '../../src/recorder/index.ts'
import type { Command, SessionState, Trouble } from '../../src/shared/protocol.ts'
import { Follower } from './follower.ts'
import { constraints, type Devices } from './media.ts'
import { type Membership, saveMembership, secretOf } from './membership.ts'
import { TimeLeft } from './progress.ts'
import { type ClosedReason, SessionSocket } from './socket.ts'
import { httpTransport } from './transport.ts'

declare global {
  interface Window {
    showSaveFilePicker(options: { suggestedName: string }): Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }>
  }
}

const STUCK: Trouble[] = ['conflict', 'refused', 'read-failed']

/** One person's part in a session: their devices, recorder, uploads and line to the server. */
export class Call {
  state: SessionState | undefined
  online = false
  closed: ClosedReason | undefined
  media: MediaStream | null = null
  joined = false
  /** Going straight back into a call this page was in before. */
  rejoining = false
  #rejoinFailed = false
  takeId: string | null = null
  /** The last thing that went wrong on this computer. */
  trouble: Trouble | null = null
  /** Tracks that the server won't take in full. The person can save and send them by hand. */
  readonly stuck = new Map<string, TrackRecord>()
  readonly timeLeft = new TimeLeft()
  readonly clock = new ServerClock()
  member: Membership | undefined
  readonly #store: Store
  readonly #recorder: Recorder
  readonly #follower: Follower
  readonly #onChange: () => void
  #socket: SessionSocket | undefined
  #most = 0
  #wakeLock: WakeLockSentinel | undefined
  #asking = false

  private constructor(store: Store, onChange: () => void) {
    this.#store = store
    this.#onChange = onChange
    this.#recorder = new Recorder({
      store,
      transport: httpTransport({ base: '', secret: (track) => secretOf(track.participantId) }),
      clock: () => this.clock.now(),
      clockCheck: () => this.clock.check,
      locks: navigator.locks,
      onSeq: (trackId, seq) => this.#socket?.reportSeq(trackId, seq),
      onAlert: (alert) => void this.#alert(alert),
      onTakeDone: (sessionId, takeId) => void store.deleteTake(sessionId, takeId).catch(console.error),
    })
    this.#follower = new Follower({
      recorder: this.#recorder,
      clock: this.clock,
      media: () => (this.joined ? this.media : null),
      onChange: (takeId) => {
        this.takeId = takeId
        if (takeId) this.#setTrouble(null)
        onChange()
      },
      onError: (error) => {
        console.error(error)
        this.#setTrouble('interrupted')
      },
    })
  }

  /** Also sends whatever earlier pages left on this computer. */
  static async open(onChange: () => void): Promise<Call> {
    const call = new Call(await Store.open(), onChange)
    await recover({ store: call.#store, uploader: call.#recorder.uploader, locks: navigator.locks })
    addEventListener('beforeunload', (event) => {
      if (call.takeId || call.pending > 0) event.preventDefault()
    })
    setInterval(() => call.#tick(), 1000)
    return call
  }

  /** Chunks and reports still to be sent, of every session. */
  get pending(): number {
    return this.#recorder.pending
  }

  /** How much has been sent since the line was last empty. */
  get percentSent(): number {
    return this.#most ? Math.floor(100 * (1 - this.pending / this.#most)) : 100
  }

  /** The person this page belongs to. */
  get me() {
    return this.state?.people.find((p) => p.id === this.state?.you)
  }

  connect(member: Membership): void {
    this.member = member
    const url = new URL(`/api/s/${member.sessionId}/ws`, location.href)
    url.protocol = url.protocol.replace('http', 'ws')
    this.#socket = new SessionSocket({
      url: url.href,
      secret: member.secret,
      clock: this.clock,
      onState: (state) => {
        this.state = state
        if (state.ended) this.#hangUp()
        void this.#follower.update(state)
        void this.#rejoin()
        this.#onChange()
      },
      onOnline: (online) => {
        this.online = online
        this.#onChange()
      },
      onClosed: (why) => {
        this.closed = why
        void this.#follower.leave().then(() => this.#closeDevices())
        this.#onChange()
      },
    })
  }

  /** Opens the camera and microphone, or changes to others. */
  async openDevices(devices: Devices): Promise<MediaStream> {
    this.#closeDevices()
    this.media = await navigator.mediaDevices.getUserMedia(constraints(devices))
    return this.media
  }

  join(devices: Devices): void {
    if (!this.member) return
    this.joined = true
    this.#remember({ ...devices, inCall: true })
    this.#socket?.setReady(true, devices.headphones)
    void this.#follower.devicesChanged()
    this.#onChange()
  }

  command(type: Command): void {
    this.#socket?.command(type)
  }

  async save(track: TrackRecord): Promise<void> {
    const suggestedName = `${track.kind}_${track.trackId}.${track.mimeType.includes('mp4') ? 'mp4' : 'webm'}`
    const file = await window.showSaveFilePicker({ suggestedName })
    await saveCopy(this.#store, track.trackId, await file.createWritable())
  }

  #remember(patch: Partial<Membership>): void {
    if (!this.member) return
    this.member = { ...this.member, ...patch }
    saveMembership(this.member)
  }

  /** The call is over, so the camera light goes off once the recorder has stopped. */
  #hangUp(): void {
    if (!this.joined) return
    this.joined = false
    this.#socket?.setReady(false, this.member?.headphones ?? true)
    void this.#follower.devicesChanged().then(() => {
      if (!this.joined) this.#closeDevices()
    })
  }

  /** After a reload in the middle of a call, or when it was reopened, the person need not press Join again. */
  async #rejoin(): Promise<void> {
    if (!this.member?.inCall || this.state?.ended !== false || this.joined || this.rejoining || this.#rejoinFailed) return
    this.rejoining = true
    const { camera, microphone, headphones = true } = this.member
    const devices = { headphones, ...(camera && { camera }), ...(microphone && { microphone }) }
    try {
      await this.openDevices(devices)
      this.rejoining = false
      if (!this.state.ended && !this.closed) this.join(devices)
      else this.#closeDevices()
    } catch (error) {
      // The setup screen takes over and explains.
      console.error(error)
      this.rejoining = false
      this.#rejoinFailed = true
    }
    this.#onChange()
  }

  #closeDevices(): void {
    for (const track of this.media?.getTracks() ?? []) track.stop()
    this.media = null
  }

  async #alert(alert: Alert): Promise<void> {
    console.warn('alert', alert)
    this.#setTrouble(alert.type)
    if (alert.type === 'auth' || !STUCK.includes(alert.type)) return
    const track = (await this.#store.tracks()).find((t) => t.trackId === alert.trackId)
    if (track) this.stuck.set(track.trackId, track)
    this.#onChange()
  }

  #setTrouble(trouble: Trouble | null): void {
    this.trouble = trouble
    this.#socket?.setTrouble(trouble)
    this.#onChange()
  }

  #tick(): void {
    this.#most = this.pending ? Math.max(this.#most, this.pending) : 0
    this.timeLeft.add(this.clock.local(), this.pending)
    void this.#keepAwake()
    this.#onChange()
  }

  /** The browser drops the lock whenever the page is hidden, so it is asked for again. */
  async #keepAwake(): Promise<void> {
    const needed = this.joined || this.takeId !== null || this.pending > 0
    if (this.#asking || document.visibilityState !== 'visible' || needed === Boolean(this.#wakeLock && !this.#wakeLock.released)) return
    this.#asking = true
    try {
      if (needed) this.#wakeLock = await navigator.wakeLock.request('screen')
      else await this.#wakeLock?.release()
    } catch {
      // Refused, for example on low battery. The next tick asks again.
    }
    this.#asking = false
  }
}

/** This page needs Chrome's recorder, and a computer that stays awake. */
export function isSupported(): boolean {
  const { userAgentData } = navigator as { userAgentData?: { mobile: boolean; brands: { brand: string }[] } }
  return userAgentData !== undefined && !userAgentData.mobile && userAgentData.brands.some((b) => b.brand === 'Chromium')
}
