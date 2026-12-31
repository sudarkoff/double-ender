import type { Clock } from './types.ts'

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
