import { DurableObject } from 'cloudflare:workers'
import type { TrackRecord } from '../recorder/types.ts'
import type { Env } from './env.ts'
import { buildManifest, manifestKey, type Participant, type StoredChunk, type StoredTrack, type Take, takeStatus, trackPrefix } from './manifest.ts'

/** Proves who is asking: the secret their browser got on joining. */
export interface Caller {
  secret: string
}
export type Refusal = { ok: false; status: 400 | 401 | 403 | 404 | 409 | 410 }
export type Answer<T = object> = ({ ok: true } & T) | Refusal

/** Changes that come after the manifest are gathered for this long. A failed write is tried again after it too. */
const REWRITE_MS = 10_000
const SECOND_SWEEP_MS = 10 * 60_000
/** About 110 hours of recording. It bounds the work a wrong number can cause. */
const MAX_SEQ = 100_000

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, created_at_ms INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS participants (
    id TEXT PRIMARY KEY, role TEXT NOT NULL, name TEXT NOT NULL, secret_hash TEXT NOT NULL UNIQUE,
    consent_at_ms INTEGER, consent_text_version INTEGER, headphones INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS takes (
    id TEXT PRIMARY KEY, record_pressed_at_ms INTEGER NOT NULL, stopped_at_ms INTEGER, finished INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0, written TEXT, changes INTEGER NOT NULL DEFAULT 0, handled INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS take_people (take_id TEXT NOT NULL, participant_id TEXT NOT NULL, PRIMARY KEY (take_id, participant_id));
  CREATE TABLE IF NOT EXISTS tracks (
    id TEXT PRIMARY KEY, take_id TEXT NOT NULL, participant_id TEXT NOT NULL, kind TEXT NOT NULL, mime_type TEXT NOT NULL,
    started_at_ms REAL, reported_seq INTEGER NOT NULL DEFAULT -1, last_seq INTEGER NOT NULL DEFAULT -1, ended TEXT,
    settings TEXT NOT NULL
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
}

const refuse = (status: Refusal['status']): Refusal => ({ ok: false, status })
const OK = { ok: true } as const
const isSeq = (n: number, min = 0) => Number.isInteger(n) && n >= min && n <= MAX_SEQ

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
const random = () => hex(crypto.getRandomValues(new Uint8Array(16)))
const sha256 = async (text: string) =>
  hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))))

/** One recording session: its people, takes, tracks and chunks. */
export class Session extends DurableObject<Env> {
  readonly #sql = this.ctx.storage.sql
  /** Manifest writes and deletion run one after another. */
  #queue: Promise<void> = Promise.resolve()

  async create(sessionId: string): Promise<void> {
    this.#sql.exec(SCHEMA)
    this.#sql.exec('INSERT OR IGNORE INTO session (id, created_at_ms) VALUES (?, ?)', sessionId, Date.now())
  }

  async addParticipant(p: { role: 'host' | 'guest'; name: string }): Promise<Answer<{ participantId: string; secret: string }>> {
    const secret = random()
    const secretHash = await sha256(secret)
    const session = this.#session()
    if (!session.ok) return session
    const participantId = `p_${random()}`
    this.#sql.exec('INSERT INTO participants (id, role, name, secret_hash) VALUES (?, ?, ?, ?)', participantId, p.role, p.name, secretHash)
    return { ok: true, participantId, secret }
  }

  /** Everyone added so far is in the take. */
  async startTake(): Promise<Answer<{ takeId: string }>> {
    const session = this.#session()
    if (!session.ok) return session
    const running = this.#sql.exec('SELECT id FROM takes WHERE stopped_at_ms IS NULL').toArray()
    const people = this.#sql.exec('SELECT id FROM participants').toArray()
    if (running.length > 0 || people.length === 0) return refuse(409)
    const takeId = `t_${random()}`
    this.#sql.exec('INSERT INTO takes (id, record_pressed_at_ms) VALUES (?, ?)', takeId, Date.now())
    this.#sql.exec('INSERT INTO take_people SELECT ?, id FROM participants', takeId)
    return { ok: true, takeId }
  }

