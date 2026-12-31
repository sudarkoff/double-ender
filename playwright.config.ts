import { defineConfig } from '@playwright/test'

// Runs against a local Worker and a local bucket, unless E2E_URL and E2E_TOKEN name a deployed
// one. Then the R2_* settings of tools/fetch-take are needed too.
// CALL_ENV names a file with the settings of the live call, and turns on the tests in call.spec.ts.
export default defineConfig({
  testDir: 'test/e2e',
  timeout: 180_000,
  fullyParallel: true,
  // Each test runs two Chromes that encode video.
  workers: 3,
  webServer: process.env.E2E_URL ? undefined : {
    command: 'npm run build && npx wrangler dev --port 8799 --var HOST_TOKEN:e2e-token --persist-to test-results/.wrangler-state' + (process.env.CALL_ENV ? ` --env-file ${process.env.CALL_ENV}` : ''),
    url: 'http://localhost:8799/host',
    reuseExistingServer: false,
  },
})
