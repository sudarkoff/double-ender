import type { Person, Picture, SessionState, Summary, TakeSummary, Trouble } from '../../src/shared/protocol.ts'
import { clockText } from './progress.ts'

export const TROUBLES: Record<Trouble, string> = {
  stall: 'No recording for 12 seconds. Stop and record a new take',
  interrupted: 'A camera or microphone stopped. Stop and record a new take',
  'disk-full': 'The disk is full. The recording goes on, but keep this take short',
  'write-failed': 'The disk isn’t saving. The recording goes on, but keep this take short',
  'read-failed': 'Part of the recording can’t be read from disk',
  'cam-dropped': 'Memory is full, so the picture stopped. Sound goes on',
  conflict: 'Part of the recording was refused by the server',
  refused: 'Part of the recording was refused by the server',
  'slow-camera': 'Your camera has slowed down. Reload this page to fix it',
  struggling: 'This computer is struggling. Close other apps or plug in the charger',
  auth: 'An earlier recording on this computer can’t be uploaded',
}

const percent = (p: Pick<Person, 'chunks' | 'stored'>) => (p.chunks ? Math.floor((100 * p.stored) / p.chunks) : 100)

/** What the host reads next to a person's name: what they are doing, and how their upload is going. */
export function describePerson(p: Person, state: SessionState): { what: string; upload: string } {
  const { take } = state
  const since = take && p.storedToMs ? p.storedToMs - take.startedAtMs : 0
  const upload = take ? (since > 0 ? `Uploaded to ${clockText(since)}` : '') : p.done ? '' : `${percent(p)}% uploaded`
  const what = () => {
    if (p.role === 'guest' && p.link === null) return 'Removed'
    if (!p.joined) return 'Hasn’t opened the link yet'
    if (!p.connected) return take && p.storedToMs ? 'Lost contact. Their computer goes on recording' : 'Not here'
    if (p.trouble === 'slow-camera' && p.role === 'guest') return `${p.name}’s camera has slowed down. Ask them to reload the page`
    if (p.trouble === 'struggling') return `${p.role === 'host' ? 'Your' : `${p.name}’s`} computer is struggling`
    // The server may be newer than this page, and know more.
    if (p.trouble) return TROUBLES[p.trouble] ?? 'Something is wrong. Reload this page to read what it is'
    if (!p.ready) return 'Setting up'
    if (take) return 'Sound and picture are being saved'
    return p.headphones ? 'Ready' : 'Ready, but without headphones, so expect some echo'
  }
  return { what: what(), upload }
}

/** What the host reads during a take: how it goes in one line, and what needs their attention. */
export function takeStatus(state: SessionState, nowMs: number): { line: string; problems: string[] } {
  const saved: string[] = []
  const others: string[] = []
  const problems: string[] = []
  const people = state.people.filter((p) => p.role === 'host' || p.link !== null)
  for (const p of people) {
    const { what, upload } = describePerson(p, state)
    const minutesBehind = upload && p.storedToMs ? Math.floor((nowMs - p.storedToMs) / 60_000) : 0
    // The host's own page tells them this one itself, with more detail.
    if (p.role === 'host' && p.trouble === 'slow-camera') continue
    // All of it is saved, and the host reads about it in a warning they can close.
    if (p.connected && p.ready && (!p.trouble || p.trouble === 'struggling')) {
      saved.push(p.name)
      if (minutesBehind > 0) others.push(`${p.name}’s upload is ${count(minutesBehind, 'minute')} behind and catches up later`)
    }
    else if (p.trouble) problems.push(what.startsWith(p.name) ? what : `${p.name}: ${what}`)
    else if (!p.connected && p.storedToMs) problems.push([`${p.name}: ${what}`, upload].filter(Boolean).join('. '))
    else others.push(`${p.name}: ${what}`)
  }
  const good = saved.length < people.length
    ? saved.length > 0 && `${joinNames(saved)} ${saved.length === 1 ? 'is' : 'are'} being saved`
    : saved.length === 1 ? 'Sound and picture are being saved' : 'Everyone is being saved'
  return { line: [good, ...others].filter(Boolean).join('. '), problems }
}

