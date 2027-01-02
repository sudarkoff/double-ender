import type { Alert } from '../recorder/types.ts'

/** As many as the tests cover. */
export const MAX_GUESTS = 3

export const CONSENT = {
  version: 1,
  text: 'I agree to be recorded. My audio and video will be saved on this computer, uploaded to the host, and may also be recorded from the call as a backup. It may be edited and published as part of a podcast.',
}

export type Trouble = Alert['type'] | 'slow-camera' | 'struggling'
export type Command = 'start' | 'stop' | 'end' | 'reopen'

export type ToServer =
  | { type: 'ping'; sentAt: number }
  | { type: 'ready'; ready: boolean; headphones: boolean }
  | { type: 'seq'; trackId: string; seq: number }
  | { type: 'trouble'; trouble: Trouble | null }
  /** Everything found so far in one track. It takes the place of what was sent for it before. */
  | { type: 'found'; takeId: string; trackId: string; found: Found[] }
  /** This computer has looked at all it recorded in this take. */
  | { type: 'checked'; takeId: string }
  /** Only the host may send these. */
  | { type: 'fine'; moment: string }
  | { type: Command }

export const SOUND_KINDS = ['unreadable', 'silent', 'distorted', 'quiet'] as const
export const PICTURE_KINDS = ['black', 'frozen', 'blurred', 'dark'] as const
export const FOUND_KINDS = [...SOUND_KINDS, ...PICTURE_KINDS] as const
/** Of one kind in one track. */
export const MAX_FOUND = 5
/** In one track, which has either sound or a picture to check. */
export const MAX_FOUND_IN_TRACK = Math.max(SOUND_KINDS.length, PICTURE_KINDS.length) * MAX_FOUND

/** Something wrong with the sound or the picture that was saved. */
export interface Found {
  kind: (typeof FOUND_KINDS)[number]
  /** Server time. */
  startMs: number
  endMs: number
  /** How much of that time is bad. */
  seconds: number
  /** It was still going on in the last piece. */
  isOpen: boolean
  /** Worth interrupting the host. */
  isSerious: boolean
}

export interface Moment extends Found {
  id: string
  takeId: string
  participantId: string
  /** The host has said that it doesn't matter. */
  isFine: boolean
}

export type ToBrowser =
  | { type: 'pong'; sentAt: number; serverMs: number }
  | { type: 'state'; state: SessionState }
  | { type: 'refused'; what: Command }

export const PROTOCOL = 'double-ender'
/** Why the server closed a socket. After `silent` the browser may connect again, after the others it must not. */
export const CLOSED = { takenOver: 4001, refused: 4003, silent: 4008, deleted: 4010 }

export interface TakeSummary {
  id: string
  status: 'waiting' | 'complete' | 'partial'
  missingSeconds: number
  /** When Record was pressed, in server time. */
  startedAtMs: number
  durationMs: number
}

export interface Person {
  id: string
  role: 'host' | 'guest'
  name: string
  /** Has opened their link and agreed. */
  joined: boolean
  connected: boolean
  /** Camera and microphone are on. */
  ready: boolean
  headphones: boolean
  trouble: Trouble | null
  /** Chunks of video that exist, over all takes. */
  chunks: number
  /** How many of them have arrived. */
  stored: number
  /** Everything of theirs from the stopped takes is in. */
  done: boolean
  /** Server time up to which their part of the running take has arrived. */
  storedToMs: number | null
  /** Their computer has looked at all it recorded in the last take that was stopped, or they weren't in it. */
  checked: boolean
  /** A camera or microphone of theirs is missing from that take, or stopped before it was over. */
  cutOff: boolean
  /** They are or were in a take, so the files carry their name. */
  recorded: boolean
  /** The first letters of the hash of the guest's link. Null when they were removed. Only the host is told. */
  link: string | null
}

/** The backup recording of the call during a take. */
export type Backup = 'off' | 'starting' | 'on' | 'failed'

export interface SessionState {
  sessionId: string
  title: string
  /** The participant this was sent to. */
  you: string
  ended: boolean
  take: { id: string; startedAtMs: number } | null
  takes: TakeSummary[]
  people: Person[]
  /** Only the host is told. For guests it is always 'off'. */
  backup: Backup
  /** What was found in every take. Only the host is told. */
  moments: Moment[]
}

export interface Summary {
  sessionId: string
  title: string
  createdAtMs: number
  ended: boolean
  takes: TakeSummary[]
  chunks: number
  stored: number
}

export interface Picture {
  width: number
  height: number
  frameRate: number
}

/** One microphone track and its pieces around some moment. */
export interface ClipTrack {
  trackId: string
  participantId: string
  startedAtMs: number
  seqs: number[]
  /** Everything of theirs up to the end of the moment has arrived. */
  isComplete: boolean
}

/** What one person's recordings came to, over all takes. */
export interface PersonStats {
  id: string
  name: string
  bytes: number
  /** Of their last recording. Null when it isn't known. */
  picture: Picture | null
}
