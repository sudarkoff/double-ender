import type { Library } from './library.ts'
import type { Session } from './session.ts'

export interface Env {
  BUCKET: R2Bucket
  SESSIONS: DurableObjectNamespace<Session>
  /** The built pages. */
  ASSETS: Fetcher
  /** One object that lists the sessions. */
  LIBRARY: DurableObjectNamespace<Library>
  /** A secret for the host's API, until Cloudflare Access replaces it. Without it every request is refused. */
  HOST_TOKEN?: string
  /** Backup recordings of the call. RealtimeKit writes here with a key of its own. */
  BACKUPS: R2Bucket
  /** Secrets for the live call. Without the first three there is no call, without the last two no backup of it. */
  CF_ACCOUNT_ID?: string
  REALTIME_APP_ID?: string
  REALTIME_API_TOKEN?: string
  BACKUP_ACCESS_KEY_ID?: string
  BACKUP_SECRET_ACCESS_KEY?: string
}
