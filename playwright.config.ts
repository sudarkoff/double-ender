import { defineConfig } from '@playwright/test'

// Runs against a local Worker and a local bucket, unless E2E_URL and E2E_TOKEN name a deployed
// one. Then the R2_* settings of tools/fetch-take are needed too.
export default defineConfig({
  testDir: 'test/e2e',
  timeout: 180_000,
  fullyParallel: true,
  workers: 5,
  webServer: process.env.E2E_URL ? undefined : {
    command: 'npm run build && npx wrangler dev --port 8799 --var HOST_TOKEN:e2e-token --persist-to test-results/.wrangler-state',
    url: 'http://localhost:8799/',
    reuseExistingServer: false,
  },
})
