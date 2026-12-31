declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import('../../src/worker/index.ts')
  }
  interface Env {
    BUCKET: R2Bucket
    SESSIONS: DurableObjectNamespace<import('../../src/worker/session.ts').Session>
    ASSETS: Fetcher
    LIBRARY: DurableObjectNamespace<import('../../src/worker/library.ts').Library>
    HOST_TOKEN: string
    BACKUPS: R2Bucket
  }
}
