import { useEffect, useState } from 'react';
import { getAddress, isAddress, zeroAddress, type Address, type Hex } from 'viem';

import { useConsole } from '../components/context';
import { AclMatrix, DecryptCell, TxResult, type AclRow } from '../components/fhe';
import { usePersona } from '../components/persona';
import { Addr, Badge, Button, Card, Field, HandleChip, Notice, Stat, useAction, useAsync } from '../components/ui';
import { ACTOR_LABELS, SANDBOX_ACTORS } from '../lib/actors';
import type { TxView } from '../lib/backend';
import { fmtTime, parseUsd, shortHex } from '../lib/format';

export function OwnerView() {
  const { backend, source, inspect } = useConsole();
  const sandbox = backend.mode === 'sandbox';
  const { actor, picker } = usePersona([
    { key: 'owner', label: ACTOR_LABELS.owner, address: SANDBOX_ACTORS.owner },
    {
      key: 'stranger',
      label: 'Not the owner',
      address: SANDBOX_ACTORS.stranger,
      hint: 'Owner-only calls revert NotOwner',
    },
  ]);
  const isOwner = actor?.toLowerCase() === backend.owner.toLowerCase();

  const [agentInput, setAgentInput] = useState<string>(backend.defaults.agent ?? '');
  useEffect(() => setAgentInput(backend.defaults.agent ?? ''), [backend.mode, backend.defaults.agent]);
  const agent = isAddress(agentInput) ? getAddress(agentInput) : undefined;

  const [perTx, setPerTx] = useState('5.00');
  const [daily, setDaily] = useState('20.00');
  const [lastTx, setLastTx] = useState<TxView>();
  const act = useAction();

  const policy = useAsync(async () => (agent ? backend.policyOf(agent) : undefined), [backend.version, agent]);
  const receipts = useAsync(() => backend.receipts(), [backend.version]);
  const vaultBalance = useAsync(() => backend.balanceHandle(backend.vault), [backend.version]);

  const exec = (fn: (p: (m: string) => void) => Promise<TxView>) =>
    act.run(async (p) => {
      const tx = await fn(p);
      setLastTx(tx);
    });

  const configure = () =>
    exec(async (p) => {
      if (!actor) throw new Error('No sender');
      if (!agent) throw new Error('Enter a valid agent address');
      return backend.configureAgent(actor, agent, parseUsd(perTx), parseUsd(daily), p);
    });

  const p = policy.data;
  const latestReceipt = receipts.data?.find((r) => !agent || r.agent.toLowerCase() === agent.toLowerCase());
  const aclRows: AclRow[] = p
    ? [
        { label: 'policy.perTxCap', handle: p.perTxCap, note: 'per-payment cap' },
        { label: 'policy.dailyCap', handle: p.dailyCap, note: 'rolling 24h budget' },
        { label: 'policy.spentInWindow', handle: p.spentInWindow, note: 'spend this window' },
        ...(latestReceipt
          ? [{ label: `receipt #${latestReceipt.id}.amount`, handle: latestReceipt.amount, note: 'latest receipt' }]
          : []),
        ...(vaultBalance.data
          ? [{ label: 'token.balanceOf(vault)', handle: vaultBalance.data, note: 'treasury balance' }]
          : []),
      ]
    : [];

  return (
    <div className="grid">
      <div className="stack">
        <Card
          title={
            <>
              Encrypted spending policy <Badge tone="enc">euint64 × 2</Badge>
            </>
          }
          subtitle="Both caps are encrypted in this browser and bound to (vault, owner) by an input proof. The chain stores only handles."
          testId="owner-policy"
        >
          {picker}
          {!sandbox && actor && !isOwner ? (
            <Notice tone="warn">
              Your wallet is not the vault owner (<span className="mono">{shortHex(backend.owner)}</span>). Owner calls
              will be simulated and revert with <b>NotOwner</b> — nothing is sent.
            </Notice>
          ) : null}
          <Field
            label="Agent address"
            hint={sandbox ? `Sandbox agent: ${ACTOR_LABELS.agent}` : 'The AI agent’s EOA or smart account'}
          >
            <input
              className="mono"
              value={agentInput}
              onChange={(e) => setAgentInput(e.target.value.trim())}
              placeholder="0x…"
              aria-label="Agent address"
            />
          </Field>
          <div className="form-row">
            <Field label="Per-payment cap" hint="FHE.le(amount, perTxCap)">
              <div className="input-usd">
                <input
                  value={perTx}
                  onChange={(e) => setPerTx(e.target.value)}
                  inputMode="decimal"
                  aria-label="Per-payment cap"
                />
              </div>
            </Field>
            <Field label="Daily budget (rolling 24h)" hint="FHE.le(spent + amount, dailyCap)">
              <div className="input-usd">
                <input
                  value={daily}
                  onChange={(e) => setDaily(e.target.value)}
                  inputMode="decimal"
                  aria-label="Daily budget"
                />
              </div>
            </Field>
          </div>
          <div className="btn-row">
            <Button variant="primary" busy={act.busy} onClick={configure} data-testid="configure-agent">
              🔐 Encrypt &amp; configureAgent
            </Button>
            {act.busy && act.status ? <span className="status-line">{act.status}</span> : null}
            {!act.busy && act.status ? (
              <span className="status-line" style={{ color: 'var(--red)' }}>
                {act.status}
              </span>
            ) : null}
          </div>
          <TxResult tx={lastTx} testId="owner-tx" />
        </Card>

        <MerchantAllowlist actor={actor} onTx={setLastTx} />

        <Card
          title="Agent controls"
          subtitle="Pause = revokeAgent(): payments revert NotActiveAgent; encrypted state is kept for audit."
          testId="agent-controls"
        >
          {agent && p ? (
            <>
              <div className="stats">
                <Stat
                  label="Status"
                  value={p.active ? <Badge tone="ok">active</Badge> : <Badge tone="warn">paused / revoked</Badge>}
                />
                <Stat
                  label="Window start"
                  value={<span className="small">{p.windowStart ? fmtTime(p.windowStart) : '—'}</span>}
                  hint="public, 24h aligned to UTC"
                />
                <Stat
                  label="Caps"
                  value={<span className="lock small">🔒 encrypted</span>}
                  hint="hidden even from the agent"
                />
              </div>
              <div className="btn-row">
                <Button
                  variant="danger"
                  disabled={!p.active || act.busy}
                  onClick={() => exec((pr) => backend.revokeAgent(actor!, agent, pr))}
                  data-testid="revoke-agent"
                >
                  ⏸ Pause / revoke agent
                </Button>
                <Button disabled={act.busy} onClick={configure} title="configureAgent again with the caps above">
                  ▶ Re-enable with caps above
                </Button>
                <Button
                  disabled={act.busy}
                  onClick={() => exec((pr) => backend.refreshPolicyAccess(actor!, agent, pr))}
                >
                  ↻ refreshPolicyAccess
                </Button>
              </div>
              <p className="muted small" style={{ margin: 0 }}>
                Re-enabling a paused agent starts a fresh window (spend resets), exactly as{' '}
                <span className="mono">configureAgent</span> does for an inactive agent. Reconfiguring an <i>active</i>{' '}
                agent keeps its spend, so lowering a cap can never reset a budget.
              </p>
            </>
          ) : (
            <p className="muted">Enter an agent address above.</p>
          )}
        </Card>

        <AuditorAndTreasury actor={actor} onTx={setLastTx} />
      </div>

      <div className="stack">
        <Card
          title="Ciphertext & ACL inspector"
          subtitle="Who may decrypt each value. Click any handle to decode it."
          right={<Badge tone={sandbox ? 'sim' : 'live'}>{sandbox ? 'sandbox ACL' : 'Zama ACL · chain 97'}</Badge>}
          testId="acl-inspector"
        >
          {aclRows.length > 0 ? (
            <AclMatrix rows={aclRows} testId="acl-matrix" />
          ) : (
            <p className="muted">No policy for this agent yet.</p>
          )}
          {p && agent ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Owner decrypts</th>
                    <th>Handle</th>
                    <th className="num">Plaintext (owner key)</th>
                  </tr>
                </thead>
                <tbody>
                  {(
                    [
                      ['Per-payment cap', p.perTxCap],
                      ['Daily budget', p.dailyCap],
                      ['Spent this window', p.spentInWindow],
                    ] as Array<[string, Hex]>
                  ).map(([label, h]) => (
                    <tr key={label}>
                      <td>{label}</td>
                      <td>
                        <HandleChip handle={h} source={source} onInspect={inspect} />
                      </td>
                      <td className="num">
                        <DecryptCell
                          handle={h}
                          actor={actor}
                          testId={`owner-decrypt-${label.split(' ')[0]?.toLowerCase()}`}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {vaultBalance.data ? (
            <Notice tone="enc">
              <b>Treasury balance</b> <HandleChip handle={vaultBalance.data} source={source} onInspect={inspect} /> is
              allowed to the token and the vault only — the ERC-7984 token grants a balance to its holder (the vault
              contract), so no person can decrypt it directly. The owner reconstructs treasury flows from receipts,
              which it can always decrypt.
            </Notice>
          ) : null}
        </Card>

        <Card title="All receipts" subtitle="The owner is on the ACL of every receipt amount." testId="owner-receipts">
          <ReceiptsTable actor={actor} />
        </Card>
      </div>
    </div>
  );
}

function ReceiptsTable({
  actor,
  filter,
}: {
  actor?: Address;
  filter?: (r: { agent: Address; merchant: Address }) => boolean;
}) {
  const { backend, source, inspect } = useConsole();
  const receipts = useAsync(() => backend.receipts(), [backend.version]);
  const rows = (receipts.data ?? []).filter((r) => (filter ? filter(r) : true));
  if (receipts.error) return <Notice tone="bad">{receipts.error}</Notice>;
  if (rows.length === 0) return <p className="muted">{receipts.loading ? 'Loading…' : 'No receipts yet.'}</p>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Agent → Merchant</th>
            <th>Invoice</th>
            <th>Amount handle</th>
            <th className="num">Decrypted</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td>{r.id}</td>
              <td className="nowrap small">
                {backend.label(r.agent) ?? shortHex(r.agent, 4, 4)} →{' '}
                {backend.label(r.merchant) ?? shortHex(r.merchant, 4, 4)}
                <div className="muted">{fmtTime(r.timestamp)}</div>
              </td>
              <td className="mono small" title={r.invoiceId}>
                {/^0x0{64}$/.test(r.invoiceId) ? (
                  <span className="muted">none (0x0)</span>
                ) : (
                  shortHex(r.invoiceId, 6, 4)
                )}
              </td>
              <td>
                <HandleChip handle={r.amount} source={source} onInspect={inspect} />
              </td>
              <td className="num">
                <DecryptCell handle={r.amount} actor={actor} testId={`receipt-${r.id}-decrypt`} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export { ReceiptsTable };

function MerchantAllowlist({ actor, onTx }: { actor?: Address; onTx: (tx: TxView) => void }) {
  const { backend } = useConsole();
  const sandbox = backend.mode === 'sandbox';
  const candidates = [
    ...(sandbox ? [SANDBOX_ACTORS.merchant, SANDBOX_ACTORS.merchant2] : []),
    ...(backend.defaults.merchant && !sandbox ? [backend.defaults.merchant] : []),
  ];
  const [extra, setExtra] = useState<Address[]>([]);
  const all = [...new Set([...candidates, ...extra].map((a) => getAddress(a)))];
  const statuses = useAsync(() => Promise.all(all.map((m) => backend.isMerchant(m))), [backend.version, all.join(',')]);
  const [input, setInput] = useState('');
  const act = useAction();
  const run = (m: Address, allowed: boolean) =>
    act.run(async (p) => {
      if (!actor) throw new Error('No sender');
      onTx(await backend.setMerchant(actor, m, allowed, p));
    });
  return (
    <Card
      title="Merchant allowlist"
      subtitle="Agents can only pay allowlisted payees (public — the payee of a payment is visible anyway)."
      testId="merchant-allowlist"
    >
      <div className="table-wrap">
        <table>
          <tbody>
            {all.map((m, i) => (
              <tr key={m}>
                <td>
                  <Addr address={m} label={backend.label(m)} link={!sandbox} />
                </td>
                <td>
                  {statuses.data?.[i] === undefined ? (
                    '…'
                  ) : statuses.data[i] ? (
                    <Badge tone="ok">allowed</Badge>
                  ) : (
                    <Badge>not allowed</Badge>
                  )}
                </td>
                <td className="num">
                  {statuses.data?.[i] ? (
                    <Button size="sm" variant="danger" disabled={act.busy} onClick={() => run(m, false)}>
                      Remove
                    </Button>
                  ) : (
                    <Button size="sm" disabled={act.busy} onClick={() => run(m, true)} data-testid={`allow-${i}`}>
                      Allow
                    </Button>
                  )}
                </td>
              </tr>
            ))}
            {all.length === 0 ? (
              <tr>
                <td className="muted">Add a merchant address below.</td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      <div className="btn-row">
        <input
          className="mono"
          style={{ flex: 1 }}
          placeholder="0x… merchant address"
          value={input}
          onChange={(e) => setInput(e.target.value.trim())}
          aria-label="Merchant address"
        />
        <Button
          disabled={!isAddress(input) || act.busy}
          onClick={() => {
            const m = getAddress(input);
            setExtra((x) => [...x, m]);
            void run(m, true);
            setInput('');
          }}
        >
          Allow merchant
        </Button>
      </div>
      {act.status ? <div className="status-line">{act.status}</div> : null}
    </Card>
  );
}

function AuditorAndTreasury({ actor, onTx }: { actor?: Address; onTx: (tx: TxView) => void }) {
  const { backend } = useConsole();
  const sandbox = backend.mode === 'sandbox';
  const [auditor, setAuditor] = useState<string>(sandbox ? SANDBOX_ACTORS.auditor : '');
  const [receiptId, setReceiptId] = useState('1');
  const [amount, setAmount] = useState('40.00');
  const act = useAction();
  const run = (fn: (p: (m: string) => void) => Promise<TxView>) =>
    act.run(async (p) => {
      if (!actor) throw new Error('No sender');
      onTx(await fn(p));
    });
  return (
    <Card
      title="Auditor & treasury"
      subtitle="Selective disclosure for compliance, and encrypted treasury exits."
      testId="auditor-treasury"
    >
      <div className="small">
        Current auditor:{' '}
        {backend.auditor === zeroAddress ? (
          <span className="muted">none</span>
        ) : (
          <Addr address={backend.auditor} label={backend.label(backend.auditor)} link={!sandbox} />
        )}
      </div>
      <div className="btn-row">
        <input
          className="mono"
          style={{ flex: 1 }}
          value={auditor}
          onChange={(e) => setAuditor(e.target.value.trim())}
          placeholder="0x… auditor"
          aria-label="Auditor address"
        />
        <Button
          disabled={!isAddress(auditor) || act.busy}
          onClick={() => run((p) => backend.setAuditor(actor!, getAddress(auditor), p))}
        >
          setAuditor
        </Button>
      </div>
      <div className="btn-row">
        <input
          style={{ width: 90 }}
          value={receiptId}
          onChange={(e) => setReceiptId(e.target.value)}
          aria-label="Receipt id"
        />
        <Button
          disabled={act.busy}
          onClick={() => run((p) => backend.grantReceiptAccess(actor!, Number(receiptId), p))}
        >
          grantReceiptAccess
        </Button>
        <span className="muted small">grants the auditor an existing receipt (new ones are automatic)</span>
      </div>
      <div className="btn-row">
        <div className="input-usd" style={{ width: 170 }}>
          <input value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Withdraw amount" />
        </div>
        <Button disabled={act.busy} onClick={() => run((p) => backend.withdraw(actor!, actor!, parseUsd(amount), p))}>
          🔐 withdraw to owner
        </Button>
        {sandbox && backend.mintToVault ? (
          <Button
            variant="ghost"
            disabled={act.busy}
            onClick={() => run(() => backend.mintToVault!(parseUsd('100')))}
            title="Demo token only: owner-mint of cUSDm"
          >
            + mint 100 cUSDm to vault
          </Button>
        ) : null}
      </div>
      {act.status ? <div className="status-line">{act.status}</div> : null}
    </Card>
  );
}
