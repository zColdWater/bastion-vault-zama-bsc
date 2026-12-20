import { useState } from 'react';
import { keccak256, toHex, type Hex } from 'viem';

import { useConsole } from '../components/context';
import { DecryptCell } from '../components/fhe';
import { usePersona } from '../components/persona';
import { Badge, Button, Card, Field, HandleChip, Notice, useAction, useAsync } from '../components/ui';
import { ACTOR_LABELS, SANDBOX_ACTORS } from '../lib/actors';
import { isAclError, type ReceiptView } from '../lib/backend';
import { errorMessage, fmtTime, fmtUsd, parseUsd, shortHex } from '../lib/format';

interface Verdict {
  receipt?: ReceiptView;
  value?: bigint;
  price: bigint;
  error?: string;
}

export function MerchantView() {
  const { backend, source, inspect } = useConsole();
  const sandbox = backend.mode === 'sandbox';
  const { actor, picker } = usePersona([
    { key: 'merchant', label: ACTOR_LABELS.merchant, address: SANDBOX_ACTORS.merchant },
    { key: 'merchant2', label: ACTOR_LABELS.merchant2, address: SANDBOX_ACTORS.merchant2 },
  ]);
  const allowlisted = useAsync(async () => (actor ? backend.isMerchant(actor) : undefined), [backend.version, actor]);
  const receipts = useAsync(() => backend.receipts(), [backend.version]);
  const mine = (receipts.data ?? []).filter((r) => actor && r.merchant.toLowerCase() === actor.toLowerCase());
  const acl = useAsync(
    async () => (actor ? Promise.all(mine.map((r) => backend.isAllowed(r.amount, actor))) : []),
    [backend.version, actor, mine.map((r) => r.amount).join(',')],
  );
  const balance = useAsync(async () => (actor ? backend.balanceHandle(actor) : undefined), [backend.version, actor]);

  const [invoice, setInvoice] = useState('');
  const [price, setPrice] = useState('1.25');
  const [verdict, setVerdict] = useState<Verdict>();
  const act = useAction();

  const verify = () =>
    act.run(async (p) => {
      if (!actor) throw new Error('No merchant identity');
      const priceUnits = parseUsd(price);
      const id: Hex = /^0x[0-9a-fA-F]{64}$/.test(invoice.trim())
        ? (invoice.trim() as Hex)
        : keccak256(toHex(invoice.trim()));
      p('receiptIdOfInvoice(invoiceId)…');
      const rid = await backend.receiptIdOfInvoice(id);
      if (rid === 0) {
        setVerdict({
          price: priceUnits,
          error: 'No payment recorded for this invoice id → respond 402 Payment Required.',
        });
        return;
      }
      const receipt = (await backend.receipts()).find((r) => r.id === rid);
      if (!receipt) throw new Error(`Receipt #${String(rid)} not found`);
      if (receipt.merchant.toLowerCase() !== actor.toLowerCase()) {
        setVerdict({ receipt, price: priceUnits, error: 'This invoice paid a different merchant → 402.' });
        return;
      }
      try {
        const [value] = await backend.decrypt(actor, [receipt.amount], 'vault', p);
        setVerdict({ receipt, value, price: priceUnits });
      } catch (e) {
        setVerdict({
          receipt,
          price: priceUnits,
          error: isAclError(e) ? `ACL denied: ${errorMessage(e)}` : errorMessage(e),
        });
      }
    });

  const serve = verdict?.value !== undefined && verdict.value >= verdict.price && verdict.value > 0n;

  return (
    <div className="grid">
      <div className="stack">
        <Card
          title="Merchant identity"
          subtitle="A merchant sees only what it was paid — never caps, budgets or other merchants’ receipts."
          testId="merchant-identity"
        >
          {picker}
          <div className="small">
            Allowlisted by the vault:{' '}
            {allowlisted.data === undefined ? (
              '…'
            ) : allowlisted.data ? (
              <Badge tone="ok">yes</Badge>
            ) : (
              <Badge tone="warn">no — agents cannot pay this address</Badge>
            )}
          </div>
        </Card>

        <Card
          title={
            <>
              x402 invoice verification <Badge tone="gold">serve or 402</Badge>
            </>
          }
          subtitle="Before serving a paid API call, the merchant server looks up the receipt for the invoice and user-decrypts the settled amount."
          testId="merchant-verify"
        >
          <div className="form-row">
            <Field label="Invoice reference or id" hint="the same string the agent paid, or its keccak256 id">
              <input
                value={invoice}
                onChange={(e) => setInvoice(e.target.value)}
                placeholder="x402:GET /v1/scan#1-…"
                aria-label="Invoice reference"
              />
            </Field>
            <Field label="Price of the request">
              <div className="input-usd">
                <input value={price} onChange={(e) => setPrice(e.target.value)} aria-label="Price" />
              </div>
            </Field>
          </div>
          {mine.length > 0 ? (
            <div className="chips">
              <span className="muted small">Recent invoices paid to you:</span>
              {mine.slice(0, 4).map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className="chip"
                  onClick={() => setInvoice(r.invoiceId)}
                  title={r.invoiceId}
                >
                  #{r.id} {shortHex(r.invoiceId, 4, 4)}
                </button>
              ))}
            </div>
          ) : null}
          <div className="btn-row">
            <Button
              variant="primary"
              busy={act.busy}
              disabled={!invoice.trim()}
              onClick={verify}
              data-testid="merchant-verify-submit"
            >
              🔍 Look up &amp; decrypt
            </Button>
            {act.status ? <span className="status-line">{act.status}</span> : null}
          </div>
          {verdict ? (
            <div className={`verdict ${serve ? 'serve' : 'deny'}`} data-testid="merchant-verdict">
              <div className="verdict-big">{serve ? '✅ SERVE' : '⛔ 402'}</div>
              <div className="small">
                {verdict.receipt ? (
                  <>
                    Receipt #{verdict.receipt.id} ·{' '}
                    <HandleChip handle={verdict.receipt.amount} source={source} onInspect={inspect} />
                    <br />
                  </>
                ) : null}
                {verdict.value !== undefined ? (
                  <>
                    Decrypted <b>{fmtUsd(verdict.value)}</b> vs price <b>{fmtUsd(verdict.price)}</b>.{' '}
                    {verdict.value === 0n
                      ? 'The payment settled 0: rejected by the hidden policy or unfunded — the reason stays private.'
                      : serve
                        ? 'Paid in full.'
                        : 'Underpaid.'}
                  </>
                ) : (
                  verdict.error
                )}
              </div>
            </div>
          ) : null}
        </Card>

        <Card
          title="My confidential token balance"
          subtitle="ERC-7984 balance handle, decryptable by its holder only."
          testId="merchant-balance"
        >
          {balance.data ? (
            <div className="btn-row">
              <HandleChip handle={balance.data} source={source} onInspect={inspect} />
              <DecryptCell handle={balance.data} actor={actor} contract="token" testId="merchant-balance-decrypt" />
            </div>
          ) : (
            <p className="muted">…</p>
          )}
        </Card>
      </div>

      <div className="stack">
        <Card
          title="Incoming confidential settlements"
          subtitle="Receipts paid to this merchant: public metadata + an encrypted amount you are allowed to decrypt."
          testId="merchant-settlements"
        >
          {mine.length === 0 ? (
            <p className="muted">{receipts.loading ? 'Loading…' : 'No settlements to this address yet.'}</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>From agent</th>
                    <th>Time</th>
                    <th>Amount handle</th>
                    <th className="center">You ∈ ACL</th>
                    <th className="num">Decrypted</th>
                  </tr>
                </thead>
                <tbody>
                  {mine.map((r, i) => (
                    <tr key={r.id}>
                      <td>{r.id}</td>
                      <td className="small nowrap">{backend.label(r.agent) ?? shortHex(r.agent, 4, 4)}</td>
                      <td className="small nowrap">{fmtTime(r.timestamp)}</td>
                      <td>
                        <HandleChip handle={r.amount} source={source} onInspect={inspect} />
                      </td>
                      <td className="center">
                        {acl.data?.[i] === undefined ? (
                          '…'
                        ) : acl.data[i] ? (
                          <span className="yes">✓</span>
                        ) : (
                          <span className="no">✗</span>
                        )}
                      </td>
                      <td className="num">
                        <DecryptCell handle={r.amount} actor={actor} testId={`merchant-receipt-${r.id}`} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card
          title="User-decryption client"
          right={<Badge tone={sandbox ? 'sim' : 'live'}>{sandbox ? 'simulated' : '@fhevm/sdk 0.14.9'}</Badge>}
          subtitle={
            sandbox
              ? 'In the sandbox, decryption is an ACL check + plaintext lookup in the simulated coprocessor.'
              : 'Real Zama user decryption, entirely in your browser + wallet.'
          }
          testId="decrypt-client"
        >
          <ol className="small text-2" style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 6 }}>
            <li>
              Generate an ephemeral <b>transport key pair</b> (TKMS WASM) — the private half never leaves this tab.
            </li>
            <li>
              Sign an <b>EIP-712 decryption permit</b> naming the vault + token contracts (wallet signature, no gas,
              valid 24h, reused).
            </li>
            <li>
              The relayer <span className="mono">relayer.testnet.zama.org</span> forwards it;{' '}
              <b>13 KMS nodes (threshold 7)</b> check the ACL — user <i>and</i> contract must be allowed — and
              re-encrypt the value to your transport key.
            </li>
            <li>
              The SDK combines the shares and decrypts locally. Nobody else, including the relayer, sees the plaintext.
            </li>
          </ol>
          {sandbox ? (
            <Notice tone="enc">
              Switch to <b>BSC Testnet Live</b> to run this exact pipeline against the deployed vault. Live decryption
              needs a deployed BastionVault (pending the tBNB faucet) and a wallet that is on the handle’s ACL.
            </Notice>
          ) : null}
        </Card>
      </div>
    </div>
  );
}
