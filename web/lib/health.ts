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
  /** The last score of each kind. */
  readonly #last = new Map<string, { isBad: boolean; atMs: number }>()
  #wasBad = false
  /** When it last turned from good to bad or back. */
  #sinceMs = 0
  #held = false

  constructor(onHold: (hold: boolean) => void) {
    this.#onHold = onHold
  }

  add({ kind, score, lossPercent }: Score, nowMs: number): void {
    this.tick(nowMs)
    this.#last.set(kind, { isBad: score < 5 || lossPercent > 5, atMs: nowMs })
    const isBad = this.#isBad
    if (isBad !== this.#wasBad) this.#sinceMs = nowMs
    this.#wasBad = isBad
    if (nowMs - this.#sinceMs >= (isBad ? HOLD_AFTER_MS : RELEASE_AFTER_MS)) this.#hold(isBad)
  }

  /** Without news nothing may stay on hold. */
  tick(nowMs: number): void {
    for (const [kind, { atMs }] of this.#last) if (nowMs - atMs >= SILENT_MS) this.#last.delete(kind)
    if (this.#last.size === 0 || (this.#wasBad && !this.#isBad)) this.#settle()
  }

  reset(): void {
    this.#last.clear()
    this.#settle()
  }

  get #isBad(): boolean {
    return [...this.#last.values()].some((s) => s.isBad)
  }

  #settle(): void {
    this.#wasBad = false
    this.#hold(false)
  }

  #hold(hold: boolean): void {
    if (hold === this.#held) return
    this.#held = hold
    this.#onHold(hold)
  }
}
