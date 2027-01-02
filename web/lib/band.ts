import type { Moment, Person, SessionState, Trouble } from '../../src/shared/protocol.ts'
import { isLost } from './warnings.ts'
import { joinNames, lengthText, missingText } from './describe.ts'

export interface Band {
  tone: 'good' | 'wait' | 'bad' | 'busy'
  title: string
  text: string
  moments: Moment[]
}

/** With any of these, part of the recording is gone. With the others it is only late. */
const LOST: (Trouble | null)[] = ['interrupted', 'stall', 'cam-dropped', 'refused', 'conflict', 'read-failed']

/**
 * What the host needs to know about the last take before anybody leaves. `minutesLeft` is for someone's upload.
 * `isLate` when a computer has had long enough to check what it recorded.
 */
export function bandFor(state: SessionState, minutesLeft: (person: Person) => number | null, isLate = false): Band | undefined {
  const last = state.takes.at(-1)
  if (!last || state.take) return undefined
  const take = `Take ${state.takes.length}`
  const guests = state.people.filter((p) => p.role === 'guest' && p.link !== null && p.joined)
  const they = guests.length === 1 ? guests[0]!.name : 'anyone'
  const before = guests.length > 0 ? ` before ${they} ${guests.length === 1 ? 'goes' : 'leaves'}` : ''
  const stay = guests.length > 0 ? 'Stay on the call' : 'Check this take'

  const open = (state.moments ?? []).filter((m) => !m.isFine)
  const moments = open.filter((m) => m.takeId === last.id)
  if (moments.length > 0) return { tone: 'bad', title: stay, text: `${moments.some(isLost) ? 'Record that part again' : moments.some(canPlay) ? 'Listen to this' : 'Check this'}${before}.`, moments }
  const broken = state.people.filter((p) => p.cutOff || (!p.done && LOST.includes(p.trouble)))
  if (last.status === 'partial' || broken.length > 0) {
    const whose = broken.map((p) => (p.role === 'host' ? 'your' : `${p.name}’s`))
    const what = last.missingSeconds > 0 ? `${take} is missing ${missingText(last.missingSeconds)}`
      : broken.length > 0 ? `Part of ${joinNames(whose)} recording is missing from ${take.toLowerCase()}`
      : `A camera or microphone stopped before ${take.toLowerCase()} was over`
    return { tone: 'bad', title: stay, text: `${what}. Record that part again${before}.`, moments }
  }
  const unchecked = state.people.filter((p) => p.checked === false)
  if (!isLate && unchecked.some((p) => p.connected)) return { tone: 'busy', title: `Checking ${take.toLowerCase()}`, text: 'This takes a moment.', moments }

  const unfinished = state.people.filter((p) => !p.done)
  const lost = unfinished.filter((p) => !p.connected)
  if (lost.length > 0) {
    const text = lost.every((p) => p.role === 'guest' && p.link === null)
      ? 'You removed them while part of the recording was still on their computer. It can only arrive while their page is open.'
      : 'Part of the recording is still on their computer. Ask them to open their link again, in the same browser.'
    return { tone: 'wait', title: `Waiting for ${joinNames(lost.map((p) => p.name))}`, text, moments }
  }

  // What isn't perfect, but is no reason to stay.
  const earlier = state.takes.slice(0, -1).flatMap((t, i) => (t.status === 'partial' || open.some((m) => m.takeId === t.id) ? [`take ${i + 1}`] : []))
  const notes = [
    earlier.length > 0 && `There is still a problem in ${joinNames(earlier)}.`,
    unchecked.length > 0 && `Nobody has checked ${joinNames(unchecked.map((p) => (p.role === 'host' ? 'your' : `${p.name}’s`)))} sound.`,
  ]
  const say = (...parts: (string | false)[]) => parts.filter(Boolean).join(' ')
  if (unfinished.length > 0 || last.status === 'waiting') {
    const isGood = earlier.length > 0 ? `${take} is good.` : 'The recording is good.'
    const title = guests.length > 0 ? 'You can say goodbye' : isGood.slice(0, -1)
    return { tone: 'wait', title, text: say(guests.length > 0 && unchecked.length === 0 && isGood, ...notes, keepOpen(unfinished, minutesLeft)), moments }
  }
  const title = earlier.length > 0 ? `You have all of ${take.toLowerCase()}` : 'You have everything'
  return { tone: 'good', title, text: say(`${take} is ${lengthText(last.durationMs)} long.`, ...notes, guests.length > 0 && 'You can say goodbye.'), moments }
}

/** Who can't close their page yet, and for how long. */
function keepOpen(people: Person[], minutesLeft: (person: Person) => number | null): string {
  const minutes = people.map(minutesLeft)
  const most = Math.max(1, ...minutes.map(Number))
  const howLong = people.length === 0 || minutes.includes(null) ? 'until the upload is done' : `for about ${most === 1 ? 'a minute' : `${most} minutes`}`
  const guests = people.filter((p) => p.role === 'guest').map((p) => p.name)
  const isMine = guests.length < people.length
  if (guests.length === 0) return `Keep this page open ${howLong}.`
  if (guests.length === 1 && !isMine) return `${guests[0]} has to keep their page open ${howLong}.`
  return `${joinNames([...(isMine ? ['You'] : []), ...guests])} have to keep ${isMine ? 'your' : 'their'} pages open ${howLong}.`
}

/** What is wrong at one moment, next to its time. */
export function momentText({ kind, seconds }: Moment, { name, role }: Pick<Person, 'name' | 'role'>): string {
  const whose = role === 'host' ? 'Your' : `${name}’s`
  const howLong = lengthText(seconds * 1000)
  switch (kind) {
    case 'unreadable':
      return `${whose} recorded sound can’t be opened for ${howLong}`
    case 'silent':
      return `${whose} recorded sound is silent for ${howLong}`
    case 'distorted':
      return `${whose} recorded sound is distorted for ${howLong}`
    case 'quiet':
      return `${whose} recorded sound is far too quiet for ${howLong}`
    case 'black':
      return `${whose} recorded picture is black for ${howLong}`
    case 'frozen':
      return `${whose} recorded picture is frozen for ${howLong}`
    case 'blurred':
      return `${whose} recorded picture is out of focus for ${howLong}`
    case 'dark':
      return `${whose} recorded picture is much darker than at the start for ${howLong}`
    default:
      // Their page may be newer than this one.
      return `Something is wrong with ${whose === 'Your' ? 'your' : whose} recording. Reload this page to read what it is`
  }
}

/** Whether there is anything to hear. */
export const canPlay = ({ kind }: Moment) => kind === 'distorted' || kind === 'quiet'
