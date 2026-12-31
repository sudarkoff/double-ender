import type { Alert, ChunkMeta, Clock, Ended, TrackRecord } from './types.ts'

const SLICE_MS = 4000
const STALL_MS = 12_000

declare global {
  interface MediaRecorderOptions {
    /** In Chrome, but not yet in TypeScript's DOM types. */
    videoKeyFrameIntervalDuration?: number
  }
}

export interface CaptureOptions {
  track: TrackRecord
  stream: MediaStream
  clock: Clock
  /** Keeps going through sleep, unlike `clock` on some systems. */
  wallClock?: Clock
  makeRecorder(stream: MediaStream, options: MediaRecorderOptions): MediaRecorder
  onStart(startedAtMs: number, mimeType: string): Promise<void>
  /** Called as soon as a chunk exists, before it is hashed or saved. */
  onSeq(seq: number, size: number): void
  /** Called for one chunk at a time, in order. */
  onChunk(chunk: ChunkMeta, bytes: ArrayBuffer): Promise<void>
  onEnd(ended: Exclude<Ended, null>, lastSeq: number): Promise<void>
  onAlert(alert: Alert): void
}

async function sha256(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Turns one MediaRecorder into numbered, timed and hashed chunks. */
export class Capture {
  readonly #o: CaptureOptions
  readonly #recorder: MediaRecorder
  readonly #ended = Promise.withResolvers<void>()
  #queue: Promise<void> = Promise.resolve()
  #lastSeq = -1
  /** When start() was called. That is where the file begins. The start event comes 30 to 110 ms later. */
  #startedAtMs = 0
  #lastEndMs = 0
  #lastWallMs = 0
  #started = false
  #finished = false
  /** What to report at the end. Nobody has asked for it to stop yet. */
  #ending: Exclude<Ended, null> = 'interrupted'
  #asked = false
  #stalled = false
  #timer: ReturnType<typeof setTimeout> | undefined

  constructor(options: CaptureOptions) {
    this.#o = options
    const { track, stream } = options
    const recorderOptions: MediaRecorderOptions = { mimeType: track.mimeType, audioBitsPerSecond: 192_000 }
    if (track.kind === 'cam') {
      recorderOptions.videoBitsPerSecond = 6_000_000
      recorderOptions.videoKeyFrameIntervalDuration = 2000
    }
    this.#recorder = options.makeRecorder(stream, recorderOptions)
    this.#recorder.addEventListener('start', () => this.#onStart())
    this.#recorder.addEventListener('dataavailable', (e) => this.#onData(e.data))
    this.#recorder.addEventListener('stop', () => this.#onStop())
    // A MediaRecorder runs on while any of its tracks is live, so an
    // unplugged camera would otherwise leave a frozen picture.
    for (const media of stream.getTracks()) {
      media.addEventListener('ended', () => {
        if (this.#recorder.state !== 'inactive') this.#recorder.stop()
      })
    }
  }

  start(): void {
    this.#startedAtMs = this.#o.clock()
    this.#lastEndMs = this.#startedAtMs
    this.#lastWallMs = this.#wall()
    this.#recorder.start(SLICE_MS)
    this.#started = true
    this.#arm()
  }

  /** Resolves once the last chunk has been handled and the end reported. */
  stop(ended: Exclude<Ended, null> = 'stopped'): Promise<void> {
    if (this.#recorder.state !== 'inactive') {
      this.#asked = true
      this.#ending = ended
      this.#recorder.stop()
    } else if (!this.#started) {
      this.#onStop()
    }
    return this.#ended.promise
  }

  #wall(): number {
    return (this.#o.wallClock ?? Date.now)()
  }

  #enqueue(step: () => Promise<void>): void {
    this.#queue = this.#queue.then(step).catch((error) => {
      console.error(error)
      this.#alert('write-failed')
    })
  }

  #alert(type: 'stall' | 'interrupted' | 'write-failed'): void {
    this.#o.onAlert({ type, trackId: this.#o.track.trackId })
  }

  #arm(): void {
    clearTimeout(this.#timer)
    this.#stalled = false
    this.#timer = setTimeout(() => {
      this.#stalled = true
      this.#alert('stall')
    }, STALL_MS)
  }

  #onStart(): void {
    this.#enqueue(() => this.#o.onStart(this.#startedAtMs, this.#recorder.mimeType))
  }

  #onData(blob: Blob): void {
    if (blob.size === 0) return
    const seq = ++this.#lastSeq
    const startMs = this.#lastEndMs
    const endMs = this.#o.clock()
    this.#lastEndMs = endMs
    const wallMs = this.#wall()
    const gapMs = Math.max(endMs - startMs, wallMs - this.#lastWallMs)
    this.#lastWallMs = wallMs
    if (gapMs > STALL_MS && !this.#stalled) this.#alert('stall')
    this.#arm()
    this.#o.onSeq(seq, blob.size)
    this.#enqueue(async () => {
      const bytes = await blob.arrayBuffer()
      const { trackId } = this.#o.track
      const chunk = { trackId, seq, startMs, endMs, size: bytes.byteLength, sha256: await sha256(bytes), sent: false }
      await this.#o.onChunk(chunk, bytes)
    })
  }

  #onStop(): void {
    if (this.#finished) return
    this.#finished = true
    clearTimeout(this.#timer)
    if (!this.#asked) this.#alert('interrupted')
    this.#enqueue(() => this.#o.onEnd(this.#ending, this.#lastSeq))
    void this.#queue.then(() => this.#ended.resolve())
  }
}
