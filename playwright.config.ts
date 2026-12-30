import { defineConfig } from '@playwright/test'

// Runs against a local Worker and a local bucket. Nothing leaves this computer.
export default defineConfig({
  testDir: 'test/e2e',
  timeout: 180_000,
  fullyParallel: true,
  workers: 3,
  webServer: {
    command: 'npm run build && npx wrangler dev --port 8799 --var DEV_TOKEN:e2e-token --persist-to test-results/.wrangler-state',
    url: 'http://localhost:8799/',
    reuseExistingServer: false,
  },
})
