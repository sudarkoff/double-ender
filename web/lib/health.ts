export interface Score {
  kind: string
  /** RealtimeKit's, from 0 to 10. */
  score: number
  lossPercent: number
}

const HOLD_AFTER_MS = 5000
const RELEASE_AFTER_MS = 10_000
const SILENT_MS = 15_000

/** Decides when the video uploads have to make room for the call. */
export class CallHealth {
  readonly #onHold: (hold: boolean) => void
  readonly #bad = new Set<string>()
  #wasBad = false
  /** When it last turned from good to bad or back. */
  #sinceMs = 0
  #lastMs = 0
  #held = false

  constructor(onHold: (hold: boolean) => void) {
    this.#onHold = onHold
  }

  add({ kind, score, lossPercent }: Score, nowMs: number): void {
    this.#lastMs = nowMs
    if (score < 5 || lossPercent > 5) this.#bad.add(kind)
    else this.#bad.delete(kind)
    const isBad = this.#bad.size > 0
    if (isBad !== this.#wasBad) this.#sinceMs = nowMs
    this.#wasBad = isBad
    if (nowMs - this.#sinceMs >= (isBad ? HOLD_AFTER_MS : RELEASE_AFTER_MS)) this.#hold(isBad)
  }

  /** Without news nothing may stay on hold. */
  tick(nowMs: number): void {
    if (nowMs - this.#lastMs >= SILENT_MS) this.reset()
  }

  reset(): void {
    this.#bad.clear()
    this.#wasBad = false
    this.#hold(false)
  }

  #hold(hold: boolean): void {
    if (hold === this.#held) return
    this.#held = hold
    this.#onHold(hold)
  }
}
