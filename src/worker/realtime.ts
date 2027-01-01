import type { Env } from './env.ts'

const TIMEOUT_MS = 10_000
const PRESET = 'speaker'
/** Longer than any take should be, so that a forgotten backup can't cost much. */
export const MAX_BACKUP_S = 6 * 3600
const DEFAULT_BACKUP_BUCKET = 'double-ender-backups'

/** Where a session's backups are in their bucket. */
export const backupFolder = (sessionId: string) => `call/${sessionId}`

/** RealtimeKit's REST API: who is in a call, and recording it. */
class RequestError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const isNotFound = (error: unknown) => error instanceof RequestError && error.status === 404

export class Realtime {
  readonly #account: string
  readonly #app: string
  readonly #token: string
  readonly #backupKey: { access_key: string; secret: string } | null
  readonly #backupBucket: string

  private constructor(account: string, app: string, token: string, backupKey: { access_key: string; secret: string } | null, backupBucket: string) {
    this.#account = account
    this.#app = app
    this.#token = token
    this.#backupKey = backupKey
    this.#backupBucket = backupBucket
  }

  /** Null when the live call isn't set up. Recording works without it. */
  static from(env: Env): Realtime | null {
    const { CF_ACCOUNT_ID, REALTIME_APP_ID, REALTIME_API_TOKEN, BACKUP_ACCESS_KEY_ID, BACKUP_SECRET_ACCESS_KEY } = env
    if (!CF_ACCOUNT_ID || !REALTIME_APP_ID || !REALTIME_API_TOKEN) return null
    const key = BACKUP_ACCESS_KEY_ID && BACKUP_SECRET_ACCESS_KEY ? { access_key: BACKUP_ACCESS_KEY_ID, secret: BACKUP_SECRET_ACCESS_KEY } : null
    return new Realtime(CF_ACCOUNT_ID, REALTIME_APP_ID, REALTIME_API_TOKEN, key, env.BACKUP_BUCKET ?? DEFAULT_BACKUP_BUCKET)
  }

  get canBackUp(): boolean {
    return this.#backupKey !== null
  }

  async createMeeting(title: string): Promise<string> {
    return (await this.#request<{ id: string }>('POST', '/meetings', { title })).id
  }

  /** Someone who is added again stays the same person and gets a new token. */
  addPerson(meetingId: string, person: { id: string; name: string }, expiresAtMs: number): Promise<{ id: string; token: string }> {
    return this.#request('POST', `/meetings/${meetingId}/participants`, {
      name: person.name,
      preset_name: PRESET,
      custom_participant_id: person.id,
      token: { expires_on: new Date(expiresAtMs).toISOString() },
    })
  }

  /** Puts someone out, and makes their token useless. */
  async removePerson(meetingId: string, id: string): Promise<void> {
    const results = await Promise.allSettled([
      this.#request('DELETE', `/meetings/${meetingId}/participants/${id}`),
      this.#request('POST', `/meetings/${meetingId}/active-session/kick`, { participant_ids: [id] }),
    ])
    // Not found means that they are out already.
    for (const result of results) if (result.status === 'rejected' && !isNotFound(result.reason)) throw result.reason
  }

  async startBackup(meetingId: string, sessionId: string, takeId: string): Promise<string> {
    const { id } = await this.#request<{ id: string }>('POST', '/recordings', {
      meeting_id: meetingId,
      file_name_prefix: `${sessionId}_${takeId}`,
      max_seconds: MAX_BACKUP_S,
      // No second copy with Cloudflare.
      realtimekit_bucket_config: { enabled: false },
      storage_config: { type: 'cloudflare', account_id: this.#account, bucket: this.#backupBucket, ...this.#backupKey, path: backupFolder(sessionId) },
    })
    return id
  }

  /** The backup that is running now, if any. */
  async activeBackup(meetingId: string): Promise<string | null> {
    return (await this.#find<{ id: string }>(`/recordings/active-recording/${meetingId}`))?.id ?? null
  }

  async stopBackup(id: string): Promise<void> {
    await this.#request('PUT', `/recordings/${id}`, { action: 'stop' })
  }

  /** After its end, a backup's file still has to be uploaded. */
  async backupState(id: string): Promise<'running' | 'uploading' | 'over'> {
    const recording = await this.#find<{ status: string }>(`/recordings/${id}`)
    if (recording === null) return 'over'
    if (recording.status === 'UPLOADING') return 'uploading'
    return ['INVOKED', 'RECORDING', 'PAUSED'].includes(recording.status) ? 'running' : 'over'
  }

  /** Null only when RealtimeKit says that there is no such thing. */
  async #find<T>(path: string): Promise<T | null> {
    try {
      return await this.#request<T>('GET', path)
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
  }

  async #request<T>(method: string, path: string, body?: object): Promise<T> {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${this.#account}/realtime/kit/${this.#app}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.#token}`, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const text = await response.text()
    // An answer that worked may hold a token, so only failures are quoted.
    if (!response.ok) throw new RequestError(response.status, `RealtimeKit ${method} ${path}: ${response.status} ${text.slice(0, 300)}`)
    return text ? (JSON.parse(text) as { data: T }).data : (undefined as T)
  }
}
