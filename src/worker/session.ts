import { DurableObject } from 'cloudflare:workers'
import type { TrackRecord } from '../recorder/types.ts'
import { CLOSED, type ClipTrack, type Command, CONSENT, type Found, MAX_GUESTS, type Moment, type Person, type PersonStats, type Picture, PROTOCOL, type SessionState, type Summary, type TakeSummary, type ToBrowser, type Trouble } from '../shared/protocol.ts'
import type { Env } from './env.ts'
import { readMessage } from './message.ts'
import { Room } from './room.ts'
import { buildManifest, hasContent, keptGoing, manifestKey, missingSeqs, type Participant, type StoredChunk, type StoredTrack, type Take, takeStatus, trackPrefix } from './manifest.ts'

/** Proves who is asking: the secret their browser got on joining. */
export interface Caller {
  secret: string
}
export type Refusal = { ok: false; status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 423 | 502 | 503 }
export type Answer<T = object> = ({ ok: true } & T) | Refusal

/** Changes that come after the manifest are gathered for this long. A failed write is tried again after it too. */
const REWRITE_MS = 10_000
const MAX_REWRITE_MS = 5 * 60_000
const SECOND_SWEEP_MS = 10 * 60_000
const LOOSE_MS = 60_000
const HOUR_MS = 3600_000
/** A session ends by itself this long after its last take, or after it was opened again. */
const OPEN_MS = 12 * HOUR_MS
/** Nobody records this long. The host's computer must have gone away during the take. */
const MAX_TAKE_MS = 24 * HOUR_MS
/** For so long after the end browsers may still send what is missing. */
const LATE_MS = 14 * 24 * HOUR_MS
/** Then the session clears itself. The buckets delete their files after the same time. */
const KEEP_MS = 90 * 24 * HOUR_MS
/** A day of recording. Together with the number of tracks it bounds the work that wrong numbers can cause. */
const MAX_SEQ = 21_600
/** Each reload during a take adds two. */
const MAX_TRACKS = 100
/** In one take. Far more than there can be, unless a browser sends nonsense. */
const MAX_MOMENTS = 500

const CHUNK_SECONDS = 4
/** Safari says only every 10 seconds when a piece of sound is from. */
const CLUSTER_MS = 12_000

/** The names of people in takes that were made before they changed them. */
const TAKE_NAMES = 'CREATE TABLE IF NOT EXISTS take_names (take_id TEXT NOT NULL, participant_id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (take_id, participant_id));'

