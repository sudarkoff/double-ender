import type { Store } from './store.ts'
import type { Alert, ChunkMeta, Kind, TrackRecord, Transport, UploadResult } from './types.ts'

const TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 480_000
/** An upload this quick shows that the line can carry several at once again. */
const QUICK_MS = 30_000
const MAX_WAIT_S = 30

export interface UploaderOptions {
  store: Store
  transport: Transport
  onAlert(alert: Alert): void
  /** Every track of the take has reached the server. */
  onTakeDone(sessionId: string, takeId: string): void
  random?: () => number
}

interface Item {
  chunk: ChunkMeta
  /** Set only when the chunk could not be written to disk. */
  bytes: ArrayBuffer | undefined
  busy: boolean
  /** The disk failed to read it. It is tried again after the others. */
  unreadable: boolean
  /** Doubles each time the upload runs out of time. */
  timeoutMs: number
}

interface TrackState {
  track: TrackRecord
  items: Item[]
  registered: boolean
  /** A register or complete request is under way. */
  busy: boolean
  finishing: boolean
  completed: boolean
  /** The server refused the track, so nothing more is sent for it. */
  stopped: boolean
  /** A chunk's bytes are gone, so the local copy is kept. */
  incomplete: boolean
  readAlerted: boolean
  refusedAlerted: boolean
}

interface Lane {
  parallel: number
  /** An upload ran out of time, so send one at a time. */
  slow: boolean
  held: boolean
  active: number
  failures: number
  timer: ReturnType<typeof setTimeout> | undefined
}

type Job = (signal: AbortSignal) => Promise<{ result: UploadResult; onSent: () => Promise<void> | void }>

interface Next {
  state: TrackState
  job: Job
  release: () => void
  item?: Item
}

const takeKey = (t: Pick<TrackRecord, 'sessionId' | 'takeId'>) => `${t.sessionId}/${t.takeId}`
const lane = (): Lane => ({ parallel: 1, slow: false, held: false, active: 0, failures: 0, timer: undefined })

/** Sends chunks to the server, sound and picture side by side, and never gives up. */
export class Uploader {
  readonly #o: UploaderOptions
  readonly #random: () => number
  readonly #lanes: Record<Kind, Lane> = { mic: lane(), cam: lane() }
  readonly #tracks = new Map<string, TrackState>()
  readonly #takesDone = new Set<string>()
  /** Sessions whose server doesn't accept this browser. */
  readonly #paused = new Set<string>()
  #idle: (() => void)[] = []

