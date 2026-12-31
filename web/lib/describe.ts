import type { Person, SessionState, Summary, Trouble } from '../../src/shared/protocol.ts'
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
    if (p.trouble) return TROUBLES[p.trouble]
    if (!p.ready) return 'Setting up'
    if (take) return 'Sound and picture are being saved'
    return p.headphones ? 'Ready' : 'Ready, but without headphones, so expect some echo'
  }
  return { what: what(), upload }
}

/** The badge in the list of sessions. */
export function describeSession(s: Summary): { text: string; tone: string } {
  if (s.takes.some((t) => t.status === 'waiting')) return { text: `Uploading ${percent(s)}%`, tone: 'uploading' }
  const missing = s.takes.reduce((sum, t) => sum + t.missingSeconds, 0)
  if (missing > 0) return { text: missing < 120 ? `Missing ${missing} seconds` : `Missing ${Math.round(missing / 60)} minutes`, tone: 'missing' }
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