  async stopTake(takeId: string): Promise<Answer> {
    const session = this.#session()
    if (!session.ok) return session
    if (!this.#takeRow(takeId)) return refuse(404)
    this.#sql.exec('UPDATE takes SET stopped_at_ms = ? WHERE id = ? AND stopped_at_ms IS NULL', Date.now(), takeId)
    this.#changed(takeId)
    await this.#updateManifest(takeId)
    return OK
  }

  /** Settles for what has arrived, in every take that has been stopped. Again, it retries manifests that failed. */
  async finish(): Promise<Answer> {
    const session = this.#session()
    if (!session.ok) return session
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
    if (!this.#takeRow(t.takeId)) return refuse(404)
    const existing = this.#trackRow(t.trackId)
    if (existing && existing.participant_id !== who.participantId) return refuse(403)
    if (t.participantId !== who.participantId) return refuse(403)
    if (existing && (existing.take_id !== t.takeId || existing.kind !== t.kind)) return refuse(409)
    // The end is only ever set by completeTrack, so a late repeat can't reopen a track.
    this.#sql.exec(
      `INSERT INTO tracks (id, take_id, participant_id, kind, mime_type, started_at_ms, settings) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET mime_type = excluded.mime_type, 
         started_at_ms = coalesce(excluded.started_at_ms, started_at_ms), settings = excluded.settings`,
      t.trackId, t.takeId, who.participantId, t.kind, t.mimeType, t.startedAtMs, JSON.stringify(t.settings),
    )
    this.#sql.exec('INSERT OR IGNORE INTO take_people VALUES (?, ?)', t.takeId, who.participantId)
    if (!existing) await this.#changedLate(t.takeId)
    return OK
  }

  /** A chunk exists in the browser, whether or not it is saved yet. */
  async reportSeq(caller: Caller, trackId: string, seq: number): Promise<Answer> {
    const track = await this.#ownTrack(caller, trackId)
    if (!track.ok) return track
    if (!isSeq(seq)) return refuse(400)
    this.#sql.exec('UPDATE tracks SET reported_seq = max(reported_seq, ?) WHERE id = ?', seq, trackId)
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
    const key = trackPrefix(track.sessionId, take_id, participant_id, trackId) + String(seq).padStart(8, '0')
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
    await this.#updateManifest(track.row.take_id)
    return OK
  }

  /** Deletes the session's files for good. It can be called again if it failed. */
  async remove(): Promise<Answer> {
    const session = this.#session()
    if (!session.ok && session.status !== 410) return session
    this.#sql.exec('UPDATE session SET deleted = 1')
    // The alarm finishes the job if this stops halfway, and catches uploads that were under way.
    await this.ctx.storage.setAlarm(Date.now() + SECOND_SWEEP_MS)
    await this.#enqueue(() => this.#sweep())
    return OK
  }

  override async alarm(): Promise<void> {
    const session = this.#session()
    if (!session.ok) {
      if (session.status !== 410) return
      try {
        await this.#enqueue(() => this.#sweep())
      } catch (error) {
        // Cloudflare gives up on an alarm that keeps failing, so a new one is set instead.
        console.error(error)
        await this.ctx.storage.setAlarm(Date.now() + SECOND_SWEEP_MS)
      }
      return
    }
    for (const { id } of this.#sql.exec<{ id: string }>('SELECT id FROM takes WHERE handled < changes').toArray()) {
      await this.#updateManifest(id)
    }
  }

  #session(): Answer<{ sessionId: string }> {
    // Only create() makes the tables, so asking about a made-up session stores nothing.
    if (this.#sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'session'").toArray().length === 0) return refuse(404)
    const row = this.#sql.exec<{ id: string; deleted: number }>('SELECT id, deleted FROM session').toArray()[0]
    if (!row) return refuse(404)
    return row.deleted ? refuse(410) : { ok: true, sessionId: row.id }
  }

  async #authorize(caller: Caller): Promise<Answer<{ sessionId: string; participantId: string }>> {
    const hash = await sha256(caller.secret)
    const session = this.#session()
    if (!session.ok) return session
    const row = this.#sql.exec<{ id: string }>('SELECT id FROM participants WHERE secret_hash = ?', hash).toArray()[0]
    return row ? { ok: true, sessionId: session.sessionId, participantId: row.id } : refuse(401)
  }

  async #ownTrack(caller: Caller, trackId: string): Promise<Answer<{ sessionId: string; row: TrackRow }>> {
    const who = await this.#authorize(caller)
    if (!who.ok) return who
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

  #enqueue(work: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(work)
    this.#queue = run.catch(() => {})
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
      await this.#rewriteLater()
    }
  }

  #changed(takeId: string): void {
    this.#sql.exec('UPDATE takes SET changes = changes + 1 WHERE id = ?', takeId)
  }

  /** For changes that matter only to a take that already has a manifest. */
  async #changedLate(takeId: string): Promise<void> {
    this.#changed(takeId)
    if ((this.#takeRow(takeId)?.revision ?? 0) > 0) await this.#rewriteLater()
  }

  async #rewriteLater(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + REWRITE_MS)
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
    this.#sql.exec('UPDATE takes SET written = ? WHERE id = ?', content, takeId)
    handled()
  }

  #load(sessionId: string, row: TakeRow): Take {
    const participants = this.#sql
      .exec<{ id: string; role: Participant['role']; name: string; consent_at_ms: number | null; consent_text_version: number | null; headphones: number }>(
        'SELECT p.* FROM participants p JOIN take_people tp ON tp.participant_id = p.id WHERE tp.take_id = ? ORDER BY p.rowid', row.id)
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
        clock: null,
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

  async #sweep(): Promise<void> {
    const sessionId = this.#sql.exec<{ id: string }>('SELECT id FROM session').one().id
    const takes = this.#sql.exec<TakeRow>('SELECT * FROM takes').toArray()
    const manifests = takes.map((row) => manifestKey(this.#load(sessionId, row)))
    if (manifests.length > 0) await this.env.BUCKET.delete(manifests)
    for (;;) {
      const { objects } = await this.env.BUCKET.list({ prefix: `rec/${sessionId}/`, limit: 1000 })
      if (objects.length === 0) return
      await this.env.BUCKET.delete(objects.map((o) => o.key))
    }
  }
}
