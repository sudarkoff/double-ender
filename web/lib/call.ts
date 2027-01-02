import { type Alert, Recorder, recover, saveCopy, ServerClock, Store, type TrackRecord } from '../../src/recorder/index.ts'
import type { Command, SessionState, Trouble } from '../../src/shared/protocol.ts'
import { openFile, removeFiles } from './browser.ts'
import { LiveLevels } from './ears.ts'
import { Follower } from './follower.ts'
import { CallHealth } from './health.ts'
import { LiveCall } from './live.ts'
import { constraints, type Devices } from './media.ts'
import { forgetMembership, forgetMemberships, type Membership, saveMembership, secretOf } from './membership.ts'
import { Eyes } from './eyes.ts'
import { Producer } from './producer.ts'
import { Strain, watchProcessor } from './strain.ts'
import { Standstill, TimeLeft } from './progress.ts'
import { type ClosedReason, SessionSocket } from './socket.ts'
import { httpTransport } from './transport.ts'

/** Connecting usually takes a second or two, and that needs no message. */
const CALL_DOWN_MS = 5000

const STUCK: Trouble[] = ['conflict', 'refused', 'read-failed']

const isLive = (media: MediaStream) => media.getTracks().every((t) => t.readyState === 'live')
/** The devices were closed or changed meanwhile, so there is nothing to report. */
export const isAbort = (error: unknown) => error instanceof DOMException && error.name === 'AbortError'

/** One person's part in a session: their devices, recorder, uploads and line to the server. */
export class Call {
  state: SessionState | undefined
  online = false
  closed: ClosedReason | undefined
  media: MediaStream | null = null
  joined = false
  /** This page has seen the call end. */
  wasOver = false
  /** Going straight back into a call this page was in before. */
  rejoining = false
  #rejoinFailed = false
  takeId: string | null = null
  /** The last thing that went wrong on this computer. */
  trouble: Trouble | null = null
  /** The recorded picture is far too slow at the moment. */
  #isSlow = false
  /** Tracks that the server won't take in full. The person can save and send them by hand. */
  readonly stuck = new Map<string, TrackRecord & { isSaved?: boolean }>()
  readonly timeLeft = new TimeLeft()
  readonly #standstill = new Standstill()
  /** Tracks that the person saved while they were still being sent. */
  readonly #savedEarly = new Set<string>()
  /** A file that was saved early lacks pieces, so it doesn't replace the upload. */
  hasGap = false
  readonly clock = new ServerClock()
  /** Seeing and hearing the others. The recording doesn't depend on it. */
  readonly live: LiveCall
  readonly #health: CallHealth
  /** Since when the live call has been wanted and not there. */
  #callDownSinceMs: number | undefined
  member: Membership | undefined
  readonly #store: Store
  readonly #recorder: Recorder
  readonly #follower: Follower
  readonly #levels = new LiveLevels()
  readonly #producer: Producer
  readonly #eyes: Eyes
  /** Takes this computer recorded in and is still looking at. */
  readonly #checking = new Map<string, Promise<void>>()
  /** Takes that it couldn't look at in full. The host is never told that they are fine. */
  readonly #unchecked = new Set<string>()
  /** How this computer copes with the running take. */
  #strain: Strain | undefined
  #stopProcessor = () => {}
  /** What the host was last told of it. */
  #wasHarmed = false
  readonly #onChange: () => void
  #socket: SessionSocket | undefined
  #most = 0
  #wakeLock: WakeLockSentinel | undefined
  #asking = false
  #opened = false
  /** Counts up whenever devices are opened or closed, so that a late answer can be told. */
  #turn = 0
  #recovering = false
  #lastRecoveryMs = 0

