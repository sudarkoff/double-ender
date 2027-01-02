import type { Alert } from '../recorder/types.ts'

/** As many as the tests cover. */
export const MAX_GUESTS = 3

export const CONSENT = {
  version: 1,
  text: 'I agree to be recorded. My audio and video will be saved on this computer, uploaded to the host, and may also be recorded from the call as a backup. It may be edited and published as part of a podcast.',
}

export type Trouble = Alert['type'] | 'slow-camera'
export type Command = 'start' | 'stop' | 'end' | 'reopen'

export type ToServer =
  | { type: 'ping'; sentAt: number }
  | { type: 'ready'; ready: boolean; headphones: boolean }
  | { type: 'seq'; trackId: string; seq: number }
  | { type: 'trouble'; trouble: Trouble | null }
  /** Only the host may send these. */
  | { type: Command }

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

/** What one person's recordings came to, over all takes. */
export interface PersonStats {
  id: string
  name: string
  bytes: number
  /** Of their last recording. Null when it isn't known. */
  picture: Picture | null
}
