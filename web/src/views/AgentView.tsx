import { useEffect, useState } from 'react';
import { getAddress, isAddress, keccak256, toHex, zeroHash, type Hex } from 'viem';

import { useConsole } from '../components/context';
import { DecryptCell, FheFlow, TxResult } from '../components/fhe';
import { usePersona } from '../components/persona';
import { Badge, Button, Card, Field, HandleChip, Notice, Stat, useAction, useAsync } from '../components/ui';
import { ACTOR_LABELS, SANDBOX_ACTORS } from '../lib/actors';
import type { TxView } from '../lib/backend';
import { fmtTime, parseUsd, shortHex } from '../lib/format';
import { ReceiptsTable } from './OwnerView';

let invoiceCounter = 1;
const nextInvoice = () => `x402:GET /v1/scan#${String(invoiceCounter++)}-${Date.now().toString(36)}`;

export function AgentView() {
  const { backend, source, inspect, lastPay, setLastPay } = useConsole();
  const sandbox = backend.mode === 'sandbox';
  const { actor, picker } = usePersona([
    { key: 'agent', label: ACTOR_LABELS.agent, address: SANDBOX_ACTORS.agent },
    {
      key: 'stranger',
      label: ACTOR_LABELS.stranger,
      address: SANDBOX_ACTORS.stranger,
      hint: 'pay() reverts NotActiveAgent',
    },
  ]);
  const [merchantInput, setMerchantInput] = useState<string>(backend.defaults.merchant ?? '');
  useEffect(() => setMerchantInput(backend.defaults.merchant ?? ''), [backend.mode, backend.defaults.merchant]);
  const merchant = isAddress(merchantInput) ? getAddress(merchantInput) : undefined;
  const [invoice, setInvoice] = useState(nextInvoice);
  const [useInvoice, setUseInvoice] = useState(true);
  const [amount, setAmount] = useState('1.25');
  const [lastTx, setLastTx] = useState<TxView>();
  const [lastInvoice, setLastInvoice] = useState<string>();
  const act = useAction();

  const policy = useAsync(async () => (actor ? backend.policyOf(actor) : undefined), [backend.version, actor]);
  const p = policy.data;

  const invoiceId = (label: string): Hex => (useInvoice ? keccak256(toHex(label)) : zeroHash);

  const pay = (opts?: { amount?: string; invoice?: string; merchant?: string }) =>
    act.run(async (pr) => {
      if (!actor) throw new Error('No sender');
      const m = opts?.merchant ?? merchant;
      if (!m || !isAddress(m)) throw new Error('Enter a valid merchant address');
      const label = opts?.invoice ?? invoice;
      const tx = await backend.pay(actor, getAddress(m), invoiceId(label), parseUsd(opts?.amount ?? amount), pr);
      setLastTx(tx);
      if (tx.status === 'success') {
        setLastPay(tx);
        setLastInvoice(label);
        if (!opts?.invoice) setInvoice(nextInvoice());
      }
    });

  return (
    <div className="grid">
      <div className="stack">
        <Card
          title="Agent identity & policy visibility"
          subtitle="What a (possibly prompt-injected) agent can learn about its own limits."
          testId="agent-identity"
        >
          {picker}
          {p ? (
            <div className="stats">
              <Stat
                label="Policy"
                value={p.active ? <Badge tone="ok">active</Badge> : <Badge tone="warn">none / paused</Badge>}
              />
              <Stat
                label="Per-payment cap"
                value={<span className="lock small">🔒 not on your ACL</span>}
                hint="cannot learn the drain limit"
              />
              <Stat
                label="Daily budget"
                value={<span className="lock small">🔒 not on your ACL</span>}
                hint="hidden from the agent"
              />
              <Stat
                label="My spend (window)"
                value={
                  <span className="small">
                    {p.active || p.spentInWindow !== zeroHash ? (
                      <DecryptCell handle={p.spentInWindow} actor={actor} testId="agent-spent" />
                    ) : (
                      '—'
                    )}
                  </span>
                }
                hint={p.windowStart ? `since ${fmtTime(p.windowStart)}` : undefined}
              />
            </div>
          ) : null}
          {p?.active ? (
            <div className="small muted">
              Caps exist as handles <HandleChip handle={p.perTxCap} source={source} onInspect={inspect} /> and{' '}
              <HandleChip handle={p.dailyCap} source={source} onInspect={inspect} />, but the vault never granted them
              to the agent.
            </div>
          ) : null}
        </Card>

        <Card
          title={
            <>
              Confidential payment intent <Badge tone="enc">encrypted amount</Badge>
            </>
          }
          subtitle="The amount is encrypted client-side for (vault, agent). The vault decides under FHE and settles min(amount, policy) — never reverting on policy."
          testId="agent-pay"
        >
          <Field
            label="Merchant (payee)"
            hint={sandbox ? 'Merchant A is allowlisted; Merchant B is not (reverts MerchantNotAllowed).' : undefined}
          >
            {sandbox ? (
              <select value={merchantInput} onChange={(e) => setMerchantInput(e.target.value)} aria-label="Merchant">
                <option value={SANDBOX_ACTORS.merchant}>{ACTOR_LABELS.merchant}</option>
                <option value={SANDBOX_ACTORS.merchant2}>{ACTOR_LABELS.merchant2}</option>
              </select>
            ) : (
              <input
                className="mono"
                value={merchantInput}
                onChange={(e) => setMerchantInput(e.target.value.trim())}
                placeholder="0x… merchant"
                aria-label="Merchant address"
              />
            )}
          </Field>
          <div className="form-row">
            <Field
              label="x402 invoice reference"
              hint={
                useInvoice
                  ? `invoiceId = keccak256 → ${shortHex(keccak256(toHex(invoice)), 6, 4)} (single-use)`
                  : 'invoiceId = 0x0 (no replay protection)'
              }
            >
              <input
                value={invoice}
                onChange={(e) => setInvoice(e.target.value)}
                disabled={!useInvoice}
                aria-label="Invoice reference"
              />
            </Field>
            <Field label="Amount" hint="euint64, 6 decimals">
              <div className="input-usd">
                <input
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  inputMode="decimal"
                  aria-label="Payment amount"
                />
              </div>
            </Field>
          </div>
          <label className="small text-2" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={useInvoice}
              onChange={(e) => setUseInvoice(e.target.checked)}
              style={{ width: 'auto' }}
            />
            Bind to an invoice id (replay-protected)
          </label>
          <div className="btn-row">
            <Button variant="primary" busy={act.busy} onClick={() => pay()} data-testid="agent-pay-submit">
              🔐 Encrypt &amp; pay
            </Button>
            {act.status ? <span className="status-line">{act.status}</span> : null}
          </div>
          {sandbox ? (
            <div>
              <div className="muted small" style={{ marginBottom: 6 }}>
                One-click scenarios (policy 5.00 / 20.00 in the demo state):
              </div>
              <div className="chips">
                <button
                  type="button"
                  className="chip"
                  onClick={() => pay({ amount: '1.25', invoice: nextInvoice() })}
                  data-testid="scenario-ok"
                >
                  ✓ within cap · 1.25
                </button>
                <button
                  type="button"
                  className="chip"
                  onClick={() => pay({ amount: '7.50', invoice: nextInvoice() })}
                  data-testid="scenario-overcap"
                >
                  ✗ over per-payment cap · 7.50
                </button>
                <button type="button" className="chip" onClick={() => pay({ amount: '5.00', invoice: nextInvoice() })}>
                  = exactly the cap · 5.00
                </button>
                <button
                  type="button"
                  className="chip"
                  disabled={!lastInvoice}
                  onClick={() => lastInvoice && pay({ amount: '1.00', invoice: lastInvoice })}
                  data-testid="scenario-replay"
                >
                  ↺ replay last invoice
                </button>
                <button
                  type="button"
                  className="chip"
                  onClick={() => pay({ amount: '1.00', invoice: nextInvoice(), merchant: SANDBOX_ACTORS.merchant2 })}
                >
                  ⛔ non-allowlisted merchant
                </button>
                <button
                  type="button"
                  className="chip"
                  onClick={() => backend.advanceTime?.(86_400)}
                  data-testid="scenario-time"
                >
                  ⏩ +24h (new budget window)
                </button>
              </div>
            </div>
          ) : null}
          <TxResult tx={lastTx} testId="agent-tx" />
          {lastTx?.status === 'success' && lastTx.receiptId ? (
            <Notice tone="enc">
              Receipt <b>#{lastTx.receiptId}</b> settled an <b>encrypted</b> amount. Whether it was approved is itself
              encrypted — decrypt it below (you, the merchant and the owner are on its ACL).
            </Notice>
          ) : null}
        </Card>

        <Card
          title="My execution receipts"
          subtitle="The paying agent is on the ACL of its own receipts."
          testId="agent-receipts"
        >
          <ReceiptsTable actor={actor} filter={(r) => !!actor && r.agent.toLowerCase() === actor.toLowerCase()} />
        </Card>
      </div>

      <div className="stack">
        <Card
          title="Homomorphic policy check"
          subtitle="The last payment’s real operation graph: encrypted allow/deny without revealing the budget or the reason."
          right={
            lastPay ? (
              <Badge tone={sandbox ? 'sim' : 'live'}>
                {sandbox ? 'sandbox replay of pay()' : 'decoded from FHEVMExecutor events'}
              </Badge>
            ) : undefined
          }
          testId="fhe-card"
        >
          {lastPay && lastPay.fhe.length > 0 && actor ? (
            <FheFlow tx={lastPay} agent={lastPay.from} merchant={merchant ?? SANDBOX_ACTORS.merchant} />
          ) : (
            <Notice>
              Make a payment to see each <span className="mono">FHE.add / le / ge / and / select</span> step, the
              ERC-7984 settlement, and what each principal can (not) decrypt at every step.
            </Notice>
          )}
        </Card>
        <Card
          title="What the public sees"
          subtitle="Approved and rejected payments are indistinguishable on chain."
          testId="public-view"
        >
          <dl className="kv">
            <dt>tx status</dt>
            <dd>
              <Badge tone="ok">success</Badge> always — policy violations settle an encrypted 0 instead of reverting
            </dd>
            <dt>event</dt>
            <dd className="mono small">PaymentAttempted(receiptId, agent, merchant, invoiceId)</dd>
            <dt>FHE ops / HCU</dt>
            <dd>identical sequence and cost for approve and reject</dd>
            <dt>amount, caps, spend</dt>
            <dd className="lock">🔒 ciphertext handles only</dd>
            <dt>reason for a 0</dt>
            <dd className="lock">
              🔒 over cap? over budget? underfunded? — not recorded anywhere decryptable, not even by the owner
            </dd>
          </dl>
        </Card>
      </div>
    </div>
  );
}