  private constructor(store: Store, onChange: () => void) {
    this.#store = store
    this.#onChange = () => {
      try {
        if (this.#opened) onChange()
      } catch (error) {
        // Recording must go on, whatever is wrong with the page.
        console.error(error)
      }
    }
    this.#producer = new Producer({
      read: (trackId, seq) => store.bytes(trackId, seq),
      live: (from, to) => this.#levels.between(from, to),
      onFound: (takeId, trackId, found) => this.#socket?.reportFound(takeId, trackId, found),
      onBehind: () => {
        this.#strain?.fellBehind(this.clock.local())
        this.#giveWay()
      },
    })
    this.#eyes = new Eyes({
      onFound: (takeId, trackId, found) => this.#socket?.reportFound(takeId, trackId, found),
      isStruggling: () => this.#strain?.isSmall ?? false,
    })
    this.#recorder = new Recorder({
      store,
      transport: httpTransport({ base: '', secret: (track) => secretOf(track.participantId) }),
      clock: () => this.clock.now(),
      clockCheck: () => this.clock.check,
      locks: navigator.locks,
      onSeq: (trackId, seq) => this.#socket?.reportSeq(trackId, seq),
      onAlert: (alert) => void this.#alert(alert).catch(console.error),
      onSlow: (isSlow) => {
        // The last pieces are read after the take is over.
        this.#isSlow = isSlow && this.takeId !== null
        this.#tellTrouble()
      },
      onRate: (perSecond) => {
        this.#strain?.addRate(perSecond, this.clock.local())
        this.#giveWay()
        this.#askCall()
      },
      onPiece: (track, chunk, bytes) => {
        if (track.kind === 'mic') this.#producer.add(track, chunk, bytes)
        else this.#eyes.add(track, chunk, bytes)
      },
      onTakeDone: (sessionId, takeId) => {
        // All of it is in, so what went wrong on the way no longer matters.
        for (const t of this.stuck.values()) if (t.takeId === takeId) this.stuck.delete(t.trackId)
        // Some of it may still have to be looked at.
        void (this.#checking.get(takeId) ?? Promise.resolve()).then(() => store.deleteTake(sessionId, takeId)).catch(console.error)
      },
    })
    this.#health = new CallHealth((hold) => this.#recorder.uploader.holdCam(hold))
    this.live = new LiveCall({
      token: () => this.#callToken(),
      onChange: () => {
        const { state } = this.live
        this.#callDownSinceMs = state === 'connecting' ? (this.#callDownSinceMs ?? this.clock.local()) : undefined
        if (state === 'off') this.#health.reset()
        this.#onChange()
      },
      onScore: (score) => this.#health.add(score, this.clock.local()),
    })
    this.#follower = new Follower({
      recorder: this.#recorder,
      clock: this.clock,
      media: () => (this.joined ? this.media : null),
      isLive,
      onChange: (takeId) => {
        if (this.takeId) this.#finishChecks(this.takeId)
        this.takeId = takeId
        if (takeId) this.#listen()
        this.#watchStrain(takeId !== null)
        this.#isSlow = false
        this.#tellTrouble()
        if (takeId) this.#setTrouble(null)
        else void this.#checkDevices()
        this.#onChange()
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
    await call.#recover()
    void removeFiles().catch(console.error)
    addEventListener('beforeunload', (event) => {
      if (call.takeId || call.pending > 0) event.preventDefault()
    })
    setInterval(() => call.#tick(), 1000)
    call.#opened = true
    return call
  }

  /** Chunks and reports still to be sent, of every session. */
  get pending(): number {
    return this.#recorder.pending
  }

  /** How much has been sent since the line was last empty. */
  get percentSent(): number {
    // More may have been recorded since the last tick.
    this.#most = Math.max(this.#most, this.pending)
    return this.#most ? Math.floor(100 * (1 - this.pending / this.#most)) : 100
  }

  get unsaved(): number {
    return [...this.stuck.values()].filter((t) => !t.isSaved).length
  }

  /** Tracks that aren't getting through after the call. They are still being sent, but the person can save them too. */
  get failing(): (TrackRecord & { isSaved: boolean })[] {
    if (!this.#standstill.isLong) return []
    // An earlier recording may have been for someone else.
    const mine = this.#recorder.uploader.unsent.filter((t) => t.sessionId === this.member?.sessionId)
    return mine.map((t) => ({ ...t, isSaved: this.#savedEarly.has(t.trackId) }))
  }

  /**
   * The camera is far too slow, and a new start may help. With any other trouble in this take,
   * a part of it may only be in memory, and a reload would lose that.
   */
  get shouldReload(): boolean {
    return this.#isSlow && (this.trouble === null || this.trouble === 'auth')
  }

  /** The person this page belongs to. */
  get me() {
    return this.state?.people.find((p) => p.id === this.state?.you)
  }

  /** The others can't be seen or heard, and have not been for some seconds. */
  get isCallDown(): boolean {
    return this.#callDownSinceMs !== undefined && this.clock.local() - this.#callDownSinceMs >= CALL_DOWN_MS
  }

  /** Also lets someone who was put out back in, with the secret from their new link. */
  connect(member: Membership): void {
    this.member = member
    if (this.closed) {
      this.closed = undefined
      this.state = undefined
      this.#rejoinFailed = false
      this.trouble = null
      this.#follower.comeBack()
      this.#recorder.uploader.resume()
    }
    const url = new URL(`/api/s/${member.sessionId}/ws`, location.href)
    url.protocol = url.protocol.replace('http', 'ws')
    this.#socket = new SessionSocket({
      url: url.href,
      secret: member.secret,
      page: crypto.randomUUID(),
      clock: this.clock,
      onState: (state) => {
        this.state = state
        if (state.ended) this.#hangUp()
        void this.#follower.update(state).then(() => this.#tellChecked())
        void this.#rejoin()
        this.#onChange()
      },
      onOnline: (online) => {
        this.online = online
        this.#onChange()
      },
      onClosed: (why) => {
        this.closed = why
        this.joined = false
        this.live.use(null)
        void this.#follower.leave().then(async () => {
          this.#closeDevices()
          if (why !== 'deleted') return
          forgetMembership(member)
          await removeFiles(member.sessionId).catch(console.error)
          await this.#recorder.uploader.forget(member.sessionId)
          this.#onChange()
        })
        this.#onChange()
      },
    })
    // It may have started while an earlier recording was being picked up.
    this.#tellTrouble()
  }

  /** Opens the camera and microphone, or changes to others. */
  async openDevices(devices: Devices): Promise<MediaStream> {
    this.#closeDevices()
    const turn = this.#turn
    const media = await navigator.mediaDevices.getUserMedia(constraints(devices))
    if (turn !== this.#turn) {
      // Closed, or changed to others, while the browser was opening these.
      for (const track of media.getTracks()) track.stop()
      throw new DOMException('AbortError', 'AbortError')
    }
    for (const track of media.getTracks()) track.addEventListener('ended', () => void this.#checkDevices())
    this.media = media
    return media
  }

  /** Changes how this person shows up. False when they are being recorded, or the call is over: then the name stays. */
  async rename(name: string): Promise<boolean> {
    const { sessionId, secret } = this.member!
    const response = await fetch(`/api/s/${sessionId}/name`, { method: 'POST', headers: { Authorization: `Bearer ${secret}` }, body: JSON.stringify({ name }) })
    if (!response.ok && response.status !== 409) throw new Error(`The name wasn't saved: ${response.status}`)
    return response.ok
  }

  join(devices: Devices): void {
    if (!this.member) return
    this.joined = true
    this.#remember({ ...devices, inCall: true })
    this.#socket?.setReady(true, devices.headphones)
    void this.#checkDevices()
    void this.#follower.devicesChanged()
    this.live.use(this.media)
    this.#onChange()
  }

  /** Back to setup, for example because the camera is gone. */
  backToSetup(): void {
    this.#leave()
    this.#onChange()
  }

  command(type: Command): void {
    this.#socket?.command(type)
  }

  /** The host can live with this moment. */
  accept(moment: string): void {
    this.#socket?.reportFine(moment)
  }

  async save(track: TrackRecord): Promise<void> {
    const suggestedName = `${track.kind}_${track.trackId}.${track.mimeType.includes('mp4') ? 'mp4' : 'webm'}`
    const file = await openFile(suggestedName, track.sessionId)
    const missing = await saveCopy(this.#store, track.trackId, file.out, this.#recorder.uploader.inMemory(track.trackId))
    await file.done()
    if (this.stuck.has(track.trackId)) this.stuck.set(track.trackId, { ...track, isSaved: true })
    else if (missing.length === 0) this.#savedEarly.add(track.trackId)
    else this.hasGap = true
    this.#onChange()
  }

  /** Hears how loud everyone is, to compare it with what is saved. */
  #listen(): void {
    try {
      this.#levels.start(() => this.clock.now(), () => this.media?.getAudioTracks()[0], () => (this.live.state === 'on' || this.#isAlone ? this.live.others.values() : undefined))
    } catch (error) {
      // The recording goes on, and there is less to compare.
      console.error(error)
    }
  }

  #watchStrain(isRecording: boolean): void {
    this.#stopProcessor()
    this.#stopProcessor = () => {}
    this.#strain = undefined
    if (isRecording) {
      const strain = (this.#strain = new Strain())
      try {
        this.#stopProcessor = watchProcessor(() => strain.isBusy(this.clock.local()))
      } catch (error) {
        console.warn(error)
      }
    }
    this.live.shrink(false)
  }

  /** Makes the call easier for this computer, and lets the host know if that isn't enough. */
  #giveWay(): void {
    const strain = this.#strain
    if (!strain) return
    strain.tick(this.clock.local())
    this.live.shrink(strain.isSmall)
    if (strain.isHarmed !== this.#wasHarmed) this.#tellTrouble()
  }

  /** Whether the call finds the processor busy, which only matters once its picture is small. */
  #askCall(): void {
    const strain = this.#strain
    if (strain?.isSmall) void this.live.isHeldBack().then((isHeldBack) => isHeldBack && strain.isBusy(this.clock.local())).catch(console.warn)
  }

  get #isAlone(): boolean {
    return this.state?.people.filter((p) => p.connected).length === 1
  }

  #finishChecks(takeId: string): void {
    this.#levels.stop()
    const work: Promise<void> = Promise.all([this.#producer.finish(takeId), this.#eyes.finish(takeId)]).then(([isAll]) => {
      if (!isAll) this.#unchecked.add(takeId)
      if (this.#checking.get(takeId) === work) this.#checking.delete(takeId)
      this.#tellChecked()
    })
    this.#checking.set(takeId, work)
  }

  /** Also for a take that this page had no part in, for example after a reload. Then there is nothing left to look at here. */
  #tellChecked(): void {
    const last = this.state?.take ? undefined : this.state?.takes.at(-1)
    // An earlier take counts too, because the host is about to let people go.
    if (last && this.takeId !== last.id && this.#checking.size === 0 && !this.#unchecked.has(last.id)) this.#socket?.reportChecked(last.id)
  }

  #remember(patch: Partial<Membership>): void {
    if (!this.member) return
    this.member = { ...this.member, ...patch }
    // They may have come in again in another tab, and its secret is the one that works.
    const newest = secretOf(this.member.participantId)
    if (newest === undefined || newest === this.member.secret) saveMembership(this.member)
  }

  /** The call is over, so the camera light goes off once the recorder has stopped. */
  #hangUp(): void {
    this.wasOver = true
    this.#leave()
  }

  #leave(): void {
    // Neither a reload nor a call that is opened again may turn the camera on by itself.
    if (this.member?.inCall) this.#remember({ inCall: false })
    if (this.joined) this.#socket?.setReady(false, this.member?.headphones ?? true)
    this.joined = false
    this.live.use(null)
    // Devices that are still opening are not wanted any more.
    const turn = ++this.#turn
    void this.#follower.devicesChanged().then(() => {
      if (turn === this.#turn) this.#closeDevices()
    })
  }

  /** Opens the devices again if one has died, unless a take is running. That one goes on with what is left. */
  async #checkDevices(): Promise<void> {
    if (!this.joined || this.takeId || !this.media || isLive(this.media)) return
    try {
      const media = await this.openDevices(this.#devices())
      if (this.joined) this.live.use(media)
      await this.#follower.devicesChanged()
    } catch (error) {
      if (isAbort(error)) return
      console.error(error)
      this.backToSetup()
    }
  }

  async #callToken(): Promise<string | null> {
    const { sessionId, secret } = this.member!
    const response = await fetch(`/api/s/${sessionId}/call`, { method: 'POST', headers: { Authorization: `Bearer ${secret}` } })
    // It isn't set up, so people meet in another app.
    if (response.status === 503) return null
    if (!response.ok) throw new Error(`No token for the live call: ${response.status}`)
    return ((await response.json()) as { token: string }).token
  }

  #devices(): Devices {
    const { camera, microphone, headphones = true } = this.member ?? {}
    return { headphones, ...(camera && { camera }), ...(microphone && { microphone }) }
  }

  /** After a reload in the middle of a call, or when it was reopened, the person need not press Join again. */
  async #rejoin(): Promise<void> {
    if (!this.member?.inCall || this.state?.ended !== false || this.joined || this.rejoining || this.#rejoinFailed) return
    this.rejoining = true
    const devices = this.#devices()
    try {
      await this.openDevices(devices)
      this.rejoining = false
      this.join(devices)
    } catch (error) {
      // The setup screen takes over and explains.
      console.error(error)
      this.rejoining = false
      this.#rejoinFailed = true
    }
    this.#onChange()
  }

  #closeDevices(): void {
    this.#turn++
    for (const track of this.media?.getTracks() ?? []) track.stop()
    this.media = null
  }

  async #alert(alert: Alert): Promise<void> {
    console.warn('alert', alert)
    this.#setTrouble(alert.type)
    if (alert.type === 'auth' || !STUCK.includes(alert.type)) return
    const track = (await this.#store.tracks()).find((t) => t.trackId === alert.trackId)
    // One that was saved before more of it was refused has to be saved again.
    if (track) this.stuck.set(track.trackId, track)
    this.#onChange()
  }

  #setTrouble(trouble: Trouble | null): void {
    this.trouble = trouble
    this.#tellTrouble()
  }

  #tellTrouble(): void {
    this.#wasHarmed = this.#strain?.isHarmed ?? false
    const other = this.#wasHarmed && (this.trouble === null || this.trouble === 'auth') ? 'struggling' : this.trouble
    this.#socket?.setTrouble(this.shouldReload ? 'slow-camera' : other)
    this.#onChange()
  }

  #tick(): void {
    this.#most = this.pending ? Math.max(this.#most, this.pending) : 0
    this.timeLeft.add(this.clock.local(), this.pending)
    // While people are in the call, nobody is waiting for the uploads.
    this.#standstill.add(this.clock.local(), this.joined || this.takeId ? 0 : this.pending)
    this.#health.tick(this.clock.local())
    this.#giveWay()
    void this.#keepAwake()
    // Another tab may have closed before it had sent everything. This one can do it now.
    if (this.state?.ended && this.pending === 0 && !this.me?.done && Date.now() - this.#lastRecoveryMs > 10_000) void this.#recover()
    this.#onChange()
  }

  async #recover(): Promise<void> {
    if (this.#recovering) return
    this.#recovering = true
    await recover({ store: this.#store, uploader: this.#recorder.uploader, locks: navigator.locks }).catch(console.error)
    this.#lastRecoveryMs = Date.now()
    this.#recovering = false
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

/** Deletes what an earlier page left of a session that no longer exists. */
export async function forgetSession(sessionId: string): Promise<void> {
  forgetMemberships(sessionId)
  await removeFiles(sessionId).catch(console.error)
  await (await Store.open()).deleteSession(sessionId)
}
