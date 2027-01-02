import { withTimeout } from '../../src/recorder/timeout.ts'
import type { ChunkMeta, TrackRecord } from '../../src/recorder/types.ts'
import type { Found } from '../../src/shared/protocol.ts'
import type { Look } from './look.ts'
import { PictureJudge } from './picture-judge.ts'

/** With more on its way, a piece is passed over. The next one shows the same camera. */
const MAX_WAITING = 1
/** The worker must be stuck, and every piece that is sent to it takes up memory that the recording needs. */
const STUCK = 6
/** When the computer struggles, only one of so many is looked at. */
const SELDOM = 4
const TIMEOUT_MS = 10_000

export interface Question {
  id: number
  trackId: string
  /** Missing when the track is over. */
  bytes?: ArrayBuffer
  isLooking?: boolean
}

export interface Answer {
  id: number
  look?: Look | undefined
}

/** The part of a worker that is used here. */
export interface Helper {
  onmessage: ((event: MessageEvent<Answer>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
  postMessage(question: Question): void
  terminate(): void
}

interface Options {
  /** Called with everything found so far in a track, whenever that changes. */
  onFound(takeId: string, trackId: string, found: Found[]): void
  isStruggling(): boolean
  /** Undefined where the browser can't do it. */
  open?: () => Helper | undefined
}

interface Track {
  takeId: string
  judge: PictureJudge
  told: string
}

const openWorker = (): Helper | undefined =>
  'VideoDecoder' in globalThis ? new Worker(new URL('./eyes.worker.ts', import.meta.url), { type: 'module' }) : undefined

/** Looks at one picture of every saved piece of video, in a worker. Without it, everything else goes on. */
export class Eyes {
  readonly #o: Options
  readonly #tracks = new Map<string, Track>()
  readonly #waiting = new Map<number, { trackId: string; chunk: ChunkMeta }>()
  #helper: Helper | undefined
  #isBroken = false
  #nextId = 0
  #sinceLast = 0
  #finishing: { trackIds: string[]; resolve: () => void }[] = []

  constructor(options: Options) {
    this.#o = options
  }

  add({ trackId, takeId }: TrackRecord, chunk: ChunkMeta, bytes: ArrayBuffer): void {
    if (this.#isBroken) return
    if (this.#waiting.size >= STUCK) return this.#break('Nobody looks at the pictures any more')
    try {
      this.#helper ??= this.#open()
      if (!this.#helper) return
      if (!this.#tracks.has(trackId)) this.#tracks.set(trackId, { takeId, judge: new PictureJudge(), told: '[]' })
      const isLooking = this.#waiting.size <= MAX_WAITING && (!this.#o.isStruggling() || this.#sinceLast >= SELDOM - 1)
      this.#sinceLast = isLooking ? 0 : this.#sinceLast + 1
      const id = this.#nextId++
      this.#waiting.set(id, { trackId, chunk })
      this.#helper.postMessage({ id, trackId, bytes, isLooking })
    } catch (error) {
      this.#break(error)
    }
  }

  /** Call it when the last piece of this take was added. Resolves once everything was looked at, or takes too long. */
  async finish(takeId: string): Promise<void> {
    // The person may come back into the same take while this waits.
    const trackIds = [...this.#tracks].filter(([, track]) => track.takeId === takeId).map(([trackId]) => trackId)
    if (this.#isWaiting(trackIds)) {
      await withTimeout(new Promise<void>((resolve) => this.#finishing.push({ trackIds, resolve })), TIMEOUT_MS).catch((error) => this.#break(error))
    }
    for (const trackId of trackIds) {
      this.#tracks.delete(trackId)
      this.#helper?.postMessage({ id: -1, trackId })
    }
  }

  #isWaiting(trackIds: string[]): boolean {
    return [...this.#waiting.values()].some((w) => trackIds.includes(w.trackId))
  }

  #open(): Helper | undefined {
    const helper = (this.#o.open ?? openWorker)()
    if (!helper) {
      this.#isBroken = true
      return undefined
    }
    helper.onmessage = ({ data }) => this.#onAnswer(data)
    helper.onerror = (event) => this.#break(event.message)
    return helper
  }

  /** Nobody looks at pictures any more on this page. */
  #break(error: unknown): void {
    console.warn(error)
    this.#isBroken = true
    this.#helper?.terminate()
    this.#helper = undefined
    this.#waiting.clear()
    this.#settle()
  }

  #onAnswer({ id, look }: Answer): void {
    const asked = this.#waiting.get(id)
    this.#waiting.delete(id)
    const track = asked && this.#tracks.get(asked.trackId)
    if (track && look) {
      track.judge.add(asked.chunk.startMs, asked.chunk.endMs, look)
      const { found } = track.judge
      const text = JSON.stringify(found)
      if (text !== track.told) {
        track.told = text
        this.#o.onFound(track.takeId, asked.trackId, found)
      }
    }
    this.#settle()
  }

  #settle(): void {
    for (const f of this.#finishing.splice(0)) {
      if (this.#isWaiting(f.trackIds)) this.#finishing.push(f)
      else f.resolve()
    }
  }
}
