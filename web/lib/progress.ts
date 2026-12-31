const WINDOW_MS = 60_000
const MIN_WINDOW_MS = 5000

/** Estimates how long the uploads still take, from the speed of the last minute. */
export class TimeLeft {
  #samples: { atMs: number; left: number }[] = []

  add(atMs: number, left: number): void {
    this.#samples.push({ atMs, left })
    this.#samples = this.#samples.filter((s) => s.atMs >= atMs - WINDOW_MS)
  }

  /** Rounded up, or null while it can't be told. */
  minutes(): number | null {
    const first = this.#samples[0]
    const last = this.#samples.at(-1)
    if (!first || !last) return null
    if (last.left === 0) return 0
    const ms = last.atMs - first.atMs
    const sent = first.left - last.left
    if (ms < MIN_WINDOW_MS || sent <= 0) return null
    return Math.ceil((last.left * ms) / sent / 60_000)
  }
}

const LONG_MS = 5 * 60_000
/** A tab in the background is woken once a minute. Anything longer was sleep. */
const SLEPT_MS = 90_000

/** Tells when uploads have made no progress for 5 minutes. */
export class Standstill {
  #last = { atMs: 0, left: 0 }
  #sinceMs = 0

  add(atMs: number, left: number): void {
    if (left === 0 || left < this.#last.left || this.#last.left === 0 || atMs - this.#last.atMs > SLEPT_MS) this.#sinceMs = atMs
    this.#last = { atMs, left }
  }

  get isLong(): boolean {
    return this.#last.left > 0 && this.#last.atMs - this.#sinceMs >= LONG_MS
  }
}

/** 24:16, or 1:01:01 from an hour on. */
export function clockText(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const two = (n: number) => String(n).padStart(2, '0')
  const [hours, minutes, seconds] = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60]
  return hours ? `${hours}:${two(minutes)}:${two(seconds)}` : `${minutes}:${two(seconds)}`
}
