import type { Live } from './judge.ts'
import type { Other } from './live.ts'
import { toDb } from './sound.ts'

const TICK_MS = 100
/** Ten minutes, for what is still to be looked at from the take before. */
const MAX_OLD = 6000

/** Tells how loud tracks are. It only listens, and their sound is played elsewhere. */
export class Ears {
  readonly #context = new AudioContext()
  readonly #ears = new Map<string, { track: MediaStreamTrack; source: MediaStreamAudioSourceNode; analyser: AnalyserNode }>()
  readonly #samples = new Float32Array(4096)

  /** False while the browser keeps it paused, until the person has clicked something. */
  get isOn(): boolean {
    if (this.#context.state !== 'running') void this.#context.resume().catch(() => {})
    return this.#context.state === 'running'
  }

  /** How loud each of these is now, in dB. */
  levels(tracks: Iterable<readonly [id: string, track: MediaStreamTrack | null | undefined]>): Map<string, number> {
    const levels = new Map<string, number>()
    for (const [id, track] of tracks) {
      let db = -120
      if (track) {
        this.#listen(id, track).analyser.getFloatTimeDomainData(this.#samples)
        db = toDb(this.#samples.reduce((sum, s) => sum + s * s, 0) / this.#samples.length)
      }
      levels.set(id, db)
    }
    for (const [id, ear] of this.#ears) {
      if (levels.has(id)) continue
      ear.source.disconnect()
      this.#ears.delete(id)
    }
    return levels
  }

  #listen(id: string, track: MediaStreamTrack) {
    const ear = this.#ears.get(id)
    if (ear?.track === track) return ear
    ear?.source.disconnect()
    const source = this.#context.createMediaStreamSource(new MediaStream([track]))
    const analyser = new AnalyserNode(this.#context, { fftSize: this.#samples.length })
    source.connect(analyser)
    const made = { track, source, analyser }
    this.#ears.set(id, made)
    return made
  }

  close(): void {
    void this.#context.close()
  }
}

/** Calls back ten times a second. Returns a way to stop it. */
export function listen(onTick: (ears: Ears) => void): () => void {
  const ears = new Ears()
  const timer = setInterval(() => onTick(ears), TICK_MS)
  return () => {
    clearInterval(timer)
    ears.close()
  }
}

/** Remembers how loud everybody was during a take, to compare it with what was saved. */
export class LiveLevels {
  #levels: Live[] = []
  #stop: (() => void) | undefined

  /** `others` gives nothing when they can't be heard here, because people meet in another app. */
  start(now: () => number, mine: () => MediaStreamTrack | undefined, others: () => Iterable<Other> | undefined): void {
    this.stop()
    this.#levels = this.#levels.slice(-MAX_OLD)
    this.#stop = listen((ears) => {
      if (!ears.isOn) return
      const heard = others()
      const levels = ears.levels([['', mine()], ...[...(heard ?? [])].map((o) => [o.id, o.audio] as const)])
      const own = levels.get('')!
      levels.delete('')
      this.#levels.push({ atMs: now(), mine: own, others: heard ? Math.max(-120, ...levels.values()) : 0 })
    })
  }

  /** What was heard stays, for pieces that are looked at later. */
  stop(): void {
    this.#stop?.()
    this.#stop = undefined
  }

  between(fromMs: number, toMs: number): Live[] {
    // Nearly always it is about the last few seconds.
    let from = this.#levels.length
    while (from > 0 && this.#levels[from - 1]!.atMs >= fromMs) from--
    return this.#levels.slice(from).filter((l) => l.atMs <= toMs)
  }
}
