import { Capture } from './capture.ts'
import { FrameRate } from './frames.ts'
import { pickMimeType } from './mime.ts'
import type { Store } from './store.ts'
import { TimeoutError, withTimeout } from './timeout.ts'
import type { Alert, ChunkMeta, Clock, ClockCheck, Ended, Kind, TrackRecord, Transport } from './types.ts'
import { Uploader } from './uploader.ts'

const MEMORY_CAP = 200 * 1024 * 1024
const DISK_TIMEOUT_MS = 10_000
/** Once the disk has failed to answer, waiting long for every chunk would only build a queue. */
const STUCK_TIMEOUT_MS = 1000

/** The lock a page holds while one of its tracks may still change. */
export const lockName = (trackId: string) => `double-ender:${trackId}`

export interface RecorderOptions {
  store: Store
  transport: Transport
  clock: Clock
  /** How the clock was set, to store with each track. */
  clockCheck?: () => ClockCheck | null
  locks: LockManager
  onSeq(trackId: string, seq: number): void
  onAlert(alert: Alert): void
  /** A piece that is saved, or as good as the disk allows. Nothing waits for what happens to it here. */
  onPiece?(track: TrackRecord, chunk: ChunkMeta, bytes: ArrayBuffer): void
  onTakeDone(sessionId: string, takeId: string): void
  /** The recorded picture has become far too slow, or is fine again. */
  onSlow?(isSlow: boolean): void
  /** How many pictures a second a piece of video really has. */
  onRate?(perSecond: number): void
}

export interface TakeIds {
  sessionId: string
  takeId: string
  participantId: string
}

/** The site's share is used up, or, as Chrome 159 says it, the whole disk is. */
const isDiskFull = (error: unknown) => error instanceof DOMException && ['QuotaExceededError', 'DataError'].includes(error.name)

/** Records one person's take: camera with sound, and the microphone on its own. */
export class Recorder {
  readonly uploader: Uploader
  readonly #o: RecorderOptions
  #captures: Partial<Record<Kind, Capture>> = {}
  #alerted = new Set<Alert['type']>()
  #diskIsStuck = false
  /** Chunks recorded but not yet saved or handed to the uploader, with their sizes. */
  readonly #saving = new Map<string, number>()

  constructor(options: RecorderOptions) {
    this.#o = options
    this.uploader = new Uploader(options)
  }

  /** Chunks and reports that have not reached the server yet. */
  get pending(): number {
    return this.uploader.pending + this.#saving.size
  }

