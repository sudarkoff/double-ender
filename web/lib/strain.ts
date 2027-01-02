const LOW_SHARE = 0.75
/** The recorder asks for no more, and a few faster seconds are no measure for the rest. */
const FULL_RATE = 30
const LOW_PIECES = 2
const CALM_MS = 60_000
/** So long the smaller picture gets to make a difference before the host hears of it. */
const TRY_MS = 20_000
const HARMED_PIECES = 3
const BUSY_MS = 30_000
/** A warning stays a little longer, so that it doesn't come and go. */
const STILL_BUSY_MS = 60_000
const GOOD_PIECES = 2

/** Tells when a computer can't keep up with a take, and what has to give way. */
export class Strain {
  /** The call's picture has to be small. */
  isSmall = false
  /** The recording suffers all the same, and the host should know. */
  isHarmed = false
  #best = 0
  #low = 0
  #good = 0
  #smallSinceMs = 0
  #times = 0
  #pressedAtMs = -Infinity
  #busyAtMs = -Infinity

  /** How many pictures a second the newest piece of video has. */
  addRate(perSecond: number, nowMs: number): void {
    this.#best = Math.min(FULL_RATE, Math.max(this.#best, perSecond))
    const isLow = perSecond < this.#best * LOW_SHARE
    this.#low = isLow ? this.#low + 1 : 0
    this.#good = isLow ? 0 : this.#good + 1
    if (this.#low >= LOW_PIECES) this.#press(nowMs)
    this.tick(nowMs)
  }

  /** Checks had to be put off. */
  fellBehind(nowMs: number): void {
    this.#busyAtMs = nowMs
    this.#press(nowMs)
  }

  /** The processor has a lot to do. That is no problem as long as everything gets done. */
  isBusy(nowMs: number): void {
    this.#busyAtMs = nowMs
  }

  tick(nowMs: number): void {
    if (this.isSmall && this.#times < 2 && nowMs - this.#pressedAtMs >= CALM_MS) this.isSmall = false
    if (this.#good >= GOOD_PIECES || nowMs - this.#busyAtMs > STILL_BUSY_MS) this.isHarmed = false
    else if (this.isSmall && this.#low >= HARMED_PIECES && nowMs - this.#smallSinceMs >= TRY_MS && nowMs - this.#busyAtMs <= BUSY_MS) this.isHarmed = true
  }

  #press(nowMs: number): void {
    this.#pressedAtMs = nowMs
    if (this.isSmall) return
    this.isSmall = true
    this.#smallSinceMs = nowMs
    this.#times++
  }
}

interface PressureObserver {
  observe(source: 'cpu', options: { sampleInterval: number }): Promise<void>
  disconnect(): void
}
type Make = new (callback: (records: { state: string }[]) => void) => PressureObserver

/** Calls back while the processor is at its limit, where the browser can tell. Returns a way to stop it. */
export function watchProcessor(onBusy: () => void): () => void {
  const { PressureObserver } = globalThis as { PressureObserver?: Make }
  if (!PressureObserver) return () => {}
  let isCritical = false
  const observer = new PressureObserver((records) => {
    isCritical = records.at(-1)?.state === 'critical'
    if (isCritical) onBusy()
  })
  observer.observe('cpu', { sampleInterval: 2000 }).catch(console.warn)
  // It only reports changes.
  const timer = setInterval(() => {
    if (isCritical) onBusy()
  }, 5000)
  return () => {
    clearInterval(timer)
    observer.disconnect()
  }
}
