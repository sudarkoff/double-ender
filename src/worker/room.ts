import type { Backup } from '../shared/protocol.ts'
import type { Env } from './env.ts'
import { backupFolder, MAX_BACKUP_S, Realtime } from './realtime.ts'

const TOKEN_MS = 24 * 3600_000
/** By then every token has long expired. */
const KEEP_TRYING_MS = 7 * TOKEN_MS
const CHECK_MS = 60_000
/**
 * When two people enter an empty meeting within about 0.2 seconds, RealtimeKit often never delivers one of
 * them to the other, and joining again doesn't help. Seen in December 2026 with version 2.2.0.
 */
const APART_MS = 1500

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meeting (id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS call_people (
    person_id TEXT PRIMARY KEY, participant_id TEXT NOT NULL, out_at_ms INTEGER
  );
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
    // Otherwise an old token would work again, and the removal would hit the new visit.
    await this.#removeOut(person.id)
    const { id, token } = await realtime.addPerson(meetingId, person, Date.now() + TOKEN_MS)
    this.#o.sql.exec('INSERT OR REPLACE INTO call_people VALUES (?, ?, NULL)', id, person.id)
    const waitMs = Math.max(this.#nextEntryMs - Date.now(), 0)
    this.#nextEntryMs = Date.now() + waitMs + APART_MS
    await scheduler.wait(waitMs)
    return token
  }

  /** Makes someone's token useless, or everyone's. It is tried until it worked. */
  putOut(participantId?: string): void {
    this.#o.sql.exec(SCHEMA)
    this.#o.sql.exec('UPDATE call_people SET out_at_ms = ? WHERE out_at_ms IS NULL AND participant_id = coalesce(?, participant_id)', Date.now(), participantId ?? null)
    this.#o.waitUntil(this.#removeOut().catch(console.error))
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

  /** Whether someone still has to be put out, or a backup of an earlier take may not be over. */
  get isLoose(): boolean {
    return this.#realtime() !== null && (this.#peopleOut().some((p) => p.atMs > Date.now() - KEEP_TRYING_MS) || this.#hasLooseBackup())
  }

  /** Tries again what is still open. */
  async tidy(sessionId: string): Promise<void> {
    await Promise.all([this.#removeOut().catch(console.error), this.sync(sessionId, true)])
  }

  /** Forgets who was in the call. Only once nothing is loose any more. */
  clear(): void {
    this.#o.sql.exec(SCHEMA)
    for (const table of ['meeting', 'call_people', 'backups']) this.#o.sql.exec(`DELETE FROM ${table}`)
    this.#meeting = undefined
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
        // One that has ended by itself can't be stopped, and needn't be.
        if (id) await realtime.stopBackup(id).catch(console.error)
        const isOver = !id || (await realtime.backupState(id)) === 'over'
        this.#save({ ...row, recording_id: id || null, status: isOver ? 'stopped' : row.status, checked_at_ms: Date.now() })
      } catch (error) {
        // The next check tries again.
        console.error(error)
      }
    }
    if (this.#hasLooseBackup()) this.#o.onLoose()
    if (!takeId) return
    const row = this.#rows().find((r) => r.take_id === takeId)
    this.#save({ take_id: takeId, recording_id: row?.recording_id ?? null, status: row?.status ?? 'starting', checked_at_ms: Date.now() })
    try {
      if (row?.status === 'on' && row.recording_id) {
        // When there is no answer, nothing is known to have changed.
        const state = await realtime.backupState(row.recording_id).catch((error) => (console.error(error), 'running'))
        if (state === 'running') return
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

  #hasLooseBackup(): boolean {
    this.#o.sql.exec(SCHEMA)
    // None outlives its own time limit.
    const loose = this.#o.sql.exec(
      "SELECT 1 FROM backups JOIN takes ON takes.id = take_id WHERE backups.status != 'stopped' AND take_id != ? AND record_pressed_at_ms > ?",
      this.#o.runningTake() ?? '', Date.now() - MAX_BACKUP_S * 1000 - 3600_000,
    )
    return this.#realtime()?.canBackUp === true && loose.toArray().length > 0
  }

  /** The people whose tokens have to be made useless. */
  #peopleOut(participantId?: string): { id: string; atMs: number }[] {
    this.#o.sql.exec(SCHEMA)
    return this.#o.sql.exec<{ id: string; atMs: number }>(
      'SELECT person_id AS id, out_at_ms AS atMs FROM call_people WHERE out_at_ms IS NOT NULL AND participant_id = coalesce(?, participant_id)',
      participantId ?? null,
    ).toArray()
  }

  async #removeOut(participantId?: string): Promise<void> {
    const [realtime, meetingId, people] = [this.#realtime(), this.#meetingId(), this.#peopleOut(participantId)]
    if (!realtime || !meetingId || people.length === 0) return
    const results = await Promise.allSettled(people.map(async ({ id }) => {
      await realtime.removePerson(meetingId, id)
      this.#o.sql.exec('DELETE FROM call_people WHERE person_id = ?', id)
    }))
    const failed = results.find((r) => r.status === 'rejected')
    if (!failed) return
    if (this.isLoose) this.#o.onLoose()
    throw failed.reason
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