  async start(ids: TakeIds, media: MediaStream): Promise<void> {
    this.#alerted.clear()
    this.uploader.setCamParallel(1)
    const cam = this.#prepare('cam', ids, media)
    const mic = this.#prepare('mic', ids, new MediaStream(media.getAudioTracks()))
    this.#captures = { cam: cam.capture, mic: mic.capture }
    for (const { track, save } of [cam, mic]) {
      await this.#lock(track.trackId)
      await save()
    }
    try {
      mic.capture.start()
      cam.capture.start()
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  /**
   * Resolves when every chunk is saved. Uploads may still be going on.
   * Pass 'interrupted' when the take goes on without this browser.
   */
  async stop(ended: Exclude<Ended, null> = 'stopped'): Promise<void> {
    await Promise.all(Object.values(this.#captures).map((capture) => capture.stop(ended)))
    this.uploader.setCamParallel(3)
  }

  #prepare(kind: Kind, ids: TakeIds, stream: MediaStream) {
    const track: TrackRecord = {
      ...ids,
      trackId: crypto.randomUUID(),
      kind,
      mimeType: pickMimeType(kind, (type) => MediaRecorder.isTypeSupported(type)),
      startedAtMs: null,
      lastSeq: -1,
      ended: null,
      clock: null,
      settings: Object.fromEntries(stream.getTracks().map((t) => [t.kind, t.getSettings()])),
    }
    // While the record can't be written, each chunk tries to take it along.
    let saved = false
    const save = async () => {
      saved = !(await this.#write(() => this.#o.store.putTrack({ ...track })))
    }
    const update = (patch: Partial<TrackRecord>) => {
      Object.assign(track, patch)
      return save()
    }
    const saveChunk = async (chunk: ChunkMeta, bytes: ArrayBuffer) => {
      const record = saved ? undefined : { ...track }
      const failure = await this.#write(() => this.#o.store.putChunk(chunk, bytes, record))
      if (!failure) saved = true
      return failure
    }
    const rate = kind === 'cam' ? new FrameRate() : undefined
    let isSlow = false
    const capture = new Capture({
      track,
      stream,
      clock: this.#o.clock,
      makeRecorder: (s, options) => new MediaRecorder(s, options),
      onStart: async (startedAtMs, mimeType) => {
        await update({ startedAtMs, mimeType, clock: this.#o.clockCheck?.() ?? null })
        this.uploader.add(track)
      },
      onSeq: (seq, size) => {
        this.#saving.set(`${track.trackId}/${seq}`, size)
        this.#o.onSeq(track.trackId, seq)
      },
      onChunk: async (chunk, bytes) => {
        this.#onChunk(track, chunk, bytes, await saveChunk(chunk, bytes))
        this.#o.onPiece?.(track, chunk, bytes)
        const wasSlow = isSlow
        isSlow = rate?.add(bytes) ?? false
        if (isSlow !== wasSlow) this.#o.onSlow?.(isSlow)
        if (rate?.perSecond !== undefined) this.#o.onRate?.(rate.perSecond)
      },
      onEnd: async (ended, lastSeq) => {
        await update({ ended, lastSeq })
        this.uploader.finish(track)
      },
      onAlert: this.#o.onAlert,
    })
    return { track, capture, save }
  }

  /** Resolves once the lock is held. It is released when the page goes away. */
  #lock(trackId: string): Promise<void> {
    return new Promise((resolve) => {
      const held = () => {
        resolve()
        return new Promise<void>(() => {})
      }
      this.#o.locks.request(lockName(trackId), held).catch((error) => {
        console.error(error)
        resolve()
      })
    })
  }

  #alertOnce(alert: Alert): void {
    if (this.#alerted.has(alert.type)) return
    this.#alerted.add(alert.type)
    this.#o.onAlert(alert)
  }

  #onChunk(track: TrackRecord, chunk: ChunkMeta, bytes: ArrayBuffer, failure?: 'disk-full' | 'write-failed'): void {
    this.#saving.delete(`${track.trackId}/${chunk.seq}`)
    if (!failure) return this.uploader.enqueue(track, chunk)
    this.#alertOnce({ type: failure, trackId: track.trackId })
    this.uploader.enqueue(track, chunk, bytes)
    const waiting = [...this.#saving.values()].reduce((sum, size) => sum + size, 0)
    if (this.uploader.memoryBytes + waiting > MEMORY_CAP && !this.#alerted.has('cam-dropped')) {
      this.#alertOnce({ type: 'cam-dropped', trackId: track.trackId })
      // Not awaited: this may be running inside cam's own queue.
      void this.#captures.cam?.stop()
    }
  }

  /** Writes to disk, deleting sent chunks to make room. Returns what went wrong, if anything. */
  async #write(write: () => Promise<void>): Promise<'disk-full' | 'write-failed' | undefined> {
    const limit = <T>(work: Promise<T>) => withTimeout(work, this.#diskIsStuck ? STUCK_TIMEOUT_MS : DISK_TIMEOUT_MS)
    for (;;) {
      try {
        await limit(write())
        this.#diskIsStuck = false
        return undefined
      } catch (error) {
        if (!isDiskFull(error)) {
          console.error(error)
          this.#diskIsStuck = error instanceof TimeoutError
          return 'write-failed'
        }
        const freed = await limit(this.#o.store.freeOldestSent()).catch(() => 0)
        if (freed === 0) return 'disk-full'
      }
    }
  }
}
