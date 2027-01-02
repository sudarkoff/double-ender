import { type Found, MAX_FOUND, type PICTURE_KINDS } from '../../src/shared/protocol.ts'
import type { Look } from './look.ts'

type Kind = (typeof PICTURE_KINDS)[number]

const BLACK_LIGHT = 10
const BLACK_SPREAD = 4
/** Even a camera on an empty, still room differs by three times as much. */
const SAME = 0.13
/** The start of the take is the measure for the rest of it. */
const START_LOOKS = 8
const DARK_SHARE = 0.5
const FINE_SHARE = 1 / 3
const FOCUS_SHARE = 0.5
/** Someone may lean out of the picture, or hold something into it. */
const LASTING_MS = 24_000
const MIN_LOOKS: Record<Kind, number> = { black: 2, frozen: 3, blurred: 5, dark: 5 }
const MIN_MS: Record<Kind, number> = { black: 0, frozen: 0, blurred: LASTING_MS, dark: LASTING_MS }

interface Run {
  kind: Kind
  startMs: number
  endMs: number
  looks: number
}

const isStill = ({ change }: Look) => change !== undefined && change < SAME
const middleOf = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1]!

/** Decides what is wrong with one camera's picture, from one look at each piece. Some may be missing. */
export class PictureJudge {
  #start: Look[] = []
  #runs: Run[] = []
  /** A camera moves at some time. A logo or a slide in its place never does. */
  #hasMoved = false
  /** What is wrong with the newest picture. */
  #now: Run | undefined

  add(startMs: number, endMs: number, look: Look): void {
    const kind = this.#kindOf(look)
    if (look.change !== undefined && look.change >= SAME && kind !== 'black') this.#hasMoved = true
    if (!isStill(look) && kind !== 'black' && this.#start.length < START_LOOKS) this.#start.push(look)
    if (!kind) this.#now = undefined
    else if (this.#now?.kind === kind) Object.assign(this.#now, { endMs, looks: this.#now.looks + 1 })
    else this.#runs.push((this.#now = { kind, startMs, endMs, looks: 1 }))
    this.#runs = this.#runs.filter((r) => r === this.#now || isLong(r))
  }

  #kindOf(look: Look): Kind | undefined {
    if (look.light < BLACK_LIGHT && look.spread < BLACK_SPREAD) return 'black'
    if (isStill(look)) return this.#hasMoved ? 'frozen' : undefined
    if (this.#start.length < START_LOOKS) return undefined
    const usual = (of: (l: Look) => number) => middleOf(this.#start.map(of))
    const isSoft = (part: 'sharpest' | 'middle') =>
      look[part].fine < usual((l) => l[part].fine) * FINE_SHARE && look[part].share < usual((l) => l[part].share) * FOCUS_SHARE
    if (look.light < usual((l) => l.light) * DARK_SHARE) return 'dark'
    return isSoft('sharpest') && isSoft('middle') ? 'blurred' : undefined
  }

  /** Everything worth telling so far. */
  get found(): Found[] {
    const long = this.#runs.filter(isLong)
    return Object.values(Object.groupBy(long, (r) => r.kind)).flatMap((runs) =>
      [...runs]
        // With too many, the one that goes on now and the longest ones matter.
        .sort((a, b) => Number(b === this.#now) - Number(a === this.#now) || b.endMs - b.startMs - (a.endMs - a.startMs))
        .slice(0, MAX_FOUND)
        .sort((a, b) => a.startMs - b.startMs)
        .map((r) => ({
          kind: r.kind,
          startMs: Math.round(r.startMs),
          endMs: Math.round(r.endMs),
          seconds: Math.max(1, Math.round((r.endMs - r.startMs) / 1000)),
          isOpen: r === this.#now,
          isSerious: r.kind === 'black' || r.kind === 'frozen',
        })),
    )
  }
}

const isLong = (r: Run) => r.looks >= MIN_LOOKS[r.kind] && r.endMs - r.startMs >= MIN_MS[r.kind]
