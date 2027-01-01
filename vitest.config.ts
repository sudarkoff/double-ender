import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'recorder', include: ['test/{recorder,tools,web}/**/*.test.ts'], environment: 'node' } },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './wrangler.jsonc' },
            miniflare: {
              bindings: {
                HOST_TOKEN: 'host-token',
                CF_ACCOUNT_ID: 'account',
                REALTIME_APP_ID: 'app',
                REALTIME_API_TOKEN: 'api-token',
                BACKUP_ACCESS_KEY_ID: 'backup-key',
                BACKUP_SECRET_ACCESS_KEY: 'backup-secret',
                BACKUP_BUCKET: 'my-backups',
              },
            },
          }),
        ],
        test: { name: 'worker', include: ['test/worker/**/*.test.ts'] },
      },
    ],
  },
})
