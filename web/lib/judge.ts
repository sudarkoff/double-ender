import { type Found, MAX_FOUND, SOUND_KINDS } from '../../src/shared/protocol.ts'
import type { Window } from './sound.ts'

/** How loud it was on this computer at one moment, in dB, heard live and not from the file. */
export interface Live {
  atMs: number
  mine: number
  /** The loudest of the other people in the call, or 0 when they can't be heard here and may be talking. */
  others: number
}

export interface Piece {
  startMs: number
  endMs: number
  /** Undefined if it couldn't be opened. */
  windows: Window[] | undefined
}

const WINDOW_MS = 100
/** A shorter piece, the last one of a take, may hold too little to open. */
const SHORT_MS = 1000
const SILENT_DB = -75
const LIVE_DB = -50
/** So many samples in a window, of 4800, are more than a peak that just touches the limit. */
const MIN_OVER = 24
const MIN_DISTORTED = 3
const SERIOUS_DISTORTED = 10
const SERIOUS_MS = 3000
const QUIET_DB = -45
/** 30 seconds of talking, without the pauses. */
const TALK_WINDOWS = 300
const QUIET_SHARE = 0.8
const ROOM_WINDOWS = 600
const ABOVE_ROOM_DB = 12
const LEAST_TALK_DB = -65
/** Without headphones, a microphone also hears the others. */
const OTHERS_DB = -45
const OTHERS_MS = 500
const GAP_MS = 10_000

interface Hit {
  startMs: number
  endMs: number
  /** In windows. */
  amount: number
}

/** Decides what is wrong with one track, from its pieces. They can come late, but `quiet` needs them in order. */
export class SoundJudge {
  readonly #live: (fromMs: number, toMs: number) => Live[]
  readonly #hits: Record<(typeof SOUND_KINDS)[number], Hit[]> = { unreadable: [], silent: [], distorted: [], quiet: [] }
  #lastMs = -Infinity
  /** How loud each window of the last minute was. */
  #room: number[] = []
  #talk: { atMs: number; db: number }[] = []

  constructor(live: (fromMs: number, toMs: number) => Live[]) {
    this.#live = live
  }

  add(piece: Piece): void {
    const { startMs, endMs, windows } = piece
    const ms = endMs - startMs
    const all = { startMs, endMs, amount: ms / WINDOW_MS }
    const isInOrder = startMs >= this.#lastMs
    this.#lastMs = Math.max(this.#lastMs, endMs)
    if (!windows || windows.length * WINDOW_MS < ms / 2) {
      if (ms >= SHORT_MS) this.#hits.unreadable.push(all)
      if (!windows) return
    }
    if (this.#isSilent(piece, windows)) this.#hits.silent.push(all)
    windows.forEach(({ over }, i) => {
      if (over >= MIN_OVER) this.#hits.distorted.push({ startMs: startMs + i * WINDOW_MS, endMs: startMs + (i + 1) * WINDOW_MS, amount: 1 })
    })
    if (isInOrder) this.#listen(startMs, windows)
    if (isInOrder && this.#isQuiet()) this.#hits.quiet.push({ ...all, startMs: this.#hits.quiet.length > 0 ? startMs : this.#talk[0]!.atMs })
  }

  #isSilent({ startMs, endMs }: Piece, windows: Window[]): boolean {
    if (windows.length === 0 || windows.some((w) => w.db > SILENT_DB)) return false
    // The edges may belong to the pieces next to it.
    const live = this.#live(startMs + 300, endMs - 300)
    const loud = live.filter((l) => l.mine > LIVE_DB).length
    return loud >= 3 && loud >= live.length / 10
  }

  /** Collects how loud this person talks, leaving out what may be somebody else. */
  #listen(startMs: number, windows: Window[]): void {
    const live = this.#live(startMs - OTHERS_MS, startMs + windows.length * WINDOW_MS + OTHERS_MS)
    this.#room = [...this.#room, ...windows.map((w) => w.db)].slice(-ROOM_WINDOWS)
    const quietest = [...this.#room].sort((a, b) => a - b)[Math.floor(this.#room.length / 10)] ?? 0
    windows.forEach(({ db }, i) => {
      const atMs = startMs + i * WINDOW_MS
      if (db < Math.max(LEAST_TALK_DB, quietest + ABOVE_ROOM_DB)) return
      const near = live.filter((l) => Math.abs(l.atMs - atMs) <= OTHERS_MS)
      if (near.length > 0 && near.every((l) => l.others < OTHERS_DB)) this.#talk.push({ atMs, db })
    })
    this.#talk = this.#talk.slice(-TALK_WINDOWS)
  }

  #isQuiet(): boolean {
    return this.#talk.length === TALK_WINDOWS && this.#talk.filter((t) => t.db < QUIET_DB).length >= TALK_WINDOWS * QUIET_SHARE
  }

  /** Everything worth telling so far. */
  get found(): Found[] {
    return SOUND_KINDS.flatMap((kind) =>
      merge(this.#hits[kind])
        .filter((m) => kind !== 'distorted' || m.amount >= MIN_DISTORTED)
        .map(({ startMs, endMs, amount }) => ({
          amount,
          found: {
            kind,
            startMs: Math.round(startMs),
            endMs: Math.round(endMs),
            // Distortion comes and goes within a word, and nobody hears it as tenths of a second.
            seconds: Math.max(1, Math.round((kind === 'distorted' ? endMs - startMs : amount * WINDOW_MS) / 1000)),
            isOpen: this.#lastMs - endMs <= GAP_MS,
            isSerious: kind !== 'distorted' || (amount >= SERIOUS_DISTORTED && endMs - startMs > SERIOUS_MS),
          },
        }))
        // With too many, the one that goes on now and the worst ones matter.
        .sort((a, b) => rank(b.found) - rank(a.found) || b.amount - a.amount)
        .slice(0, MAX_FOUND)
        .map((m) => m.found)
        .sort((a, b) => a.startMs - b.startMs),
    )
  }
}

const rank = (f: Found) => (f.isSerious ? 2 : 0) + (f.isSerious && f.isOpen ? 1 : 0)

function merge(hits: Hit[]): Hit[] {
  const merged: Hit[] = []
  for (const hit of [...hits].sort((a, b) => a.startMs - b.startMs)) {
    const last = merged.at(-1)
    if (!last || hit.startMs - last.endMs > GAP_MS) merged.push({ ...hit })
    else {
      last.endMs = Math.max(last.endMs, hit.endMs)
      last.amount += hit.amount
    }
  }
  return merged
}
