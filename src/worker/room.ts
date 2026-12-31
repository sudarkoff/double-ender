import type { Backup } from '../shared/protocol.ts'
import type { Env } from './env.ts'
import { backupFolder, MAX_BACKUP_S, Realtime } from './realtime.ts'

const TOKEN_MS = 24 * 3600_000
const CHECK_MS = 60_000
/**
 * When two people enter an empty meeting within about 0.2 seconds, RealtimeKit often never delivers one of
 * them to the other, and joining again doesn't help. Seen in December 2026 with version 2.2.0.
 */
const APART_MS = 1500

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meeting (id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS call_people (participant_id TEXT PRIMARY KEY, person_id TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS backups (
    take_id TEXT PRIMARY KEY, recording_id TEXT, status TEXT NOT NULL, checked_at_ms INTEGER NOT NULL
  );
`

type BackupRow = { take_id: string; recording_id: string | null; status: 'starting' | 'on' | 'failed' | 'stopped'; checked_at_ms: number }

export interface RoomOptions {
  sql: SqlStorage
  env: () => Env
  /** Keeps the object alive until the work is done. */
  waitUntil(work: Promise<unknown>): void
  /** The take that is running now. */
  runningTake(): string | undefined
  onBackup(): void
  /** A backup may still be running after its take. Someone has to call `sync` again. */
  onLoose(): void
}

/** A session's live call and its backups. Whatever fails here must not touch the recording. */
export class Room {
  readonly #o: RoomOptions
  #meeting: Promise<string> | undefined
  /** When the next person may enter. */
  #nextEntryMs = 0
  /** Backup steps run one after another, so that a Stop can't overtake its start. */
  #queue: Promise<void> = Promise.resolve()

  constructor(options: RoomOptions) {
    this.#o = options
  }

  /** Lets someone into the call. Null when it isn't set up. */
  async join(title: string, person: { id: string; name: string }): Promise<string | null> {
    const realtime = this.#realtime()
    if (!realtime) return null
    this.#meeting ??= this.#findMeeting(realtime, title)
    const meetingId = await this.#meeting.catch((error) => {
      this.#meeting = undefined
      throw error
    })
    const { id, token } = await realtime.addPerson(meetingId, person, Date.now() + TOKEN_MS)
    this.#o.sql.exec('INSERT OR REPLACE INTO call_people VALUES (?, ?)', person.id, id)
    const waitMs = Math.max(this.#nextEntryMs - Date.now(), 0)
    this.#nextEntryMs = Date.now() + waitMs + APART_MS
    await scheduler.wait(waitMs)
    return token
  }

  putOut(participantId: string): void {
    const meetingId = this.#meetingId()
    const row = this.#o.sql.exec<{ person_id: string }>('SELECT person_id FROM call_people WHERE participant_id = ?', participantId).toArray()[0]
    if (meetingId && row) this.#background((realtime) => realtime.removePerson(meetingId, row.person_id))
  }

  empty(): void {
    const meetingId = this.#meetingId()
    if (meetingId) this.#background((realtime) => realtime.empty(meetingId))
  }

  /** How the backup of the running take is doing. */
  get backup(): Backup {
    const takeId = this.#o.runningTake()
    if (!takeId || !this.#realtime()?.canBackUp) return 'off'
    const status = this.#rows().find((row) => row.take_id === takeId)?.status ?? 'starting'
    return status === 'stopped' ? 'failed' : status
  }

  /** Makes the backups match the takes. Without `now` it looks only once a minute. */
  async sync(sessionId: string, now = false): Promise<void> {
    const takeId = this.#o.runningTake()
    const due = this.#rows().some((row) => Date.now() - row.checked_at_ms > CHECK_MS && (row.take_id === takeId || row.status !== 'stopped'))
    if (!now && !due) return
    const realtime = this.#realtime()
    if (!realtime?.canBackUp) return
    this.#queue = this.#queue.then(() => this.#sync(realtime, sessionId)).catch(console.error)
    this.#o.waitUntil(this.#queue)
    await this.#queue
  }

  /** Whether a backup may still be running after its take. None outlives its own time limit. */
  get isLoose(): boolean {
    if (!this.#realtime()?.canBackUp) return false
    const takeId = this.#o.runningTake()
    this.#o.sql.exec(SCHEMA)
    const loose = this.#o.sql.exec(
      "SELECT 1 FROM backups JOIN takes ON takes.id = take_id WHERE backups.status != 'stopped' AND take_id != ? AND record_pressed_at_ms > ?",
      takeId ?? '', Date.now() - MAX_BACKUP_S * 1000 - 3600_000,
    )
    return loose.toArray().length > 0
  }

  /** Deletes the backups' files, and says whether there were any. */
  async sweep(sessionId: string): Promise<boolean> {
    const { BACKUPS } = this.#o.env()
    for (let found = false; ; found = true) {
      const { objects } = await BACKUPS.list({ prefix: `${backupFolder(sessionId)}/`, limit: 1000 })
      if (objects.length === 0) return found
      await BACKUPS.delete(objects.map((o) => o.key))
    }
  }

  async #sync(realtime: Realtime, sessionId: string): Promise<void> {
    const meetingId = this.#meetingId()
    const takeId = this.#o.runningTake()
    for (const row of this.#rows()) {
      if (row.take_id === takeId || row.status === 'stopped') continue
      this.#save({ ...row, checked_at_ms: Date.now() })
      try {
        const id = row.recording_id ?? (meetingId && (await realtime.activeBackup(meetingId)))
        if (id) await realtime.stopBackup(id).catch(async (error) => {
          // One that has ended by itself can't be stopped, and needn't be.
          if (await realtime.isRunning(id)) throw error
        })
        this.#save({ ...row, status: 'stopped' })
      } catch (error) {
        // The next check tries again.
        console.error(error)
      }
    }
    if (this.isLoose) this.#o.onLoose()
    if (!takeId) return
    const row = this.#rows().find((r) => r.take_id === takeId)
    this.#save({ take_id: takeId, recording_id: row?.recording_id ?? null, status: row?.status ?? 'starting', checked_at_ms: Date.now() })
    try {
      if (row?.status === 'on' && row.recording_id) {
        // When there is no answer, nothing is known to have changed.
        const isRunning = await realtime.isRunning(row.recording_id).catch((error) => (console.error(error), true))
        if (isRunning) return
      }
      if (!meetingId) throw new Error('Nobody has joined the call')
      let id: string | null
      try {
        id = await realtime.startBackup(meetingId, sessionId, takeId)
      } catch (error) {
        // It may have started although its answer never came.
        id = await realtime.activeBackup(meetingId)
        if (!id) throw error
      }
      this.#save({ take_id: takeId, recording_id: id, status: 'on', checked_at_ms: Date.now() })
    } catch (error) {
      console.error(error)
      this.#save({ take_id: takeId, recording_id: null, status: 'failed', checked_at_ms: Date.now() })
    }
    this.#o.onBackup()
  }

  #realtime(): Realtime | null {
    return Realtime.from(this.#o.env())
  }

  #background(work: (realtime: Realtime) => Promise<void>): void {
    const realtime = this.#realtime()
    if (realtime) this.#o.waitUntil(work(realtime).catch(console.error))
  }

  async #findMeeting(realtime: Realtime, title: string): Promise<string> {
    const known = this.#meetingId()
    if (known) return known
    const id = await realtime.createMeeting(title)
    this.#o.sql.exec('INSERT INTO meeting VALUES (?)', id)
    return id
  }

  #meetingId(): string | undefined {
    // Sessions made before there were calls don't have these tables.
    this.#o.sql.exec(SCHEMA)
    return this.#o.sql.exec<{ id: string }>('SELECT id FROM meeting').toArray()[0]?.id
  }

  #rows(): BackupRow[] {
    this.#o.sql.exec(SCHEMA)
    return this.#o.sql.exec<BackupRow>('SELECT * FROM backups').toArray()
  }

  #save(row: BackupRow): void {
    this.#o.sql.exec('INSERT OR REPLACE INTO backups VALUES (?, ?, ?, ?)', row.take_id, row.recording_id, row.status, row.checked_at_ms)
  }
}
