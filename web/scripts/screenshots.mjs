// Regenerates the README screenshots in ../media from the BUILT site.
//   npm run build && (node scripts/serve-docs.mjs &) && node scripts/screenshots.mjs
// The Evidence shot runs the real chain-97 checks (Zama stack + live client-side encryption), so it needs network.
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';

const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:4174/bastion-vault-zama-bsc/';
const OUT = fileURLToPath(new URL('../../media/', import.meta.url));
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ channel: process.env.PW_CHANNEL ?? 'chrome' });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const unstick = () => page.addStyleTag({ content: '.header{position:static!important}' });
const shot = async (name) => {
  await unstick();
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${OUT}${name}`, fullPage: true, type: 'jpeg', quality: 82 });
  console.log(`media/${name}`);
};

// Owner: re-configure, decrypt caps as the owner, show the ACL matrix
await page.goto(`${BASE}#owner`);
await page.getByTestId('owner-decrypt-per-payment').getByRole('button').click();
await page.getByTestId('owner-decrypt-daily').getByRole('button').click();
await page.getByTestId('owner-decrypt-spent').getByRole('button').click();
await shot('console-owner.jpg');

// Agent: an approved and a rejected payment, policy check graph through the agent's lens
await page.getByTestId('tab-agent').click();
await page.getByTestId('scenario-ok').click();
await page.getByTestId('scenario-overcap').click();
await page.getByTestId('agent-receipts').getByTestId('receipt-1-decrypt').getByRole('button').click();
await page.getByTestId('agent-receipts').getByTestId('receipt-2-decrypt').getByRole('button').click();
await shot('console-agent.jpg');

// Merchant: x402 verification of the approved invoice (receipt #1) → SERVE
await page.getByTestId('tab-merchant').click();
await page.getByTestId('merchant-verify').locator('.chip', { hasText: '#1' }).click();
await page.getByTestId('merchant-verify-submit').click();
await page.getByTestId('merchant-verdict').waitFor();
await page.getByTestId('merchant-receipt-1').getByRole('button').click();
await page.getByTestId('merchant-receipt-2').getByRole('button').click();
await shot('console-merchant.jpg');

// Evidence: live Zama stack on chain 97 + real client-side encryption via Zama's relayer
await page.getByTestId('tab-evidence').click();
await page.getByTestId('zama-stack').getByText('live ✓').waitFor({ timeout: 90_000 });
// The relayer job is async; the SDK times out after 120 s, so retry once on a transient stall.
for (let attempt = 1; attempt <= 2; attempt++) {
  await page.getByTestId('encrypt-selftest-run').click();
  try {
    await page.getByTestId('encrypt-selftest-result').waitFor({ timeout: 150_000 });
    break;
  } catch (e) {
    if (attempt === 2) throw e;
    await page.getByTestId('encrypt-selftest-run').waitFor({ state: 'visible' });
    await page.waitForFunction(
      () => !document.querySelector('[data-testid="encrypt-selftest-run"]')?.hasAttribute('disabled'),
      null,
      { timeout: 60_000 },
    );
  }
}
await shot('console-evidence.jpg');

// Live mode before the deploy (honest "no vault bound" state)
await page.getByTestId('mode-live').click();
await page.getByTestId('tab-owner').click();
await page.getByTestId('live-unbound').waitFor();
await page.setViewportSize({ width: 1440, height: 640 });
await unstick();
await page.screenshot({ path: `${OUT}console-live-pending.jpg`, type: 'jpeg', quality: 82 });
console.log('media/console-live-pending.jpg');

await browser.close();