  constructor(options: UploaderOptions) {
    this.#o = options
    this.#random = options.random ?? Math.random
    globalThis.addEventListener?.('online', () => this.#retryNow())
  }

  /** Bytes of chunks that exist only in memory. */
  get memoryBytes(): number {
    return this.#live().reduce((sum, t) => sum + t.items.reduce((n, i) => n + (i.bytes?.byteLength ?? 0), 0), 0)
  }

  /** Requests still to be made: one per chunk, and one per unfinished track. Those of a paused session aren't counted. */
  get pending(): number {
    const tracks = this.#live().filter((t) => !this.#paused.has(t.track.sessionId))
    return tracks.reduce((sum, t) => sum + t.items.length + (t.finishing ? 1 : 0), 0)
  }

  /** Tracks with chunks still to be sent. */
  get unsent(): TrackRecord[] {
    return this.#live().filter((t) => t.items.length > 0 && !this.#paused.has(t.track.sessionId)).map((t) => t.track)
  }

  /** The track's chunks that exist only in memory, by number. */
  inMemory(trackId: string): Map<number, ArrayBuffer> {
    return new Map((this.#tracks.get(trackId)?.items ?? []).flatMap((i) => (i.bytes ? [[i.chunk.seq, i.bytes]] : [])))
  }

  add(track: TrackRecord): void {
    this.#state(track)
    this.#pump(track.kind)
  }

  /** Pass `bytes` only for a chunk that is not on disk. */
  enqueue(track: TrackRecord, chunk: ChunkMeta, bytes?: ArrayBuffer): void {
    this.#state(track).items.push({ chunk, bytes, busy: false, unreadable: false, timeoutMs: TIMEOUT_MS })
    this.#pump(track.kind)
  }

  finish(track: TrackRecord): void {
    this.#state(track).finishing = true
    this.#pump(track.kind)
  }

  holdCam(hold: boolean): void {
    this.#lanes.cam.held = hold
    this.#pump('cam')
  }

  setCamParallel(count: number): void {
    this.#lanes.cam.parallel = count
    this.#pump('cam')
  }

  /** Carries on after an 'auth' alert. */
  resume(): void {
    this.#paused.clear()
    this.#retryNow()
  }

  idle(): Promise<void> {
    return new Promise((resolve) => {
      this.#idle.push(resolve)
      this.#checkIdle()
    })
  }

  #live(): TrackState[] {
    return [...this.#tracks.values()].filter((t) => !t.stopped && !t.completed)
  }

  #state(track: TrackRecord): TrackState {
    let state = this.#tracks.get(track.trackId)
    if (!state) {
      state = {
        track,
        items: [],
        registered: false,
        busy: false,
        finishing: false,
        completed: false,
        stopped: false,
        incomplete: false,
        readAlerted: false,
        refusedAlerted: false,
      }
      this.#tracks.set(track.trackId, state)
      this.#takesDone.delete(takeKey(track))
    }
    state.track = track
    return state
  }

  #retryNow(): void {
    for (const kind of ['mic', 'cam'] as const) {
      clearTimeout(this.#lanes[kind].timer)
      this.#lanes[kind].timer = undefined
      this.#pump(kind)
    }
  }

  #pump(kind: Kind): void {
    const lane = this.#lanes[kind]
    while (!lane.held && !lane.timer && lane.active < (lane.slow ? 1 : lane.parallel)) {
      const next = this.#next(kind)
      if (!next) return
      lane.active++
      void this.#run(lane, kind, next)
    }
  }

  /** Picks the next request: chunks held in memory first, then oldest first, then unreadable ones. */
  #next(kind: Kind): Next | undefined {
    const tracks = this.#live().filter((t) => t.track.kind === kind && !this.#paused.has(t.track.sessionId))
    const pick = (wanted: (item: Item) => boolean) => {
      for (const state of tracks) {
        const item = state.items.find((i) => !i.busy && wanted(i))
        if (!item) continue
        if (state.registered) return this.#chunkJob(state, item)
        if (!state.busy) return this.#registerJob(state)
      }
      return undefined
    }
    const report = () => {
      const state = tracks.find((t) => !t.busy && (!t.registered || (t.finishing && t.items.length === 0)))
      return state && (state.registered ? this.#completeJob(state) : this.#registerJob(state))
    }
    return pick((i) => i.bytes !== undefined) ?? pick((i) => !i.unreadable) ?? report() ?? pick(() => true)
  }

  #registerJob(state: TrackState): Next {
    state.busy = true
    const job: Job = async () => ({
      result: await this.#o.transport.register(state.track),
      onSent: () => void (state.registered = true),
    })
    return { state, job, release: () => void (state.busy = false) }
  }

