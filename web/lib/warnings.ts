import type { Found, Moment, Person } from '../../src/shared/protocol.ts'

const QUIET_MS = 5 * 60_000
/** Something the host can do something about now. */
export type Warning = Pick<Moment, 'participantId' | 'isOpen' | 'isSerious' | 'isFine'> & { kind: Found['kind'] | 'struggling' }

/** What spoils the most comes first. */
const ORDER: Warning['kind'][] = ['unreadable', 'silent', 'distorted', 'quiet', 'struggling']

/** Nothing of it can be used, so it can't wait until another warning was read. */
const isLost = ({ kind }: Pick<Warning, 'kind'>) => kind === 'unreadable' || kind === 'silent'

const keyOf = (m: Warning) => `${m.participantId} ${m.kind}`

/** The people whose recording suffers because their computer can't keep up. */
export const struggling = (people: Person[]): Warning[] =>
  people.filter((p) => p.trouble === 'struggling').map((p) => ({ participantId: p.id, kind: 'struggling', isOpen: true, isSerious: true, isFine: false }))

/** Picks the one problem that interrupts the host now. */
export class Warnings {
  /** When each was last shown, or closed. */
  readonly #shown = new Map<string, number>()
  #current: string | undefined

  pick(found: Warning[], nowMs: number): Warning | undefined {
    const open = found.filter((m) => m.isSerious && m.isOpen && !m.isFine).sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))
    const current = open.find((m) => keyOf(m) === this.#current)
    const isWorse = (m: Warning) => !current || (isLost(m) && !isLost(current)) || (current.kind === 'struggling' && m.kind !== 'struggling')
    const isWaiting = (m: Warning) => nowMs - (this.#shown.get(keyOf(m)) ?? -Infinity) >= QUIET_MS
    const moment = open.find((m) => isWorse(m) && isWaiting(m)) ?? current
    this.#current = moment && keyOf(moment)
    if (this.#current) this.#shown.set(this.#current, nowMs)
    return moment
  }

  /** The host has read it. */
  close(): void {
    this.#current = undefined
  }
}

export function warningText({ kind }: Pick<Warning, 'kind'>, { name, role }: Pick<Person, 'name' | 'role'>): string {
  const isMe = role === 'host'
  const whose = isMe ? 'Your' : `${name}’s`
  switch (kind) {
    case 'unreadable':
      return `Part of ${isMe ? 'your' : whose} sound was saved badly. Stop and record a new take.`
    case 'silent':
      return `${whose} sound isn’t being saved, though the microphone works. Stop and record a new take.`
    case 'distorted':
      return `${whose} microphone is distorting. ${isMe ? 'Move' : 'Ask them to move'} back a little.`
    case 'struggling':
      return `${whose} computer is struggling. ${isMe ? 'Close' : 'Ask them to close'} other apps or plug in the charger.`
    case 'quiet':
      return `${whose} microphone is far too quiet. ${isMe ? 'Move' : 'Ask them to move'} closer to it.`
  }
}
