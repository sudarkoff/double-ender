import type { Other } from './live.ts'

const TICK_MS = 100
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

/** Listens to the guests and calls back when another one is large. It only listens, and their sound is played elsewhere. */
export function watchSpeaker(guests: () => Other[], onChange: (id: string | undefined) => void): () => void {
  const context = new AudioContext()
  const ears = new Map<string, { track: MediaStreamTrack; source: MediaStreamAudioSourceNode; analyser: AnalyserNode }>()
  const samples = new Float32Array(4096)
  const speaker = new Speaker()
  const listen = (id: string, track: MediaStreamTrack) => {
    const ear = ears.get(id)
    if (ear?.track === track) return ear
    ear?.source.disconnect()
    const source = context.createMediaStreamSource(new MediaStream([track]))
    const analyser = new AnalyserNode(context, { fftSize: samples.length })
    source.connect(analyser)
    const made = { track, source, analyser }
    ears.set(id, made)
    return made
  }
  const tick = () => {
    // Chrome keeps it paused until the person has clicked something.
    if (context.state === 'suspended') void context.resume()
    const levels = new Map<string, number>()
    for (const { id, audio } of guests()) {
      let db = -120
      if (audio) {
        listen(id, audio).analyser.getFloatTimeDomainData(samples)
        db = 10 * Math.log10(Math.max(samples.reduce((sum, s) => sum + s * s, 0) / samples.length, 1e-12))
      }
      levels.set(id, db)
    }
    for (const [id, ear] of ears) {
      if (levels.has(id)) continue
      ear.source.disconnect()
      ears.delete(id)
    }
    const before = speaker.id
    speaker.hear(levels)
    if (speaker.id !== before) onChange(speaker.id)
  }
  const timer = setInterval(tick, TICK_MS)
  return () => {
    clearInterval(timer)
    void context.close()
  }
}
