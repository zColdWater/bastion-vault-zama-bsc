import { expect, test, type Page } from '@playwright/test';

const NETWORK = !process.env.SKIP_NETWORK;
/** Origin of the site under test: the local docs/ server, or BASE_URL (e.g. the live GitHub Pages site). */
const ORIGIN = new URL(process.env.BASE_URL ?? 'http://127.0.0.1:4174/').origin;

/** Fails the test on any console error, uncaught exception or same-origin HTTP error. */
function watch(page: Page) {
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console.error: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('response', (r) => {
    if (r.status() >= 400 && r.url().startsWith(ORIGIN)) problems.push(`HTTP ${r.status()} ${r.url()}`);
  });
  page.on('requestfailed', (r) => {
    if (r.url().startsWith('http://127.0.0.1'))
      problems.push(`request failed ${r.url()} ${r.failure()?.errorText ?? ''}`);
  });
  return problems;
}

test.describe('BastionVault console — built site under the GitHub Pages base path', () => {
  test('defaults to the honestly-labelled sandbox when no deployment is published', async ({ page }) => {
    const problems = watch(page);
    await page.goto('./');
    await expect(page.getByTestId('banner-sandbox')).toContainText('Interactive FHEVM Sandbox (Pre-Testnet Deploy)');
    await expect(page.getByTestId('banner-sandbox')).toContainText('pending-faucet');
    await expect(page.getByTestId('mode-sandbox')).toHaveAttribute('aria-pressed', 'true');
    await expect(page).toHaveTitle(/BastionVault Console/);
    expect(problems).toEqual([]);
  });

  test('Owner: encrypt + configure a policy, inspect handles/ACL, decrypt caps as owner', async ({ page }) => {
    const problems = watch(page);
    await page.goto('./#owner');
    await expect(page.getByTestId('owner-policy')).toBeVisible();
    const acl = page.getByTestId('acl-matrix');
    await expect(acl).toContainText('policy.perTxCap');
    await expect(acl).toContainText('policy.spentInWindow');
    await page.getByLabel('Per-payment cap').fill('4.00');
    await page.getByLabel('Daily budget').fill('12.00');
    await page.getByTestId('configure-agent').click();
    await expect(page.getByTestId('owner-tx')).toContainText('configureAgent');
    await expect(page.getByTestId('owner-tx')).toContainText('committed (sandbox)');
    await expect(page.getByTestId('owner-tx')).toContainText('perTxCap');
    await page.getByTestId('owner-decrypt-per-payment').getByRole('button').click();
    await expect(page.getByTestId('owner-decrypt-per-payment')).toContainText('4.00');
    await page.getByTestId('owner-decrypt-daily').getByRole('button').click();
    await expect(page.getByTestId('owner-decrypt-daily')).toContainText('12.00');
    // handle inspector drawer
    await acl.locator('.handle').first().click();
    await expect(page.getByTestId('handle-drawer')).toContainText('euint64');
    await expect(page.getByTestId('handle-drawer')).toContainText('local Hardhat (31337)');
    // pause / revoke
    await page.getByTestId('revoke-agent').click();
    await expect(page.getByTestId('agent-controls')).toContainText('paused / revoked');
    expect(problems).toEqual([]);
  });

  test('Agent: pays within cap, over cap settles encrypted 0 without revert, caps stay hidden', async ({ page }) => {
    const problems = watch(page);
    await page.goto('./#agent');
    await expect(page.getByTestId('agent-identity')).toContainText('not on your ACL');
    await page.getByTestId('scenario-ok').click();
    await expect(page.getByTestId('agent-tx')).toContainText('committed (sandbox)');
    await expect(page.getByTestId('fhe-flow')).toContainText('withinTxCap');
    await expect(page.getByTestId('fhe-flow')).toContainText('approved');
    await expect(page.getByTestId('fhe-card')).toContainText('1,407,096');
    await page.getByTestId('scenario-overcap').click();
    await expect(page.getByTestId('agent-tx')).toContainText('committed (sandbox)'); // no revert
    const receipts = page.getByTestId('agent-receipts');
    await receipts.getByTestId('receipt-1-decrypt').getByRole('button').click();
    await expect(receipts.getByTestId('receipt-1-decrypt')).toContainText('1.25');
    await receipts.getByTestId('receipt-2-decrypt').getByRole('button').click();
    await expect(receipts.getByTestId('receipt-2-decrypt')).toContainText('0.00');
    // replay protection surfaces as a revert
    await page.getByTestId('scenario-replay').click();
    await expect(page.getByTestId('agent-tx')).toContainText('InvoiceAlreadyUsed');
    // lens: public observer sees only ciphertext
    await page.getByRole('button', { name: 'Public observer' }).click();
    await expect(page.getByTestId('fhe-flow')).toContainText('ciphertext');
    expect(problems).toEqual([]);
  });

  test('Merchant: verifies an x402 invoice (SERVE), decrypts settlements and balance', async ({ page }) => {
    const problems = watch(page);
    await page.goto('./#agent');
    await page.getByTestId('scenario-ok').click();
    await expect(page.getByTestId('agent-tx')).toContainText('receipt #1');
    await page.getByTestId('tab-merchant').click();
    await expect(page.getByTestId('merchant-identity')).toContainText('yes');
    await page.getByTestId('merchant-verify').locator('.chip').first().click();
    await page.getByTestId('merchant-verify-submit').click();
    await expect(page.getByTestId('merchant-verdict')).toContainText('SERVE');
    await page.getByTestId('merchant-receipt-1').getByRole('button').click();
    await expect(page.getByTestId('merchant-receipt-1')).toContainText('1.25');
    await page.getByTestId('merchant-balance-decrypt').getByRole('button').click();
    await expect(page.getByTestId('merchant-balance-decrypt')).toContainText('1.25');
    await expect(page.getByTestId('decrypt-client')).toContainText('KMS');
    expect(problems).toEqual([]);
  });

  test('Evidence: recorded local trace, parsed test suites and handle decoder', async ({ page }) => {
    const problems = watch(page);
    await page.goto('./#evidence');
    await expect(page.getByTestId('local-trace')).toContainText('TRACE PASS');
    await expect(page.getByTestId('local-trace')).toContainText('InvoiceAlreadyUsed');
    const suites = page.getByTestId('test-suites');
    await expect(suites).toContainText('15 tests');
    await expect(suites).toContainText('reproduces the measured HCU');
    await page
      .getByLabel('Handle to decode')
      .fill('0xec1d97aede345f866706dbaeece9bfdb3bc17001a50000000000000000610500');
    await expect(page.getByTestId('handle-decoder')).toContainText('BSC testnet (97)');
    await expect(page.getByTestId('handle-decoder')).toContainText('euint64');
    expect(problems).toEqual([]);
  });

  test('Live mode without a deployment shows the unbound state (no fake data)', async ({ page }) => {
    const problems = watch(page);
    await page.goto('./#owner');
    await page.getByTestId('mode-live').click();
    await expect(page.getByTestId('banner-live')).toContainText('BSC Testnet Live Mode');
    await expect(page.getByTestId('live-unbound')).toContainText('pending-faucet');
    await expect(page.getByTestId('live-controls')).toContainText('No EIP-1193 wallet detected');
    expect(problems).toEqual([]);
  });

  test('zero broken links', async ({ page, request }) => {
    const problems = watch(page);
    const hrefs = new Set<string>();
    for (const tab of ['owner', 'agent', 'merchant', 'evidence']) {
      await page.goto(`./#${tab}`);
      await page.waitForLoadState('networkidle');
      for (const h of await page.locator('a[href]').evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).href)))
        hrefs.add(h);
    }
    const results: string[] = [];
    const statuses: string[] = [];
    const fetchStatus = async (href: string) => {
      for (let attempt = 1; ; attempt++) {
        try {
          const res = await request.get(href, { maxRedirects: 5, timeout: 45_000, failOnStatusCode: false });
          return res.status();
        } catch (e) {
          if (attempt >= 2) return `network error: ${(e as Error).message.split('\n')[0]}`;
        }
      }
    };
    for (const href of hrefs) {
      if (href.includes('#') && href.split('#')[0] === page.url().split('#')[0]) continue; // in-page anchor
      if (!href.startsWith(ORIGIN) && !NETWORK) continue;
      const status = await fetchStatus(href);
      statuses.push(`${String(status)} ${href}`);
      // BscScan / Cloudflare answer automated clients with 403; anything else >= 400 is a broken link.
      const botWall = status === 403 && /bscscan\.com/.test(href);
      if (typeof status === 'string' || (status >= 400 && !botWall)) results.push(`${String(status)} ${href}`);
    }
    console.log(statuses.join('\n'));
    console.log(`checked ${hrefs.size} unique links`);
    expect(results).toEqual([]);
    expect(problems).toEqual([]);
  });
});