  #completeJob(state: TrackState): Next {
    state.busy = true
    const job: Job = async () => ({
      result: await this.#o.transport.complete(state.track),
      onSent: async () => {
        state.completed = true
        await this.#checkTake(state.track)
      },
    })
    return { state, job, release: () => void (state.busy = false) }
  }

  #chunkJob(state: TrackState, item: Item): Next {
    item.busy = true
    const { trackId, seq } = item.chunk
    const remove = () => void state.items.splice(state.items.indexOf(item), 1)
    const job: Job = async (signal) => {
      let bytes = item.bytes
      try {
        bytes ??= await this.#o.store.bytes(trackId, seq)
        item.unreadable = false
      } catch (error) {
        item.unreadable = true
        this.#readFailed(state)
        throw error
      }
      if (!bytes) {
        // The server lists it as missing. It must not hold up the rest.
        state.incomplete = true
        this.#readFailed(state)
        return { result: 'sent', onSent: remove }
      }
      return {
        result: await this.#o.transport.putChunk(state.track, item.chunk, bytes, signal),
        onSent: () => {
          remove()
          // Not awaited, so that a stuck disk can't hold up the line. If it fails,
          // the chunk is sent once more after a reload, which is harmless.
          this.#o.store.markSent(trackId, seq).catch(console.error)
        },
      }
    }
    return { state, job, item, release: () => void (item.busy = false) }
  }

  #readFailed(state: TrackState): void {
    if (state.readAlerted) return
    state.readAlerted = true
    this.#o.onAlert({ type: 'read-failed', trackId: state.track.trackId })
  }

  async #run(lane: Lane, kind: Kind, { state, job, release, item }: Next): Promise<void> {
    const startedAt = performance.now()
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort()
        lane.slow = true
        if (item) item.timeoutMs = Math.min(item.timeoutMs * 2, MAX_TIMEOUT_MS)
        reject(new Error('Timed out'))
      }, item?.timeoutMs ?? TIMEOUT_MS)
    })
    let result: UploadResult = 'retry'
    try {
      const answer = await Promise.race([job(abort.signal), timeout])
      result = answer.result
      if (result === 'sent' && item && performance.now() - startedAt < QUICK_MS) lane.slow = false
      if (result === 'sent' && !state.stopped) await answer.onSent()
    } catch {
      result = 'retry'
    }
    clearTimeout(timer)
    release()
    if (!state.stopped) await this.#handle(result, lane, kind, state, item)
    lane.active--
    this.#pump(kind)
    this.#checkIdle()
  }

  async #handle(result: UploadResult, lane: Lane, kind: Kind, state: TrackState, item?: Item): Promise<void> {
    switch (result) {
      case 'sent':
        lane.failures = 0
        clearTimeout(lane.timer)
        lane.timer = undefined
        break
      case 'retry': {
        if (lane.timer) break
        const seconds = Math.min(2 ** lane.failures++, MAX_WAIT_S) * (0.5 + this.#random())
        lane.timer = setTimeout(() => {
          lane.timer = undefined
          this.#pump(kind)
        }, seconds * 1000)
        break
      }
      case 'auth':
        if (!this.#paused.has(state.track.sessionId)) this.#o.onAlert({ type: 'auth', sessionId: state.track.sessionId })
        this.#paused.add(state.track.sessionId)
        break
      case 'refused':
        // Asking again won't help. A chunk is skipped but stays on disk, and the server lists it as missing.
        if (item) {
          state.items.splice(state.items.indexOf(item), 1)
          state.incomplete = true
        } else state.stopped = true
        if (!state.refusedAlerted) this.#o.onAlert({ type: 'refused', trackId: state.track.trackId })
        state.refusedAlerted = true
        break
      case 'conflict':
        state.stopped = true
        this.#o.onAlert({ type: 'conflict', trackId: state.track.trackId })
        break
      case 'gone':
        await this.forget(state.track.sessionId)
        break
    }
  }

  /** The session was deleted on the server, so its local copy goes too. */
  async forget(sessionId: string): Promise<void> {
    for (const t of this.#tracks.values()) if (t.track.sessionId === sessionId) t.stopped = true
    try {
      await this.#o.store.deleteSession(sessionId)
    } catch (error) {
      console.error(error)
    }
  }

  async #checkTake({ sessionId, takeId }: TrackRecord): Promise<void> {
    const inTake = (t: TrackRecord) => t.sessionId === sessionId && t.takeId === takeId
    const known = [...this.#tracks.values()].map((t) => t.track)
    let onDisk: TrackRecord[]
    try {
      onDisk = await this.#o.store.tracks()
    } catch (error) {
      // Without the disk's list there may be tracks we don't know of. The next page load settles it.
      console.error(error)
      return
    }
    const done = [...known, ...onDisk].filter(inTake).every(({ trackId }) => {
      const state = this.#tracks.get(trackId)
      return state?.completed && !state.incomplete
    })
    const key = takeKey({ sessionId, takeId })
    if (!done || this.#takesDone.has(key)) return
    this.#takesDone.add(key)
    this.#o.onTakeDone(sessionId, takeId)
  }

  #checkIdle(): void {
    if (this.pending > 0 || this.#lanes.mic.active > 0 || this.#lanes.cam.active > 0) return
    for (const resolve of this.#idle.splice(0)) resolve()
  }
}