/** What each computer found in its own recordings, and which takes it has looked at in full. */
const CHECKS = `
  CREATE TABLE IF NOT EXISTS moments (
    id TEXT PRIMARY KEY, take_id TEXT NOT NULL, participant_id TEXT NOT NULL, track_id TEXT NOT NULL,
    found TEXT NOT NULL, fine INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS checked (take_id TEXT NOT NULL, participant_id TEXT NOT NULL, PRIMARY KEY (take_id, participant_id));
`

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS session (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at_ms INTEGER NOT NULL, ended INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0, ended_at_ms INTEGER, active_at_ms INTEGER
  );
  CREATE TABLE IF NOT EXISTS participants (
    id TEXT PRIMARY KEY, role TEXT NOT NULL, name TEXT NOT NULL, invite_hash TEXT UNIQUE,
    consent_at_ms INTEGER, consent_text_version INTEGER, headphones INTEGER NOT NULL DEFAULT 1
  );
  -- One for each browser the person has joined with, so that an older one can still upload.
  CREATE TABLE IF NOT EXISTS secrets (hash TEXT PRIMARY KEY, participant_id TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS pages (id TEXT NOT NULL, participant_id TEXT NOT NULL, PRIMARY KEY (id, participant_id));
  CREATE TABLE IF NOT EXISTS takes (
    id TEXT PRIMARY KEY, record_pressed_at_ms INTEGER NOT NULL, stopped_at_ms INTEGER, finished INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0, written TEXT, changes INTEGER NOT NULL DEFAULT 0, handled INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'waiting', missing_seconds INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS take_people (take_id TEXT NOT NULL, participant_id TEXT NOT NULL, PRIMARY KEY (take_id, participant_id));
  ${TAKE_NAMES}
  ${CHECKS}
  CREATE TABLE IF NOT EXISTS tracks (
    id TEXT PRIMARY KEY, take_id TEXT NOT NULL, participant_id TEXT NOT NULL, kind TEXT NOT NULL, mime_type TEXT NOT NULL,
    started_at_ms REAL, reported_seq INTEGER NOT NULL DEFAULT -1, last_seq INTEGER NOT NULL DEFAULT -1, ended TEXT,
    settings TEXT NOT NULL, clock TEXT, stored INTEGER NOT NULL DEFAULT 0, stored_to_ms REAL
  );
  CREATE TABLE IF NOT EXISTS chunks (
    track_id TEXT NOT NULL, seq INTEGER NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL,
    start_ms REAL NOT NULL, end_ms REAL NOT NULL, PRIMARY KEY (track_id, seq)
  ) WITHOUT ROWID;
`

type TakeRow = {
  id: string
  record_pressed_at_ms: number
  stopped_at_ms: number | null
  finished: number
  revision: number
  written: string | null
  /** Counts what happened to the take. The manifest is up to date when "handled" has caught up. */
  changes: number
  handled: number
  status: TakeSummary['status']
  missing_seconds: number
}
type TrackRow = {
  id: string
  take_id: string
  participant_id: string
  kind: 'cam' | 'mic'
  mime_type: string
  started_at_ms: number | null
  reported_seq: number
  last_seq: number
  ended: StoredTrack['ended']
  settings: string
  clock: string | null
  /** How many chunks have arrived. Counting them each time would read too many rows. */
  stored: number
  stored_to_ms: number | null
}
type PersonRow = { id: string; role: Person['role']; name: string; headphones: number; joined: number; link: string | null }
type SessionRow = { id: string; title: string; created_at_ms: number; ended: number; deleted: number; ended_at_ms: number | null; /** When it was last opened again, or someone last came into the call. */ active_at_ms: number | null }

/** What a socket remembers while the object sleeps. */
interface Attachment {
  participantId: string
  role: Person['role']
  ready: boolean
  /** When the last message came. */
  heardAtMs: number
  trouble: Trouble | null
  /** It is closing, so its person counts as away. */
  gone: boolean
}

/** The settings come from a browser, so they can be anything. */
function readPicture(settings: string | null): Picture | null {
  const { width, height, frameRate } = (JSON.parse(settings ?? '{}') as { video?: Partial<Record<string, unknown>> }).video ?? {}
  return typeof width === 'number' && typeof height === 'number' ? { width, height, frameRate: typeof frameRate === 'number' ? frameRate : 0 } : null
}

/** How many chunks of a track are known to exist. */
const expected = (t: TrackRow) => Math.max(t.reported_seq, t.last_seq, t.stored - 1) + 1

/** A take can go on long after everyone's computers are gone, so its length is that of the recordings. */
function lengthMs(take: TakeRow, tracks: TrackRow[]): number {
  const ends = tracks.filter((t) => t.take_id === take.id && expected(t) > 0).map((t) =>
    (t.stored_to_ms ?? t.started_at_ms ?? take.record_pressed_at_ms) + (expected(t) - t.stored) * CHUNK_SECONDS * 1000)
  return Math.max(0, Math.min(take.stopped_at_ms!, Math.max(0, ...ends)) - take.record_pressed_at_ms)
}

const refuse = (status: Refusal['status']): Refusal => ({ ok: false, status })
const OK = { ok: true } as const
const name = (seq: number) => String(seq).padStart(8, '0')
const isSeq = (n: number, min = 0) => Number.isInteger(n) && n >= min && n <= MAX_SEQ

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
const random = () => hex(crypto.getRandomValues(new Uint8Array(16)))
const sha256 = async (text: string) =>
  hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))))

/** Browsers ping every 15 seconds, or once a minute from a hidden tab. */
const SILENT_MS = 90_000

const attachment = (socket: WebSocket) => socket.deserializeAttachment() as Attachment
const attach = (socket: WebSocket, value: Attachment) => socket.serializeAttachment(value)
function send(socket: WebSocket, message: ToBrowser): void {
  try {
    socket.send(JSON.stringify(message))
  } catch {
    // It is closing. Its browser gets the full state when it connects again.
  }
}

/** One recording session: its people, takes, tracks and chunks. */
export class Session extends DurableObject<Env> {
  readonly #sql = this.ctx.storage.sql
  /** Manifest writes and deletion run one after another. */
  #queue: Promise<void> = Promise.resolve()
  readonly #room = new Room({
    sql: this.#sql,
    env: () => this.env,
    waitUntil: (work) => this.ctx.waitUntil(work),
    runningTake: () => (this.#session().ok ? this.#runningTake()?.id : undefined),
    onBackup: () => this.#broadcast('host'),
    onLoose: () => this.ctx.waitUntil(this.#alarmWithin(LOOSE_MS)),
  })

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.#upgrade()
  }

  /** Older sessions lack what was added later. */
  #upgrade(): void {
    const columns = this.#sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('session')").toArray().map((c) => c.name)
    if (columns.length === 0) return
    this.#sql.exec(TAKE_NAMES)
    this.#sql.exec(CHECKS)
    if (columns.includes('ended_at_ms')) return
    this.#sql.exec('ALTER TABLE session ADD COLUMN ended_at_ms INTEGER')
    this.#sql.exec('ALTER TABLE session ADD COLUMN active_at_ms INTEGER')
    this.#sql.exec('UPDATE session SET ended_at_ms = coalesce((SELECT max(stopped_at_ms) FROM takes), created_at_ms) WHERE ended = 1')
  }

  async create(sessionId: string, title: string, hostName: string): Promise<void> {
    this.#sql.exec(SCHEMA)
    this.#sql.exec('INSERT OR IGNORE INTO session (id, title, created_at_ms) VALUES (?, ?, ?)', sessionId, title, Date.now())
    this.#sql.exec("INSERT INTO participants (id, role, name) SELECT ?, 'host', ? WHERE NOT EXISTS (SELECT 1 FROM participants)", `p_${random()}`, hostName)
  }

  /** Lets one more of the host's browsers in. */
  async joinHost(): Promise<Answer<{ participantId: string; secret: string }>> {
    const session = this.#session()
    if (!session.ok) return session
    return this.#newSecret(this.#sql.exec<{ id: string }>("SELECT id FROM participants WHERE role = 'host'").one().id)
  }

  /** Adds a guest and makes their link. */
  async invite(name: string): Promise<Answer<{ participantId: string; token: string }>> {
    const token = random()
    const hash = await sha256(token)
    const session = this.#session()
    if (!session.ok) return session
    if (this.#isFull()) return refuse(409)
    const participantId = `p_${random()}`
    this.#sql.exec("INSERT INTO participants (id, role, name, invite_hash) VALUES (?, 'guest', ?, ?)", participantId, name, hash)
    this.#broadcast()
    return { ok: true, participantId, token }
  }

  /** Makes a new link for a guest. The old one stops working. */
  async renewInvite(participantId: string): Promise<Answer<{ token: string }>> {
    const token = random()
    const hash = await sha256(token)
    if (this.#isFull(participantId)) return refuse(409)
    const changed = this.#setInvite(participantId, hash)
    if (!changed.ok) return changed
    this.#broadcast('host')
    return { ok: true, token }
  }

  /** Puts the guest out. Their browser can only finish uploading what it had already recorded. */
  async revokeInvite(participantId: string): Promise<Answer> {
    const changed = this.#setInvite(participantId, null)
    if (!changed.ok) return changed
    // On the secrets, so that a new link doesn't let the old browser back in.
    this.#sql.exec('UPDATE secrets SET revoked = 1 WHERE participant_id = ?', participantId)
    for (const socket of this.#sockets()) if (attachment(socket).participantId === participantId) this.#dismiss(socket, CLOSED.refused)
    this.#room.putOut(participantId)
    this.#broadcast()
    return OK
  }

  /** Changes how someone shows up from now on. Every earlier take keeps the old name, even if they are only added to it later. */
  async rename(participantId: string, name: string): Promise<Answer> {
    const session = this.#session()
    if (!session.ok) return session
    if (this.#sql.exec('SELECT 1 FROM participants WHERE id = ?', participantId).toArray().length === 0) return refuse(404)
    const running = this.#runningTake()?.id ?? ''
    const isRecorded = this.#sql.exec('SELECT 1 FROM take_people WHERE take_id = ? AND participant_id = ?', running, participantId).toArray().length > 0
    if (isRecorded || this.#sessionRow().ended) return refuse(409)
    this.#sql.exec(
      `INSERT OR IGNORE INTO take_names SELECT t.id, p.id, p.name FROM takes t JOIN participants p
       WHERE p.id = ? AND t.stopped_at_ms IS NOT NULL`, participantId)
    this.#sql.exec('UPDATE participants SET name = ? WHERE id = ?', name, participantId)
    this.#broadcast()
    return OK
  }

  /** Changes what the session is called, also after it ended. Files and links stay the same. */
  async retitle(title: string): Promise<Answer> {
    const session = this.#session()
    if (!session.ok) return session
    this.#sql.exec('UPDATE session SET title = ?', title)
    this.#broadcast()
    return OK
  }

  async renameSelf(caller: Caller, name: string): Promise<Answer> {
    const who = await this.#authorize(caller)
    if (!who.ok) return who
    return who.revoked ? refuse(403) : this.rename(who.participantId, name)
  }

  /** Who a link is for. */
  async lookUp(token: string): Promise<Answer<{ participantId: string; hostName: string; guestName: string; ended: boolean }>> {
    const guest = await this.#guest(token)
    if (!guest.ok) return guest
    const { name } = this.#sql.exec<{ name: string }>("SELECT name FROM participants WHERE role = 'host'").one()
    return { ok: true, participantId: guest.participantId, hostName: name, guestName: guest.name, ended: this.#sessionRow().ended === 1 }
  }

  /** The guest agreed to be recorded. */
  async joinGuest(token: string, consentTextVersion: number): Promise<Answer<{ participantId: string; secret: string }>> {
    if (consentTextVersion !== CONSENT.version) return refuse(400)
    const guest = await this.#guest(token)
    if (!guest.ok) return guest
    if (this.#sessionRow().ended) return refuse(409)
    // The first time they agreed is the one that counts.
    this.#sql.exec(
      'UPDATE participants SET consent_at_ms = ?, consent_text_version = ? WHERE id = ? AND consent_at_ms IS NULL',
      Date.now(), consentTextVersion, guest.participantId,
    )
    const answer = await this.#newSecret(guest.participantId)
    this.#broadcast()
    return answer
  }

  /** Lets this browser into the live call. */
  async joinCall(caller: Caller): Promise<Answer<{ token: string }>> {
    const who = await this.#authorize(caller)
    if (!who.ok) return who
    if (who.revoked) return refuse(403)
    const { title, ended } = this.#sessionRow()
    if (ended) return refuse(409)
    const { name } = this.#sql.exec<{ name: string }>('SELECT name FROM participants WHERE id = ?', who.participantId).one()
    try {
      const token = await this.#room.join(title, { id: who.participantId, name })
      if (token === null) return refuse(503)
      // Making it takes a second or two, in which the host may have put them out.
      const now = await this.#authorize(caller)
      const status = !now.ok ? now.status : now.revoked ? 403 : this.#sessionRow().ended ? 409 : null
      if (status === null) return { ok: true, token }
      this.#room.putOut(who.participantId)
      return refuse(status)
    } catch (error) {
      console.error(error)
      return refuse(502)
    }
  }

  /** Starts a take with these people in it. If one is running, that is the answer. */
  async startTake(people: string[]): Promise<Answer<{ takeId: string }>> {
    const session = this.#session()
    if (!session.ok) return session
    const running = this.#runningTake()
    if (running) return { ok: true, takeId: running.id }
    if (people.length === 0) return refuse(409)
    const takeId = `t_${random()}`
    this.#sql.exec('INSERT INTO takes (id, record_pressed_at_ms) VALUES (?, ?)', takeId, Date.now())
    for (const id of people) this.#sql.exec('INSERT INTO take_people VALUES (?, ?)', takeId, id)
    this.#broadcast()
    this.#room.sync(session.sessionId, true)
    await this.#armDeadline()
    return { ok: true, takeId }
  }

  async stopTake(takeId: string): Promise<Answer> {
    const session = this.#session()
    if (!session.ok) return session
    if (!this.#takeRow(takeId)) return refuse(404)
    this.#sql.exec('UPDATE takes SET stopped_at_ms = ? WHERE id = ? AND stopped_at_ms IS NULL', Date.now(), takeId)
    this.#changed(takeId)
    this.#broadcast()
    this.#room.sync(session.sessionId, true)
    await this.#updateManifest(takeId)
    await this.#armDeadline()
    return OK
  }

  /** Settles for what has arrived, in every take that has been stopped. Again, it retries manifests that failed. */
  async finish(): Promise<Answer> {
    const session = this.#session()
    if (!session.ok) return session
    if (this.#runningTake()) return refuse(409)
    const query = 'SELECT id FROM takes WHERE stopped_at_ms IS NOT NULL AND (finished = 0 OR handled < changes)'
    const takes = this.#sql.exec<{ id: string }>(query).toArray()
    for (const { id } of takes) {
      this.#sql.exec('UPDATE takes SET finished = 1 WHERE id = ?', id)
      this.#changed(id)
      await this.#updateManifest(id)
    }
    return OK
  }

  async registerTrack(caller: Caller, t: TrackRecord): Promise<Answer> {
    const who = await this.#authorize(caller)
    if (!who.ok) return who
    if (this.#isTooLate()) return refuse(423)
    if (!this.#takeRow(t.takeId)) return refuse(404)
    const existing = this.#trackRow(t.trackId)
    if (existing && existing.participant_id !== who.participantId) return refuse(403)
    if (t.participantId !== who.participantId) return refuse(403)
    if (existing && (existing.take_id !== t.takeId || existing.kind !== t.kind)) return refuse(409)
    if (!existing) {
      if (who.revoked) return refuse(404)
      const { n } = this.#sql.exec<{ n: number }>('SELECT count(*) AS n FROM tracks WHERE take_id = ? AND participant_id = ?', t.takeId, who.participantId).one()
      if (n >= MAX_TRACKS) return refuse(413)
    }
    // The end is only ever set by completeTrack, so a late repeat can't reopen a track.
    this.#sql.exec(
      `INSERT INTO tracks (id, take_id, participant_id, kind, mime_type, started_at_ms, settings, clock) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET mime_type = excluded.mime_type, 
         started_at_ms = coalesce(excluded.started_at_ms, started_at_ms), settings = excluded.settings,
         clock = coalesce(excluded.clock, clock)`,
      t.trackId, t.takeId, who.participantId, t.kind, t.mimeType, t.startedAtMs, JSON.stringify(t.settings),
      t.clock && JSON.stringify(t.clock),
    )
    this.#sql.exec('INSERT OR IGNORE INTO take_people VALUES (?, ?)', t.takeId, who.participantId)
    if (!existing) {
      // It may be all that was missing from the take.
      this.#broadcast('host')
      await this.#changedLate(t.takeId)
    }
    return OK
  }

  /** A chunk exists in the browser, whether or not it is saved yet. */
  async reportSeq(caller: Caller, trackId: string, seq: number): Promise<Answer> {
    const track = await this.#ownTrack(caller, trackId)
    if (!track.ok) return track
    if (!isSeq(seq)) return refuse(400)
    this.#report(trackId, seq)
    return OK
  }

  /** Says where a chunk goes, or that it is already there. */
  async checkChunk(caller: Caller, trackId: string, seq: number, sha256: string): Promise<Answer<{ key: string; have: boolean }>> {
    const track = await this.#ownTrack(caller, trackId)
    if (!track.ok) return track
    if (!isSeq(seq)) return refuse(400)
    const stored = this.#storedHash(trackId, seq)
    if (stored !== undefined && stored !== sha256) return refuse(409)
    const { take_id, participant_id } = track.row
    const key = trackPrefix(track.sessionId, take_id, participant_id, trackId) + name(seq)
    return { ok: true, key, have: stored !== undefined }
  }

  /** Call it once the chunk is in R2. */
  async recordChunk(caller: Caller, trackId: string, c: StoredChunk): Promise<Answer> {
    const track = await this.#ownTrack(caller, trackId)
    if (!track.ok) return track
    if (!isSeq(c.seq)) return refuse(400)
    const stored = this.#storedHash(trackId, c.seq)
    if (stored !== undefined) return stored === c.sha256 ? OK : refuse(409)
    this.#sql.exec('INSERT INTO chunks VALUES (?, ?, ?, ?, ?, ?)', trackId, c.seq, c.bytes, c.sha256, c.startMs, c.endMs)
    this.#sql.exec('UPDATE tracks SET stored = stored + 1, stored_to_ms = max(coalesce(stored_to_ms, 0), ?) WHERE id = ?', c.endMs, trackId)
    this.#broadcast('host')
    await this.#changedLate(track.row.take_id)
    return OK
  }

  /** The browser's final report. It comes after everything it could send. */
  async completeTrack(caller: Caller, t: TrackRecord): Promise<Answer> {
    const track = await this.#ownTrack(caller, t.trackId)
    if (!track.ok) return track
    if (!isSeq(t.lastSeq, -1) || t.ended === null) return refuse(400)
    this.#sql.exec('UPDATE tracks SET ended = ?, last_seq = max(last_seq, ?) WHERE id = ?', t.ended, t.lastSeq, t.trackId)
    this.#changed(track.row.take_id)
    this.#broadcast()
    await this.#updateManifest(track.row.take_id)
    return OK
  }

  /** Deletes the session's files for good. It can be called again if it failed. */
  async remove(onlyEmpty = false): Promise<Answer> {
    const session = this.#session()
    if (!session.ok && session.status !== 410) return session
    if (onlyEmpty && this.#sql.exec('SELECT 1 FROM takes LIMIT 1').toArray().length > 0) return refuse(409)
    this.#sql.exec('UPDATE session SET deleted = 1')
    for (const socket of this.#sockets()) this.#dismiss(socket, CLOSED.deleted)
    // The alarm finishes the job if this stops halfway, and catches uploads that were under way.
    await this.ctx.storage.setAlarm(Date.now() + SECOND_SWEEP_MS)
    this.#room.sync(this.#sessionRow().id, true)
    this.#room.putOut()
    await this.#enqueue(() => this.#sweep())
    return OK
  }

  override async alarm(): Promise<void> {
    const session = this.#session()
    if (!session.ok) {
      if (session.status !== 410) return
      let again = this.#room.isLoose
      try {
        await this.#room.tidy(this.#sessionRow().id)
        again = (await this.#enqueue(() => this.#sweep())) || again
      } catch (error) {
        // Cloudflare gives up on an alarm that keeps failing, so a new one is set instead.
        console.error(error)
        again = true
      }
      // A backup's file can come some time after its end.
      if (again) await this.#alarmWithin(SECOND_SWEEP_MS)
      else this.#clear()
      return
    }
    try {
      const deadline = this.#deadline()
      if (deadline !== null && deadline <= Date.now()) {
        if (this.#sessionRow().ended) {
          await this.remove()
          return await this.env.LIBRARY.getByName('all').remove(session.sessionId)
        }
        await this.#end()
      }
      if (this.#room.isLoose) await this.#room.tidy(session.sessionId)
      for (const { id } of this.#sql.exec<{ id: string }>('SELECT id FROM takes WHERE handled < changes').toArray()) {
        await this.#updateManifest(id)
      }
    } finally {
      await this.#armDeadline()
    }
  }

  /** When the session next changes by itself: it ends, or, once it has ended, clears itself. */
  #deadline(): number | null {
    const { deleted, ended, ended_at_ms, active_at_ms, created_at_ms } = this.#sessionRow()
    if (deleted) return null
    if (ended) return (ended_at_ms ?? created_at_ms) + KEEP_MS
    const running = this.#runningTake()
    if (running) return running.record_pressed_at_ms + MAX_TAKE_MS
    const { last } = this.#sql.exec<{ last: number | null }>('SELECT max(stopped_at_ms) AS last FROM takes').one()
    // Links can be sent weeks ahead, so before the first take nothing ends.
    return last === null ? null : Math.max(last, active_at_ms ?? 0) + OPEN_MS
  }

  async #armDeadline(): Promise<void> {
    const deadline = this.#deadline()
    if (deadline !== null) await this.#alarmWithin(deadline - Date.now())
  }

  #isTooLate(): boolean {
    const { ended, ended_at_ms } = this.#sessionRow()
    return ended === 1 && ended_at_ms !== null && Date.now() > ended_at_ms + LATE_MS
  }

  async #end(): Promise<void> {
    this.#sql.exec('UPDATE session SET ended = 1, ended_at_ms = coalesce(ended_at_ms, ?)', Date.now())
    this.#room.putOut()
    const running = this.#runningTake()
    if (running) await this.stopTake(running.id)
    else {
      this.#broadcast()
      await this.#armDeadline()
    }
  }

  /** Forgets everyone and everything. What stays tells browsers that the session was deleted. */
  #clear(): void {
    for (const table of ['participants', 'secrets', 'pages', 'takes', 'take_people', 'take_names', 'tracks', 'chunks', 'moments', 'checked']) this.#sql.exec(`DELETE FROM ${table}`)
    this.#sql.exec("UPDATE session SET title = ''")
    this.#room.clear()
  }

  async summary(): Promise<Answer<Summary>> {
    const session = this.#session()
    if (!session.ok) return session
    // One that was made before there were time limits has no alarm yet.
    await this.#armDeadline()
    const { sessionId, title, ended, takes, people } = this.#state('')
    const sum = (count: (p: Person) => number) => people.reduce((total, p) => total + count(p), 0)
    const createdAtMs = this.#sessionRow().created_at_ms
    return { ok: true, sessionId, title, ended, takes, createdAtMs, chunks: sum((p) => p.chunks), stored: sum((p) => p.stored) }
  }

  /** The numbers of what has arrived. They take reading every chunk, so they aren't part of the state. */
  async stats(): Promise<Answer<{ people: PersonStats[] }>> {
    const session = this.#session()
    if (!session.ok) return session
    const people = this.#sql
      .exec<{ id: string; name: string; bytes: number; settings: string | null }>(
        `SELECT p.id, p.name, sum(c.bytes) AS bytes,
           (SELECT settings FROM tracks WHERE participant_id = p.id AND kind = 'cam' AND stored > 0 ORDER BY rowid DESC LIMIT 1) AS settings
         FROM participants p JOIN tracks t ON t.participant_id = p.id JOIN chunks c ON c.track_id = t.id
         GROUP BY p.id ORDER BY p.rowid`)
      .toArray()
      .map(({ settings, ...p }) => ({ ...p, picture: readPicture(settings) }))
    return { ok: true, people }
  }

  /** The pieces of sound from this time, in server time. They begin early enough for one of them to say when it is. */
  async clip(fromMs: number, toMs: number): Promise<Answer<{ tracks: ClipTrack[] }>> {
    const session = this.#session()
    if (!session.ok) return session
    // A track of an earlier take may never have ended, if its browser didn't come back.
    const rows = this.#sql
      .exec<TrackRow>(`SELECT * FROM tracks WHERE kind = 'mic' AND started_at_ms < ?
        AND take_id = (SELECT id FROM takes WHERE record_pressed_at_ms <= ? ORDER BY record_pressed_at_ms DESC LIMIT 1) ORDER BY started_at_ms`, toMs, toMs)
      .toArray()
    const tracks = rows
      .flatMap((t): ClipTrack[] => {
        const seqs = this.#sql
          .exec<{ seq: number }>('SELECT seq FROM chunks WHERE track_id = ? AND end_ms > ? AND start_ms < ? ORDER BY seq', t.id, fromMs - CLUSTER_MS, toMs)
          .toArray()
          .map((c) => c.seq)
        const isReplaced = rows.some((r) => r.participant_id === t.participant_id && r.started_at_ms! > t.started_at_ms! && r.started_at_ms! <= fromMs)
        const isOver = isReplaced || (t.ended !== null && (t.stored_to_ms ?? 0) <= fromMs)
        if (isOver) return []
        const isWhole = seqs.length > 0 && seqs.at(-1)! - seqs[0]! === seqs.length - 1
        return [{ trackId: t.id, participantId: t.participant_id, startedAtMs: t.started_at_ms!, seqs, isComplete: isWhole && (t.ended !== null || (t.stored_to_ms ?? 0) >= toMs) }]
      })
    return { ok: true, tracks }
  }

  /** Where a stored piece of sound is. */
  async pieceKey(trackId: string, seq: number): Promise<Answer<{ key: string }>> {
    const session = this.#session()
    if (!session.ok) return session
    const track = this.#trackRow(trackId)
    if (!track || track.kind !== 'mic' || this.#storedHash(trackId, seq) === undefined) return refuse(404)
    return { ok: true, key: trackPrefix(session.sessionId, track.take_id, track.participant_id, trackId) + name(seq) }
  }

  /** Opens a browser's socket. */
  override async fetch(request: Request): Promise<Response> {
    const [, secret = '', page = ''] = (request.headers.get('Sec-WebSocket-Protocol') ?? '').split(',').map((part) => part.trim())
    const who = await this.#authorize({ secret })
    const { 0: client, 1: server } = new WebSocketPair()
    const headers = { 'Sec-WebSocket-Protocol': PROTOCOL }
    if (!who.ok || who.revoked) {
      // A browser can't see why an upgrade fails, but it can see a close code.
      server.accept()
      server.close(!who.ok && who.status === 410 ? CLOSED.deleted : CLOSED.refused)
      return new Response(null, { status: 101, webSocket: client, headers })
    }
    const { participantId } = who
    // The newest page wins. One that was replaced must not win again just because its network came back.
    const pages = this.#sql.exec<{ id: string }>('SELECT id FROM pages WHERE participant_id = ? ORDER BY rowid', participantId).toArray()
    if (pages.slice(0, -1).some(({ id }) => id === page)) {
      server.accept()
      server.close(CLOSED.takenOver)
      return new Response(null, { status: 101, webSocket: client, headers })
    }
    const isNew = this.#sql.exec('INSERT OR IGNORE INTO pages VALUES (?, ?) RETURNING id', page, participantId).toArray().length > 0
    // Last night's test take must not end the call that starts this morning.
    if (isNew) this.#sql.exec('UPDATE session SET active_at_ms = ?', Date.now())
    for (const old of this.#sockets()) if (attachment(old).participantId === participantId) this.#dismiss(old, CLOSED.takenOver)
    this.ctx.acceptWebSocket(server)
    const { role } = this.#sql.exec<{ role: Person['role'] }>('SELECT role FROM participants WHERE id = ?', participantId).one()
    attach(server, { participantId, role, ready: false, heardAtMs: Date.now(), trouble: null, gone: false })
    this.#broadcast()
    return new Response(null, { status: 101, webSocket: client, headers })
  }

  override async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const me = { ...attachment(socket), heardAtMs: Date.now() }
    const message = readMessage(data)
    const session = this.#session()
    if (!message || me.gone || !session.ok) return
    attach(socket, me)
    this.#dismissSilent()
    switch (message.type) {
      case 'ping':
        this.#room.sync(session.sessionId)
        return send(socket, { type: 'pong', sentAt: message.sentAt, serverMs: Date.now() })
      case 'ready':
        this.#sql.exec('UPDATE participants SET headphones = ? WHERE id = ?', message.headphones ? 1 : 0, me.participantId)
        attach(socket, { ...me, ready: message.ready })
        return this.#broadcast()
      case 'trouble':
        attach(socket, { ...me, trouble: message.trouble })
        return this.#broadcast('host')
      case 'found':
        this.#find(me.participantId, message.takeId, message.trackId, message.found)
        return this.#broadcast('host')
      case 'checked':
        if (this.#takeRow(message.takeId)) this.#sql.exec('INSERT OR IGNORE INTO checked VALUES (?, ?)', message.takeId, me.participantId)
        return this.#broadcast('host')
      case 'fine':
        if (me.role === 'host') this.#sql.exec('UPDATE moments SET fine = 1 WHERE id = ?', message.moment)
        return this.#broadcast('host')
      case 'seq':
        if (this.#trackRow(message.trackId)?.participant_id === me.participantId && isSeq(message.seq)) this.#report(message.trackId, message.seq)
        return
      default:
        if (me.role !== 'host' || !(await this.#command(message.type, me.ready))) send(socket, { type: 'refused', what: message.type })
    }
  }

  override async webSocketClose(socket: WebSocket): Promise<void> {
    if (attachment(socket).gone) return
    attach(socket, { ...attachment(socket), gone: true })
    if (this.#session().ok) this.#broadcast()
  }

  override async webSocketError(socket: WebSocket): Promise<void> {
    await this.webSocketClose(socket)
  }

  /** Takes the place of what was found in this track before. The host's word on a moment stays while it starts at the same time. */
  #find(participantId: string, takeId: string, trackId: string, found: Found[]): void {
    if (!this.#takeRow(takeId)) return
    const ids = found.map((f) => `${participantId}:${trackId}:${f.kind}:${f.startMs}`)
    this.#sql.exec('DELETE FROM moments WHERE take_id = ? AND participant_id = ? AND track_id = ? AND id NOT IN (SELECT value FROM json_each(?))', takeId, participantId, trackId, JSON.stringify(ids))
    const { n } = this.#sql.exec<{ n: number }>('SELECT count(*) AS n FROM moments WHERE take_id = ?', takeId).one()
    if (n + found.length > MAX_MOMENTS) return
    found.forEach(({ kind, startMs, endMs, seconds, isOpen, isSerious }, i) => this.#sql.exec(
      `INSERT INTO moments (id, take_id, participant_id, track_id, found) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET found = excluded.found`,
      ids[i]!, takeId, participantId, trackId, JSON.stringify({ kind, startMs, endMs, seconds, isOpen, isSerious })))
  }

  #moments(): Moment[] {
    return this.#sql
      .exec<{ id: string; take_id: string; participant_id: string; found: string; fine: number; is_over: number }>(
        // After a reload there is a new track, and nobody will say any more that what was wrong with the old one is over.
        `SELECT m.*, EXISTS (
           SELECT 1 FROM tracks old JOIN tracks new ON new.take_id = old.take_id AND new.participant_id = old.participant_id
           WHERE old.id = m.track_id AND new.kind = old.kind AND new.started_at_ms > old.started_at_ms
         ) AS is_over FROM moments m`)
      .toArray()
      .map((m) => {
        const found = JSON.parse(m.found) as Found
        return { ...found, isOpen: found.isOpen && !m.is_over, id: m.id, takeId: m.take_id, participantId: m.participant_id, isFine: m.fine === 1 }
      })
      .sort((a, b) => a.startMs - b.startMs)
  }

  /** Does what the host asked, or answers false. */
  async #command(command: Command, hostIsReady: boolean): Promise<boolean> {
    switch (command) {
      case 'start': {
        if (!hostIsReady || this.#sessionRow().ended) return false
        const people = this.#sockets().map(attachment).filter((a) => a.ready).map((a) => a.participantId)
        return (await this.startTake(people)).ok
      }
      case 'end':
        await this.#end()
        return true
      case 'stop': {
        const running = this.#runningTake()
        if (running) await this.stopTake(running.id)
        else this.#broadcast()
        return true
      }
      case 'reopen':
        this.#sql.exec('UPDATE session SET ended = 0, ended_at_ms = NULL, active_at_ms = ?', Date.now())
        this.#broadcast()
        await this.#armDeadline()
        return true
    }
  }

  #sockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter((socket) => !attachment(socket).gone)
  }

  /** A computer that lost power or its network says nothing, and its socket can look open for a long time. */
  #dismissSilent(): void {
    const silent = this.#sockets().filter((socket) => Date.now() - attachment(socket).heardAtMs > SILENT_MS)
    for (const socket of silent) this.#dismiss(socket, CLOSED.silent)
    if (silent.length > 0) this.#broadcast()
  }

  #dismiss(socket: WebSocket, code: number): void {
    attach(socket, { ...attachment(socket), gone: true })
    socket.close(code)
  }

  #broadcast(to: 'everyone' | 'host' = 'everyone'): void {
    const sockets = this.#sockets().filter((socket) => to === 'everyone' || attachment(socket).role === 'host')
    if (sockets.length === 0) return
    const state = this.#state('')
    const forGuests: SessionState = { ...state, backup: 'off', moments: [], people: state.people.map((p) => ({ ...p, link: null })) }
    for (const socket of sockets) {
      const { participantId, role } = attachment(socket)
      send(socket, { type: 'state', state: { ...(role === 'host' ? state : forGuests), you: participantId } })
    }
  }

  #state(you: string): SessionState {
    const session = this.#sessionRow()
    const takes = this.#sql.exec<TakeRow>('SELECT * FROM takes ORDER BY rowid').toArray()
    const tracks = this.#sql.exec<TrackRow>('SELECT * FROM tracks').toArray()
    const running = takes.find((t) => t.stopped_at_ms === null)
    const inTake = new Set(this.#sql.exec<{ k: string }>("SELECT take_id || '/' || participant_id AS k FROM take_people").toArray().map((r) => r.k))
    const last = takes.findLast((t) => t !== running)
    const checked = new Set(this.#sql.exec<{ id: string }>('SELECT participant_id AS id FROM checked WHERE take_id = ?', last?.id ?? '').toArray().map((r) => r.id))
    const sockets = new Map(this.#sockets().map((s) => [attachment(s).participantId, attachment(s)]))
    const people = this.#sql
      .exec<PersonRow>("SELECT id, role, name, headphones, (role = 'host' OR consent_at_ms IS NOT NULL) AS joined, substr(invite_hash, 1, 8) AS link FROM participants ORDER BY rowid")
      .toArray()
      .map((p): Person => {
        const mine = tracks.filter((t) => t.participant_id === p.id)
        const cams = mine.filter((t) => t.kind === 'cam')
        // A browser reports the end only after sending all it has, so what is missing then is lost.
        const isIn = (take: TakeRow) => {
          const parts = mine.filter((t) => t.take_id === take.id && (t.ended === null || expected(t) > 0))
          return (['cam', 'mic'] as const).every((kind) => parts.some((t) => t.kind === kind)) && parts.every((t) => t.ended !== null)
        }
        const arrived = (['cam', 'mic'] as const).map((kind) =>
          Math.max(0, ...mine.filter((t) => t.take_id === running?.id && t.kind === kind).map((t) => t.stored_to_ms ?? 0)))
        const socket = sockets.get(p.id)
        const wasIn = last !== undefined && inTake.has(`${last.id}/${p.id}`)
        const parts = mine
          .filter((t) => t.take_id === last?.id && (t.ended === null || expected(t) > 0))
          // One that hasn't ended may still do so well.
          .map((t) => ({ participantId: p.id, kind: t.kind, startedAtMs: t.started_at_ms, ended: t.ended ?? ('stopped' as const) }))
        // Before that, a track may only not have been announced yet.
        const hasLooked = socket !== undefined && checked.has(p.id)
        return {
          id: p.id,
          role: p.role,
          name: p.name,
          joined: p.joined === 1,
          connected: socket !== undefined,
          ready: socket?.ready ?? false,
          headphones: p.headphones === 1,
          trouble: socket?.trouble ?? null,
          chunks: cams.reduce((n, t) => n + expected(t), 0),
          stored: cams.reduce((n, t) => n + t.stored, 0),
          done: takes.filter((t) => t !== running && inTake.has(`${t.id}/${p.id}`)).every(isIn),
          storedToMs: Math.min(...arrived) || null,
          checked: !wasIn || checked.has(p.id),
          cutOff: wasIn && (!keptGoing(parts) || (hasLooked && !(['cam', 'mic'] as const).every((kind) => parts.some((t) => t.kind === kind)))),
          recorded: takes.some((t) => inTake.has(`${t.id}/${p.id}`)),
          link: p.link,
        }
      })
    return {
      sessionId: session.id,
      title: session.title,
      you,
      ended: session.ended === 1,
      take: running ? { id: running.id, startedAtMs: running.record_pressed_at_ms } : null,
      takes: takes.filter((t) => t !== running).map((t) => ({ id: t.id, status: t.status, missingSeconds: t.missing_seconds, startedAtMs: t.record_pressed_at_ms, durationMs: lengthMs(t, tracks) })),
      people,
      backup: this.#room.backup,
      moments: this.#moments(),
    }
  }

  #sessionRow(): SessionRow {
    return this.#sql.exec<SessionRow>('SELECT * FROM session').one()
  }

  #runningTake(): TakeRow | undefined {
    return this.#sql.exec<TakeRow>('SELECT * FROM takes WHERE stopped_at_ms IS NULL').toArray()[0]
  }

  #report(trackId: string, seq: number): void {
    this.#sql.exec('UPDATE tracks SET reported_seq = max(reported_seq, ?) WHERE id = ?', seq, trackId)
  }

  async #newSecret(participantId: string): Promise<{ ok: true; participantId: string; secret: string }> {
    const secret = random()
    // The link may have been revoked since it was checked.
    this.#sql.exec(
      "INSERT INTO secrets SELECT ?, id, role = 'guest' AND invite_hash IS NULL FROM participants WHERE id = ?", await sha256(secret), participantId,
    )
    return { ok: true, participantId, secret }
  }

  /** Whether there is no room for this guest, or for a new one. */
  #isFull(participantId = ''): boolean {
    return this.#sql.exec('SELECT 1 FROM participants WHERE invite_hash IS NOT NULL AND id != ?', participantId).toArray().length >= MAX_GUESTS
  }

  #setInvite(participantId: string, hash: string | null): Answer {
    const session = this.#session()
    if (!session.ok) return session
    const { rowsWritten } = this.#sql.exec("UPDATE participants SET invite_hash = ? WHERE id = ? AND role = 'guest'", hash, participantId)
    return rowsWritten > 0 ? OK : refuse(404)
  }

  async #guest(token: string): Promise<Answer<{ participantId: string; name: string }>> {
    const hash = await sha256(token)
    const session = this.#session()
    if (!session.ok) return session
    const row = this.#sql.exec<{ id: string; name: string }>('SELECT id, name FROM participants WHERE invite_hash = ?', hash).toArray()[0]
    return row ? { ok: true, participantId: row.id, name: row.name } : refuse(404)
  }

  #session(): Answer<{ sessionId: string }> {
    // Only create() makes the tables, so asking about a made-up session stores nothing.
    if (this.#sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'session'").toArray().length === 0) return refuse(404)
    const row = this.#sql.exec<{ id: string; deleted: number }>('SELECT id, deleted FROM session').toArray()[0]
    if (!row) return refuse(404)
    return row.deleted ? refuse(410) : { ok: true, sessionId: row.id }
  }

  async #authorize(caller: Caller): Promise<Answer<{ sessionId: string; participantId: string; revoked: boolean }>> {
    const hash = await sha256(caller.secret)
    const session = this.#session()
    if (!session.ok) return session
    const row = this.#sql.exec<{ id: string; revoked: number }>('SELECT participant_id AS id, revoked FROM secrets WHERE hash = ?', hash).toArray()[0]
    return row ? { ok: true, sessionId: session.sessionId, participantId: row.id, revoked: row.revoked === 1 } : refuse(401)
  }

  async #ownTrack(caller: Caller, trackId: string): Promise<Answer<{ sessionId: string; row: TrackRow }>> {
    const who = await this.#authorize(caller)
    if (!who.ok) return who
    if (this.#isTooLate()) return refuse(423)
    const row = this.#trackRow(trackId)
    if (!row) return refuse(404)
    return row.participant_id === who.participantId ? { ok: true, sessionId: who.sessionId, row } : refuse(403)
  }

  #takeRow(takeId: string): TakeRow | undefined {
    return this.#sql.exec<TakeRow>('SELECT * FROM takes WHERE id = ?', takeId).toArray()[0]
  }

  #trackRow(trackId: string): TrackRow | undefined {
    return this.#sql.exec<TrackRow>('SELECT * FROM tracks WHERE id = ?', trackId).toArray()[0]
  }

  #storedHash(trackId: string, seq: number): string | undefined {
    const query = 'SELECT sha256 FROM chunks WHERE track_id = ? AND seq = ?'
    return this.#sql.exec<{ sha256: string }>(query, trackId, seq).toArray()[0]?.sha256
  }

  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(work)
    this.#queue = run.then(() => {}, () => {})
    return run
  }

  /** Writes the manifest now if it is due. If that fails, the alarm tries again. */
  async #updateManifest(takeId: string): Promise<void> {
    const session = this.#session()
    if (!session.ok) return
    try {
      await this.#enqueue(() => this.#writeManifest(session.sessionId, takeId))
    } catch (error) {
      console.error(error)
      await this.#alarmWithin(REWRITE_MS)
    }
  }

  #changed(takeId: string): void {
    this.#sql.exec('UPDATE takes SET changes = changes + 1 WHERE id = ?', takeId)
  }

  /** For changes that matter only to a take that already has a manifest. */
  async #changedLate(takeId: string): Promise<void> {
    this.#changed(takeId)
    const revision = this.#takeRow(takeId)?.revision ?? 0
    // An upload can go on for hours, and each manifest lists every piece. The last one comes at once.
    if (revision > 0) await this.#alarmWithin(Math.min(REWRITE_MS * 2 ** (revision - 1), MAX_REWRITE_MS))
  }

  async #writeManifest(sessionId: string, takeId: string): Promise<void> {
    const row = this.#takeRow(takeId)
    if (!this.#session().ok || !row) return
    // Only the changes seen here are handled. Those that come during the write need another.
    const handled = () => this.#sql.exec('UPDATE takes SET handled = ? WHERE id = ?', row.changes, takeId)
    const take = this.#load(sessionId, row)
    let status = takeStatus(take)
    if (status === 'waiting') {
      if (row.revision === 0) return void handled()
      // More is on its way, so the manifest that is out there must not go on saying "complete".
      status = 'partial'
    }
    const content = await sha256(JSON.stringify(buildManifest(take, status, 0)))
    if (content === row.written) return void handled()
    // Taken before the write, so that two different manifests never share a number.
    const revision = row.revision + 1
    this.#sql.exec('UPDATE takes SET revision = ? WHERE id = ?', revision, takeId)
    await this.env.BUCKET.put(manifestKey(take), JSON.stringify(buildManifest(take, status, revision), null, 2), {
      httpMetadata: { contentType: 'application/json' },
    })
    const missing = Math.max(0, ...take.tracks.filter(hasContent).map((t) => missingSeqs(t).length)) * CHUNK_SECONDS
    this.#sql.exec('UPDATE takes SET written = ?, status = ?, missing_seconds = ? WHERE id = ?', content, status, missing, takeId)
    handled()
    this.#broadcast('host')
  }

  #load(sessionId: string, row: TakeRow): Take {
    const participants = this.#sql
      .exec<{ id: string; role: Participant['role']; name: string; consent_at_ms: number | null; consent_text_version: number | null; headphones: number }>(
        `SELECT p.*, coalesce(tn.name, p.name) AS name FROM participants p JOIN take_people tp ON tp.participant_id = p.id
         LEFT JOIN take_names tn ON tn.take_id = tp.take_id AND tn.participant_id = p.id WHERE tp.take_id = ? ORDER BY p.rowid`, row.id)
      .toArray()
      .map((p) => ({
        id: p.id,
        role: p.role,
        name: p.name,
        consentAtMs: p.consent_at_ms,
        consentTextVersion: p.consent_text_version,
        headphones: p.headphones === 1,
      }))
    const tracks = this.#sql
      .exec<TrackRow>('SELECT * FROM tracks WHERE take_id = ? ORDER BY rowid', row.id)
      .toArray()
      .map((t) => ({
        id: t.id,
        participantId: t.participant_id,
        kind: t.kind,
        mimeType: t.mime_type,
        startedAtMs: t.started_at_ms,
        reportedSeq: t.reported_seq,
        lastSeq: t.last_seq,
        ended: t.ended,
        clock: t.clock === null ? null : (JSON.parse(t.clock) as StoredTrack['clock']),
        settings: JSON.parse(t.settings) as Record<string, unknown>,
        chunks: this.#sql
          .exec<StoredChunk & Record<string, SqlStorageValue>>(
            'SELECT seq, bytes, sha256, start_ms AS startMs, end_ms AS endMs FROM chunks WHERE track_id = ? ORDER BY seq', t.id)
          .toArray(),
      }))
    return {
      sessionId,
      takeId: row.id,
      recordPressedAtMs: row.record_pressed_at_ms,
      stoppedAtMs: row.stopped_at_ms,
      finished: row.finished === 1,
      participants,
      tracks,
    }
  }

  /** Sets the alarm, unless it goes off sooner anyway. */
  async #alarmWithin(ms: number): Promise<void> {
    const [set, wanted] = [await this.ctx.storage.getAlarm(), Date.now() + ms]
    if (set === null || set > wanted) await this.ctx.storage.setAlarm(wanted)
  }

  /** Deletes all files, and says whether there was a backup among them. */
  async #sweep(): Promise<boolean> {
    const sessionId = this.#sql.exec<{ id: string }>('SELECT id FROM session').one().id
    const hadBackup = await this.#room.sweep(sessionId)
    const takes = this.#sql.exec<TakeRow>('SELECT * FROM takes').toArray()
    const manifests = takes.map((row) => manifestKey(this.#load(sessionId, row)))
    if (manifests.length > 0) await this.env.BUCKET.delete(manifests)
    for (;;) {
      const { objects } = await this.env.BUCKET.list({ prefix: `rec/${sessionId}/`, limit: 1000 })
      if (objects.length === 0) return hadBackup
      await this.env.BUCKET.delete(objects.map((o) => o.key))
    }
  }
}
