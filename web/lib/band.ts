import type { Moment, Person, SessionState } from '../../src/shared/protocol.ts'
import { joinNames, lengthText, missingText } from './describe.ts'

export interface Band {
  tone: 'good' | 'wait' | 'bad' | 'busy'
  title: string
  text: string
  moments: Moment[]
}

/** What the host needs to know about the last take before anybody leaves. `minutesLeft` is for someone's upload. */
export function bandFor(state: SessionState, minutesLeft: (person: Person) => number | null): Band | undefined {
  const last = state.takes.at(-1)
  if (!last || state.take) return undefined
  const take = `Take ${state.takes.length}`
  const guests = state.people.filter((p) => p.role === 'guest' && p.link !== null && p.joined)
  const they = guests.length === 1 ? guests[0]!.name : 'anyone'
  const before = guests.length > 0 ? ` before ${they} ${guests.length === 1 ? 'goes' : 'leaves'}` : ''
  const stay = guests.length > 0 ? 'Stay on the call' : 'Check this take'

  const moments = state.moments.filter((m) => !m.isFine)
  if (moments.length > 0) return { tone: 'bad', title: stay, text: `${moments.some(canPlay) ? 'Listen to this' : 'Record that part again'}${before}.`, moments }
  if (last.status === 'partial') {
    const what = last.missingSeconds > 0 ? `${take} is missing ${missingText(last.missingSeconds)}` : `A camera or microphone stopped before ${take.toLowerCase()} was over`
    return { tone: 'bad', title: stay, text: `${what}. Record that part again${before}.`, moments }
  }
  if (state.people.some((p) => p.connected && !p.checked)) return { tone: 'busy', title: `Checking ${take.toLowerCase()}`, text: 'This takes a moment.', moments }
  const unfinished = state.people.filter((p) => !p.done)
  const lost = unfinished.filter((p) => !p.connected && p.link !== null)
  if (lost.length > 0)
    return { tone: 'wait', title: `Waiting for ${joinNames(lost.map((p) => p.name))}`, text: 'Part of the recording is still on their computer. Ask them to open their link again, in the same browser.', moments }
  if (unfinished.length > 0 || last.status === 'waiting') {
    const title = guests.length > 0 ? 'You can say goodbye' : 'The recording is good'
    return { tone: 'wait', title, text: `${guests.length > 0 ? 'The recording is good. ' : ''}${keepOpen(unfinished, minutesLeft)}`, moments }
  }
  return { tone: 'good', title: 'You have everything', text: `${take} is ${lengthText(last.durationMs)} long.${guests.length > 0 ? ' You can say goodbye.' : ''}`, moments }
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
  }
}

/** Whether there is anything to hear. */
export const canPlay = ({ kind }: Moment) => kind === 'distorted' || kind === 'quiet'
