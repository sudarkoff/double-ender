import type { Clock, ClockCheck } from './types.ts'

const SLEEP_MS = 2000

/**
 * This computer's time, steady while the page runs. Some systems pause
 * performance.now() during sleep, so a large jump of the wall clock moves it on.
 */
export function localClock(mono = () => performance.now(), wall = () => Date.now()): Clock {
  let offset = wall() - mono()
  return () => {
    const behind = wall() - (offset + mono())
    if (behind > SLEEP_MS) offset += behind
    return offset + mono()
  }
}

const SAMPLES = 10

/** The server's time, worked out from pings. The quickest of the last ten round trips is the most exact. */
export class ServerClock {
  readonly local: Clock
  /** Resolves after the first ping has come back. */
  readonly synced: Promise<void>
  readonly #samples: ClockCheck[] = []
  #check: ClockCheck | null = null
  #resolve = () => {}

  constructor(local: Clock = localClock()) {
    this.local = local
    this.synced = new Promise((resolve) => (this.#resolve = resolve))
  }

  /** `sentAt` and `receivedAt` are local times. */
  sample(sentAt: number, serverMs: number, receivedAt: number): void {
    this.#samples.push({ offsetMs: serverMs - (sentAt + receivedAt) / 2, roundTripMs: receivedAt - sentAt })
    if (this.#samples.length > SAMPLES) this.#samples.shift()
    this.#check = this.#samples.reduce((best, s) => (s.roundTripMs < best.roundTripMs ? s : best))
    this.#resolve()
  }

  get check(): ClockCheck | null {
    return this.#check
  }

  now(): number {
    return this.local() + (this.#check?.offsetMs ?? 0)
  }
}
