import type { Session } from './session.ts'

export interface Env {
  BUCKET: R2Bucket
  SESSIONS: DurableObjectNamespace<Session>
  /** A secret for the host's API, until Cloudflare Access replaces it. Without it every request is refused. */
  HOST_TOKEN?: string
}
