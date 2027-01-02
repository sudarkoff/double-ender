import { withTimeout } from '../../src/recorder/timeout.ts'
import type { ChunkMeta, TrackRecord } from '../../src/recorder/types.ts'
import { readHeader } from '../../src/recorder/webm.ts'
import type { Found } from '../../src/shared/protocol.ts'
import { type Live, SoundJudge } from './judge.ts'
import { openPiece } from './sound.ts'

/** With more waiting, this computer can't keep up, and the recording comes first. */
const MAX_WAITING = 2
const OPEN_TIMEOUT_MS = 10_000
/** After so many pieces that took too long, the rest of the track is left alone. */
const MAX_TIMEOUTS = 3

interface Options {
  /** Reads a saved piece again. */
  read(trackId: string, seq: number): Promise<ArrayBuffer | undefined>
  live(fromMs: number, toMs: number): Live[]
  /** Called with everything found so far in a track, whenever that changes. */
  onFound(takeId: string, trackId: string, found: Found[]): void
  open?: typeof openPiece
  /** It can't keep up, and some pieces have to wait until the take is over. */
  onBehind?(): void
}

interface Track {
  takeId: string
  header: Uint8Array | undefined
  judge: SoundJudge
  told: string
  timeouts: number
  /** Some of it was never looked at. */
  isPartial: boolean
}

interface Job {
  track: Track
  chunk: ChunkMeta
  /** Missing once it was put off. */
  bytes?: ArrayBuffer
}

/** Opens every saved piece of sound, one at a time. What it can't manage during the take waits until that is over. */
export class Producer {
  readonly #o: Options
  readonly #tracks = new Map<string, Track>()
  #waiting: Job[] = []
  #later: Job[] = []
  #current: Job | undefined
  #finishing: { takeId: string; resolve: () => void }[] = []

  constructor(options: Options) {
    this.#o = options
  }

  add({ trackId, takeId }: TrackRecord, chunk: ChunkMeta, bytes: ArrayBuffer): void {
    let track = this.#tracks.get(trackId)
    if (!track) {
      track = { takeId, header: readHeader(new Uint8Array(bytes)), judge: new SoundJudge(this.#o.live), told: '[]', timeouts: 0, isPartial: false }
      this.#tracks.set(trackId, track)
    }
    this.#waiting.push({ track, chunk, bytes })
    if (this.#waiting.length > MAX_WAITING) {
      this.#later.push(...this.#waiting.splice(0, this.#waiting.length - 1).map(({ track, chunk }) => ({ track, chunk })))
      this.#o.onBehind?.()
    }
    void this.#work()
  }

  /**
   * Call it when the last piece of this take was added. Resolves once there is nothing left to look at, with false if
   * some of it couldn't be. The person may come back into the same take, and then it is called again.
   */
  async finish(takeId: string): Promise<boolean> {
    const mine = [...this.#tracks].filter(([, track]) => track.takeId === takeId)
    await new Promise<void>((resolve) => {
      this.#finishing.push({ takeId, resolve })
      void this.#work()
    })
    for (const [trackId] of mine) this.#tracks.delete(trackId)
    return mine.every(([, track]) => !track.isPartial)
  }

  #next(): Job | undefined {
    const waiting = this.#waiting.shift()
    if (waiting) return waiting
    const at = this.#later.findIndex((job) => this.#finishing.some((f) => f.takeId === job.track.takeId))
    return at < 0 ? undefined : this.#later.splice(at, 1)[0]
  }

  async #work(): Promise<void> {
    if (this.#current) return
    while ((this.#current = this.#next())) {
      const { track } = this.#current
      await this.#check(this.#current).catch((error) => {
        console.error(error)
        track.isPartial = true
        track.timeouts++
      })
    }
    for (const { resolve } of this.#finishing.splice(0)) resolve()
  }

  async #check({ track, chunk, bytes }: Job): Promise<void> {
    if (track.timeouts >= MAX_TIMEOUTS) return
    const { trackId, seq, startMs, endMs } = chunk
    const saved = bytes ?? (await withTimeout(this.#o.read(trackId, seq), OPEN_TIMEOUT_MS))
    // It was sent and then deleted to make room. Nobody can look at it here any more.
    if (!saved) {
      track.isPartial = true
      return
    }
    const windows = track.header && (await withTimeout((this.#o.open ?? openPiece)(track.header, saved), OPEN_TIMEOUT_MS))
    track.judge.add({ startMs, endMs, windows })
    const { found } = track.judge
    const text = JSON.stringify(found)
    if (text === track.told) return
    track.told = text
    this.#o.onFound(track.takeId, trackId, found)
  }
}
