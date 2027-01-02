import { listen } from './ears.ts'
import type { Other } from './live.ts'

/** So long someone has to talk before they are large. A laugh or an "mm-hm" is shorter. */
const TURN_TICKS = 12
/** Talking is this much louder than the quietest that their microphone was lately. */
const ABOVE_ROOM_DB = 12
const LEAST_DB = -50
const ROOM_TICKS = 50

/** Decides which guest is large: the last one who talked for a while. */
export class Speaker {
  id: string | undefined
  readonly #guests = new Map<string, { recent: number[]; turn: number }>()

  /** Takes how loud each guest is now, in dB. Call it ten times a second. */
  hear(levels: ReadonlyMap<string, number>): void {
    for (const id of this.#guests.keys()) if (!levels.has(id)) this.#guests.delete(id)
    let loudest: { id: string; db: number } | undefined
    for (const [id, db] of levels) {
      const guest = this.#guests.get(id) ?? { recent: [], turn: 0 }
      this.#guests.set(id, guest)
      guest.recent.push(db)
      if (guest.recent.length > ROOM_TICKS) guest.recent.shift()
      const isTalking = db > Math.max(LEAST_DB, Math.min(...guest.recent) + ABOVE_ROOM_DB)
      if (isTalking && db > (loudest?.db ?? -Infinity)) loudest = { id, db }
    }
    // A pause only takes off as much as it lasts, so that the gaps between words don't matter and short sounds don't add up.
    for (const [id, guest] of this.#guests) guest.turn = id === loudest?.id ? guest.turn + 1 : Math.max(0, guest.turn - 1)
    if (loudest && this.#guests.get(loudest.id)!.turn >= TURN_TICKS) {
      this.id = loudest.id
      for (const guest of this.#guests.values()) guest.turn = 0
    }
    if (this.id === undefined || !levels.has(this.id)) this.id = levels.keys().next().value
  }
}

/** Listens to the guests and calls back when another one is large. */
export function watchSpeaker(guests: () => Other[], onChange: (id: string | undefined) => void): () => void {
  const speaker = new Speaker()
  return listen((ears) => {
    const before = speaker.id
    void ears.isOn
    speaker.hear(ears.levels(guests().map((g) => [g.id, g.audio])))
    if (speaker.id !== before) onChange(speaker.id)
  })
}
