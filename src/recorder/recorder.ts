import { Capture } from './capture.ts'
import { pickMimeType } from './mime.ts'
import type { Store } from './store.ts'
import type { Alert, ChunkMeta, Clock, Kind, TrackRecord, Transport } from './types.ts'
import { Uploader } from './uploader.ts'

const MEMORY_CAP = 200 * 1024 * 1024

/** The lock a page holds while one of its tracks may still change. */
export const lockName = (trackId: string) => `double-ender:${trackId}`

export interface RecorderOptions {
  store: Store
  transport: Transport
  clock: Clock
  locks: LockManager
  onSeq(trackId: string, seq: number): void
  onAlert(alert: Alert): void
  onTakeDone(sessionId: string, takeId: string): void
}

export interface TakeIds {
  sessionId: string
  takeId: string
  participantId: string
}

const isDiskFull = (error: unknown) => error instanceof DOMException && error.name === 'QuotaExceededError'

/** Records one person's take: camera with sound, and the microphone on its own. */
export class Recorder {
  readonly uploader: Uploader
  readonly #o: RecorderOptions
  #captures: Partial<Record<Kind, Capture>> = {}
  #alerted = new Set<Alert['type']>()

  constructor(options: RecorderOptions) {
    this.#o = options
    this.uploader = new Uploader(options)
  }

  async start(ids: TakeIds, media: MediaStream): Promise<void> {
    this.#alerted.clear()
    this.uploader.setCamParallel(1)
    const cam = this.#prepare('cam', ids, media)
    const mic = this.#prepare('mic', ids, new MediaStream(media.getAudioTracks()))
    this.#captures = { cam: cam.capture, mic: mic.capture }
    for (const { track } of [cam, mic]) {
      await this.#lock(track.trackId)
      await this.#save(track.trackId, () => this.#o.store.putTrack({ ...track }))
    }
    mic.capture.start()
    cam.capture.start()
  }

  /** Resolves when every chunk is saved. Uploads may still be going on. */
  async stop(): Promise<void> {
    await Promise.all(Object.values(this.#captures).map((capture) => capture.stop()))
    this.uploader.setCamParallel(3)
  }

  #prepare(kind: Kind, ids: TakeIds, stream: MediaStream): { track: TrackRecord; capture: Capture } {
    const track: TrackRecord = {
      ...ids,
      trackId: crypto.randomUUID(),
      kind,
      mimeType: pickMimeType(kind, (type) => MediaRecorder.isTypeSupported(type)),
      startedAtMs: null,
      lastSeq: -1,
      ended: null,
      settings: Object.fromEntries(stream.getTracks().map((t) => [t.kind, t.getSettings()])),
    }
    const update = (patch: Partial<TrackRecord>) => {
      Object.assign(track, patch)
      return this.#save(track.trackId, () => this.#o.store.patchTrack(track.trackId, patch))
    }
    const capture = new Capture({
      track,
      stream,
      clock: this.#o.clock,
      makeRecorder: (s, options) => new MediaRecorder(s, options),
      onStart: async (startedAtMs, mimeType) => {
        await update({ startedAtMs, mimeType })
        this.uploader.add(track)
      },
      onSeq: (seq) => this.#o.onSeq(track.trackId, seq),
      onChunk: (chunk, bytes) => this.#onChunk(track, chunk, bytes),
      onEnd: async (ended, lastSeq) => {
        await update({ ended, lastSeq })
        this.uploader.finish(track)
      },
      onAlert: this.#o.onAlert,
    })
    return { track, capture }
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

  /** Recording goes on even if its record can't be written. */
  async #save(trackId: string, write: () => Promise<void>): Promise<void> {
    try {
      await write()
    } catch (error) {
      console.error(error)
      this.#alertOnce({ type: 'write-failed', trackId })
    }
  }

  #alertOnce(alert: Alert): void {
    if (this.#alerted.has(alert.type)) return
    this.#alerted.add(alert.type)
    this.#o.onAlert(alert)
  }

  async #onChunk(track: TrackRecord, chunk: ChunkMeta, bytes: ArrayBuffer): Promise<void> {
    const failure = await this.#putChunk(chunk, bytes)
    if (!failure) return this.uploader.enqueue(track, chunk)
    this.#alertOnce({ type: failure, trackId: track.trackId })
    this.uploader.enqueue(track, chunk, bytes)
    if (this.uploader.memoryBytes > MEMORY_CAP && !this.#alerted.has('cam-dropped')) {
      this.#alertOnce({ type: 'cam-dropped', trackId: track.trackId })
      // Not awaited: this may be running inside cam's own queue.
      void this.#captures.cam?.stop()
    }
  }

  /** Writes a chunk, deleting sent ones to make room. Returns what went wrong, if anything. */
  async #putChunk(chunk: ChunkMeta, bytes: ArrayBuffer): Promise<'disk-full' | 'write-failed' | undefined> {
    for (;;) {
      try {
        await this.#o.store.putChunk(chunk, bytes)
        return undefined
      } catch (error) {
        if (!isDiskFull(error)) {
          console.error(error)
          return 'write-failed'
        }
        const freed = await this.#o.store.freeOldestSent().catch(() => 0)
        if (freed === 0) return 'disk-full'
      }
    }
  }
}
