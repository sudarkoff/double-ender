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
}
