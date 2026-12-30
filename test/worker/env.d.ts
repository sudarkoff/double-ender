declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import('../../src/worker/index.ts')
  }
  interface Env {
    BUCKET: R2Bucket
    DEV_TOKEN: string
  }
}