const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`
export const missingText = (seconds: number) => (seconds < 120 ? count(seconds, 'second') : count(Math.round(seconds / 60), 'minute'))

/** The badge in the list of sessions. */
export function describeSession(s: Summary): { text: string; tone: string } {
  if (s.takes.some((t) => t.status === 'waiting')) return { text: `Uploading ${percent(s)}%`, tone: 'uploading' }
  const missing = s.takes.reduce((sum, t) => sum + t.missingSeconds, 0)
  if (missing > 0) return { text: `Missing ${missingText(missing)}`, tone: 'missing' }
  if (s.takes.some((t) => t.status === 'partial')) return { text: 'Incomplete', tone: 'missing' }
  if (s.takes.length > 0) return { text: 'Complete', tone: 'done' }
  return { text: s.ended ? 'Nothing recorded' : 'Ready to record', tone: 'calm' }
}

export const joinNames = (names: string[]) => new Intl.ListFormat('en', { type: 'conjunction' }).format(names)

export function minutesText(minutes: number | null): string {
  if (minutes === null) return ''
  if (minutes < 60) return minutes <= 1 ? 'About a minute left' : `About ${minutes} minutes left`
  const hours = Math.round(minutes / 60)
  return hours === 1 ? 'About an hour left' : `About ${hours} hours left`
}

export type GuestScreen =
  | 'consent' | 'connecting' | 'setup' | 'waiting' | 'recording' | 'uploading' | 'save' | 'rest-elsewhere' | 'done' | 'over' | 'again' | 'elsewhere' | 'deleted' | 'bad-link'

export interface GuestView {
  member: boolean
  joined: boolean
  recording: boolean
  /** Uploads this computer still has to make. */
  pending: number
  /** Files that the server won't take in full, and that this person has or hasn't saved. */
  unsaved: number
  saved: number
  ended: boolean
  /** This page has seen the call end, so nothing may turn on by itself again. */
  wasOver: boolean
  /** Undefined until the first answer from the server. */
  me: Pick<Person, 'chunks' | 'done'> | undefined
  closed: 'taken-over' | 'deleted' | 'refused' | undefined
  /** Whether this page's link still lets people in. It is looked up once they were put out, and `ended` is then what it said. */
  link: 'works' | 'dead' | undefined
}

export function guestScreen(v: GuestView): GuestScreen {
  if (v.closed === 'deleted') return 'deleted'
  if (v.recording) return 'recording'
  if (v.closed === 'refused') {
    // They agree again, and what is left goes on in the meantime.
    if (v.link === 'works' && !v.ended) return 'consent'
    if (v.pending > 0) return 'uploading'
    if (v.unsaved > 0) return 'save'
    if (v.saved > 0) return 'done'
    if (!v.link) return 'connecting'
    return v.link === 'works' ? 'over' : 'bad-link'
  }
  if (v.closed === 'taken-over') return 'elsewhere'
  if (!v.member) return v.ended ? 'over' : 'consent'
  if (!v.me) return 'connecting'
  if (v.ended) {
    if (v.pending > 0) return 'uploading'
    if (v.unsaved > 0) return 'save'
    if (v.saved > 0) return 'done'
    if (!v.me.done) return 'rest-elsewhere'
    return v.me.chunks > 0 ? 'done' : 'over'
  }
  if (v.joined) return 'waiting'
  return v.wasOver ? 'again' : 'setup'
}

/** Whether to ask the host to sign in again now. It must not hide a take that is running, or uploads that need the page. */
export function mustSignIn(v: { isSignedOut: boolean; takeId: string | null; pending: number; state: Pick<SessionState, 'take' | 'ended'> | undefined }): boolean {
  return v.isSignedOut && !v.takeId && !v.state?.take && !(v.state?.ended && v.pending > 0)
}

/** Whether opening the session shows the guests' links before the camera and microphone. */
export const opensOnLinks = (state: SessionState) => !state.take && !state.ended && state.people.some((p) => p.role === 'guest')

/** 42 minutes, or 6 seconds for a short one. */
export function lengthText(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return count(seconds, 'second')
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return count(minutes, 'minute')
  return [count(Math.floor(minutes / 60), 'hour'), minutes % 60 && count(minutes % 60, 'minute')].filter(Boolean).join(' ')
}

export const totalLength = (takes: TakeSummary[]) => takes.reduce((sum, t) => sum + t.durationMs, 0)

export function sizeText(bytes: number): string {
  const mb = Math.max(1, Math.round(bytes / 1e6))
  return mb < 1000 ? `${mb} MB` : `${(bytes / 1e9).toFixed(1)} GB`
}

export function takeLength(t: TakeSummary): string {
  const problem = t.missingSeconds > 0 ? `missing ${missingText(t.missingSeconds)}` : t.status === 'partial' && 'incomplete'
  return [clockText(t.durationMs), problem].filter(Boolean).join(', ')
}

/** 1080p, 30 fps. */
export function pictureText(picture: Picture | null): string {
  if (!picture) return ''
  const { width, height, frameRate } = picture
  return [`${Math.min(width, height)}p`, frameRate > 0 && `${Math.round(frameRate)} fps`].filter(Boolean).join(', ')
}

const dayText = (ms: number) => new Date(ms).toLocaleDateString('en', { month: 'long', day: 'numeric' })
export const timeText = (ms: number) => `${dayText(ms)}, ${new Date(ms).toLocaleTimeString('en', { hour: 'numeric', minute: '2-digit' })}`

/** When it was recorded. Until then, when it was created. */
export const sessionDate = ({ takes, createdAtMs }: Summary) => (takes[0] ? dayText(takes[0].startedAtMs) : `Created ${dayText(createdAtMs)}`)
