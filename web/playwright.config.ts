import { defineConfig } from '@playwright/test';

const PORT = 4174;
/** Set BASE_URL to test a deployed site (e.g. the live GitHub Pages URL) instead of the local docs/ server. */
const EXTERNAL = process.env.BASE_URL;

/**
 * Smoke tests run against the BUILT site (../docs) served under the GitHub Pages base path.
 * Uses the locally installed Google Chrome by default (PW_CHANNEL=chromium to use Playwright's bundled build).
 * Network-dependent checks (chain 97 RPC, Zama relayer, external links) are skipped with SKIP_NETWORK=1.
 */
export default defineConfig({
  testDir: './tests',
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: EXTERNAL ?? `http://127.0.0.1:${PORT}/bastion-vault-zama-bsc/`,
    channel: process.env.PW_CHANNEL ?? 'chrome',
    headless: true,
    viewport: { width: 1440, height: 1000 },
  },
  webServer: EXTERNAL
    ? undefined
    : {
        command: `node scripts/serve-docs.mjs`,
        url: `http://127.0.0.1:${PORT}/bastion-vault-zama-bsc/`,
        reuseExistingServer: !process.env.CI,
        timeout: 30_000,
        env: { PORT: String(PORT) },
      },
});