/**
 * Checks that depend on public infrastructure (chain 97 RPCs, Zama relayer, S3 key/CRS, Sepolia RPC). One retry
 * absorbs a transient third-party stall; the app-level assertions (and zero console errors) still apply on the retry.
 */
test.describe('live network: chain 97 + Zama testnet relayer', () => {
  test.describe.configure({ retries: 1 });

  test('auto-wires Live mode from deployments/bscTestnet.json', async ({ page }) => {
    test.skip(!NETWORK, 'needs chain 97 RPC');
    const problems = watch(page);
    const fake = '0x000000000000000000000000000000000000bEEF';
    await page.route('**/deployments/bscTestnet.json', (route) =>
      route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          network: 'bscTestnet',
          chainId: 97,
          status: 'complete',
          contracts: { BastionVault: fake },
          txs: [{ step: 'deploy BastionVault', hash: `0x${'ab'.repeat(32)}`, block: '1', gasUsed: '2791724' }],
        }),
      }),
    );
    await page.goto('./#owner');
    await expect(page.getByTestId('mode-live')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('live-controls')).toContainText('deployments/bscTestnet.json');
    // The fake address has no code on chain 97 — the console must say so rather than invent state.
    await expect(page.getByTestId('live-controls')).toContainText('No contract code');
    // The deployment record renders exactly what the file says (mocked here, never shipped).
    await page.getByTestId('tab-evidence').click();
    await expect(page.getByTestId('deployment-record')).toContainText('deploy BastionVault');
    await expect(page.getByTestId('deployment-record').locator('a[href*="testnet.bscscan.com/tx/"]')).toHaveCount(1);
    expect(problems).toEqual([]);
  });

  test('live: Zama stack check on chain 97', async ({ page }) => {
    test.skip(!NETWORK, 'needs chain 97 RPC');
    const problems = watch(page);
    await page.goto('./#evidence');
    await page.getByTestId('zama-stack-check').click();
    await expect(page.getByTestId('zama-stack')).toContainText('live ✓', { timeout: 60_000 });
    await expect(page.getByTestId('zama-stack')).toContainText('ACL v0.');
    await expect(page.getByTestId('zama-stack')).toContainText('of 13');
    expect(problems).toEqual([]);
  });

  test('live: real client-side FHE encryption via Zama relayer (browser WASM)', async ({ page }) => {
    test.skip(!NETWORK, 'needs Zama relayer');
    const problems = watch(page);
    await page.goto('./#evidence');
    await page.getByTestId('encrypt-selftest-run').click();
    const result = page.getByTestId('encrypt-selftest-result');
    await expect(result).toBeVisible({ timeout: 150_000 });
    await expect(result).toContainText('euint64');
    await expect(result).toContainText('BSC testnet (97)');
    expect(problems).toEqual([]);
  });

  test('live: browser decryption client (TKMS WASM + transport key pair)', async ({ page }) => {
    test.skip(!NETWORK, 'needs chain 97 RPC for the SDK context');
    const problems = watch(page);
    await page.goto('./#evidence');
    await page.getByTestId('tkms-selftest-run').click();
    const result = page.getByTestId('tkms-selftest-result');
    await expect(result).toBeVisible({ timeout: 150_000 });
    await expect(result).toContainText('TKMS 0.14.3');
    expect(problems).toEqual([]);
  });
});
