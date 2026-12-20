import { useEffect, useState } from 'react';
import type { Address, Hex } from 'viem';

import { isAclError, type ContractKey, type FheStepView, type TxView } from '../lib/backend';
import { errorMessage, fmtInt, fmtUsd, shortHex } from '../lib/format';
import { decodeHandle, describeChain, isHandle, isZeroHandle } from '../lib/handles';
import { decryptKey, useConsole } from './context';
import { Badge, Button, Card, CopyButton, HandleChip, Notice, useAsync } from './ui';

// -----------------------------------------------------------------------------------------------------
// Decryption
// -----------------------------------------------------------------------------------------------------

/** "Decrypt as <actor>" for one euint64 handle. Sandbox: ACL check + plaintext. Live: SDK user decryption. */
export function DecryptCell({
  handle,
  actor,
  contract = 'vault',
  testId,
}: {
  handle: Hex;
  actor?: Address;
  contract?: ContractKey;
  testId?: string;
}) {
  const { backend, decrypted, setDecrypted, liveReady, liveBlocker } = useConsole();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string>();
  if (isZeroHandle(handle)) return <span className="muted">— (uninitialised = 0)</span>;
  if (!actor) return <span className="muted">no actor</span>;
  const entry = decrypted.get(decryptKey(actor, handle));
  if (entry?.value !== undefined) {
    return (
      <span className={entry.value === 0n ? 'value-zero' : 'value-ok'} data-testid={testId}>
        {fmtUsd(entry.value)} <span className="muted small">cUSDm</span>
      </span>
    );
  }
  if (entry?.denied) {
    return (
      <span className="lock" data-testid={testId} title={entry.error}>
        🔒 ACL denied
      </span>
    );
  }
  const disabled = backend.mode === 'live' && !liveReady;
  return (
    <span className="nowrap" data-testid={testId}>
      <Button
        size="sm"
        busy={busy}
        disabled={disabled}
        title={disabled ? liveBlocker : `User-decrypt as ${backend.label(actor) ?? actor}`}
        onClick={async () => {
          setBusy(true);
          try {
            const [v] = await backend.decrypt(actor, [handle], contract, setProgress);
            setDecrypted(actor, handle, { value: v });
          } catch (e) {
            setDecrypted(actor, handle, { error: errorMessage(e), denied: isAclError(e) });
          } finally {
            setBusy(false);
            setProgress(undefined);
          }
        }}
      >
        🔓 Decrypt
      </Button>
      {busy && progress ? <span className="muted small"> {progress}</span> : null}
      {entry?.error && !entry.denied ? <span className="muted small"> {entry.error}</span> : null}
    </span>
  );
}

// -----------------------------------------------------------------------------------------------------
// ACL matrix
// -----------------------------------------------------------------------------------------------------

export interface AclRow {
  label: string;
  handle: Hex;
  note?: string;
}

/** Handles × principals, from the sandbox ACL or from Zama's on-chain ACL.isAllowed (gas-free). */
export function AclMatrix({ rows, testId }: { rows: AclRow[]; testId?: string }) {
  const { backend, source, inspect } = useConsole();
  const live = rows.filter((r) => !isZeroHandle(r.handle));
  const { data, loading, error } = useAsync(
    async () =>
      Promise.all(live.map((r) => Promise.all(backend.principals.map((p) => backend.isAllowed(r.handle, p.address))))),
    [backend.version, backend.mode, live.map((r) => r.handle).join(',')],
  );
  return (
    <div data-testid={testId}>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Ciphertext</th>
              <th>Handle</th>
              {backend.principals.map((p) => (
                <th key={p.key} className="center" title={p.address}>
                  {p.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const i = live.indexOf(r);
              return (
                <tr key={r.label}>
                  <td className="nowrap">
                    {r.label}
                    {r.note ? <div className="muted small">{r.note}</div> : null}
                  </td>
                  <td>
                    <HandleChip handle={r.handle} source={source} onInspect={inspect} />
                  </td>
                  {backend.principals.map((p, j) => {
                    const v = i >= 0 ? data?.[i]?.[j] : undefined;
                    return (
                      <td key={p.key} className="center">
                        {i < 0 ? (
                          <span className="muted">·</span>
                        ) : v === undefined ? (
                          <span className="muted">…</span>
                        ) : v ? (
                          <span className="yes">✓</span>
                        ) : (
                          <span className="no">✗</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="muted small" style={{ margin: '8px 0 0' }}>
        {backend.mode === 'live'
          ? 'Read live from Zama ACL 0x9Adac873…ac36 (isAllowed, no gas). User decryption needs the user AND the contract on the ACL.'
          : 'Sandbox ACL, granted by the same FHE.allow / allowThis calls as BastionVault.sol. User decryption needs the user AND the contract on the ACL.'}
        {loading ? ' Refreshing…' : ''}
        {error ? ` ${error}` : ''}
      </p>
    </div>
  );
}

// -----------------------------------------------------------------------------------------------------
// FHE flow
// -----------------------------------------------------------------------------------------------------

const OP_LABEL: Record<string, string> = {
  VerifyInput: 'fromExternal',
  TrivialEncrypt: 'asEuint64',
  FheAdd: 'FHE.add',
  FheSub: 'FHE.sub',
  FheLe: 'FHE.le',
  FheGe: 'FHE.ge',
  FheBitAnd: 'FHE.and',
  FheIfThenElse: 'FHE.select',
};

export type Lens = 'public' | 'agent' | 'merchant' | 'owner' | 'omniscient';

/**
 * The homomorphic policy check of a payment, step by step. Each row is one FHEVMExecutor operation; the
 * lens shows what a given principal can learn about each intermediate value (usually: nothing).
 */
export function FheFlow({ tx, agent, merchant }: { tx: TxView; agent: Address; merchant: Address }) {
  const { backend, source, inspect } = useConsole();
  const [lens, setLens] = useState<Lens>('agent');
  const lensAddr: Record<Exclude<Lens, 'public' | 'omniscient'>, Address> = { agent, merchant, owner: backend.owner };
  const results = tx.fhe.map((s) => s.result);
  const { data: acl } = useAsync(async () => {
    if (lens === 'public' || lens === 'omniscient') return undefined;
    return Promise.all(results.map((h) => backend.isAllowed(h, lensAddr[lens])));
  }, [lens, backend.version, results.join(',')]);
  const lenses: Array<[Lens, string]> = [
    ['public', 'Public observer'],
    ['agent', 'Agent'],
    ['merchant', 'Merchant'],
    ['owner', 'Owner'],
  ];
  if (backend.peek) lenses.push(['omniscient', 'Sandbox X-ray']);
  return (
    <div className="stack" style={{ gap: 10 }}>
      <div className="lens" role="group" aria-label="Viewer lens">
        <span className="muted small">View as:</span>
        {lenses.map(([k, label]) => (
          <button
            key={k}
            type="button"
            className="chip"
            aria-pressed={lens === k}
            onClick={() => setLens(k)}
            style={lens === k ? { color: 'var(--text)', borderColor: 'rgba(240,185,11,.55)' } : undefined}
          >
            {label}
          </button>
        ))}
      </div>
      {lens === 'omniscient' ? (
        <Notice tone="warn">
          <b>Sandbox X-ray</b> shows the plaintext the simulated coprocessor holds — a teaching view that is impossible
          on chain. On BSC testnet nobody, not even the owner, can decrypt the intermediate ebools.
        </Notice>
      ) : null}
      <div className="flow" data-testid="fhe-flow">
        {tx.fhe.map((s, i) => (
          <FlowRow
            key={`${s.result}-${i}`}
            step={s}
            lens={lens}
            allowed={acl?.[i]}
            source={source}
            inspect={inspect}
            peek={backend.peek}
          />
        ))}
      </div>
      <div className="small text-2">
        {tx.hcu ? (
          <>
            HCU <b>{fmtInt(tx.hcu.global)}</b> · depth <b>{fmtInt(tx.hcu.maxDepth)}</b> (protocol 0.14 price table)
            ·{' '}
          </>
        ) : null}
        {tx.fhe.length} FHE ops · public outcome: <Badge tone="ok">tx success</Badge> — identical whether the payment
        was approved or rejected.
      </div>
    </div>
  );
}

function FlowRow({
  step,
  lens,
  allowed,
  source,
  inspect,
  peek,
}: {
  step: FheStepView;
  lens: Lens;
  allowed?: boolean;
  source: 'SIM' | 'LIVE' | 'LOCAL';
  inspect: (h: string) => void;
  peek?: (h: Hex) => bigint | undefined;
}) {
  let value: React.ReactNode;
  if (lens === 'omniscient' && peek) {
    const v = peek(step.result);
    const isBool = step.type === 'ebool';
    value =
      v === undefined ? (
        '—'
      ) : isBool ? (
        <span className={v === 1n ? 'value-ok' : 'value-zero'}>{v === 1n ? 'true' : 'false'}</span>
      ) : (
        <span className={v === 0n ? 'value-zero' : 'value-ok'}>{fmtUsd(v)}</span>
      );
  } else if (lens === 'public') {
    value = <span className="lock">🔒 ciphertext</span>;
  } else if (allowed === undefined) {
    value = <span className="muted">…</span>;
  } else {
    value = allowed ? <span className="value-ok">can decrypt</span> : <span className="lock">🔒 not on ACL</span>;
  }
  return (
    <div className={`flow-row ${step.contract === 'token' ? 'token' : ''}`}>
      <div className="flow-op">
        {OP_LABEL[step.op] ?? step.op}
        <span className="flow-contract">
          {step.contract === 'token' ? 'ERC-7984 token' : step.contract === 'vault' ? 'BastionVault' : step.contract}
        </span>
      </div>
      <div className="flow-main">
        <div className="flow-name">
          {step.name}{' '}
          {step.hcu !== undefined && step.hcu > 0 ? (
            <span className="muted small">· {fmtInt(step.hcu)} HCU</span>
          ) : null}
        </div>
        <div className="flow-expr" title={step.expr}>
          {step.expr ?? `${step.op}(${step.inputs.map((h) => shortHex(h, 4, 4)).join(', ')})`}
        </div>
      </div>
      <div className="flow-val">
        <div>{value}</div>
        <HandleChip handle={step.result} source={source} onInspect={inspect} />
      </div>
    </div>
  );
}

// -----------------------------------------------------------------------------------------------------
// Transaction result
// -----------------------------------------------------------------------------------------------------

export function TxResult({ tx, testId }: { tx?: TxView; testId?: string }) {
  const { source, inspect } = useConsole();
  if (!tx) return null;
  const tone = tx.status === 'success' ? 'ok' : tx.status === 'reverted' ? 'warn' : 'bad';
  return (
    <Notice tone={tone} testId={testId}>
      <div className="btn-row" style={{ justifyContent: 'space-between' }}>
        <span>
          <b className="mono">{tx.fn}</b>{' '}
          {tx.status === 'success' ? (
            <Badge tone="ok">{tx.simulated ? 'committed (sandbox)' : 'mined'}</Badge>
          ) : tx.status === 'reverted' ? (
            <Badge tone="warn">reverted</Badge>
          ) : (
            <Badge tone="bad">failed</Badge>
          )}
          {tx.receiptId ? <span className="muted"> · receipt #{tx.receiptId}</span> : null}
        </span>
        <span className="small muted">
          {tx.url ? (
            <a href={tx.url} target="_blank" rel="noreferrer">
              {shortHex(tx.ref ?? '', 8, 6)} ↗ BscScan
            </a>
          ) : tx.ref ? (
            <span title="Simulated id — not a chain transaction">sim id {shortHex(tx.ref, 6, 4)}</span>
          ) : null}
        </span>
      </div>
      {tx.error ? <div style={{ marginTop: 6 }}>{tx.error}</div> : null}
      {tx.inputs.length > 0 ? (
        <div style={{ marginTop: 8 }} className="small">
          Encrypted client-side:{' '}
          {tx.inputs.map((i) => (
            <span key={i.handle} style={{ marginRight: 10 }}>
              {i.name} <HandleChip handle={i.handle} source={source} onInspect={inspect} />{' '}
              <span className="muted">
                proof {i.proofBytes} B{i.ms !== undefined ? ` · ${(i.ms / 1000).toFixed(1)}s` : ''}
              </span>
            </span>
          ))}
        </div>
      ) : null}
      {tx.status === 'success' ? (
        <div className="small muted" style={{ marginTop: 6 }}>
          {tx.gasUsed ? `gas ${fmtInt(tx.gasUsed)} · block ${tx.block ?? '—'}` : null}
          {tx.gasRef ? `gas ≈ ${fmtInt(tx.gasRef)} (same call in the recorded local E2E run)` : null}
          {tx.hcu && tx.hcu.global > 0 ? ` · HCU ${fmtInt(tx.hcu.global)} (depth ${fmtInt(tx.hcu.maxDepth)})` : null}
          {tx.events.length ? ` · events: ${tx.events.map((e) => e.split('(')[0]).join(', ')}` : null}
        </div>
      ) : null}
    </Notice>
  );
}

// -----------------------------------------------------------------------------------------------------
// Handle decoder
// -----------------------------------------------------------------------------------------------------

export function HandleDecoder({ initial }: { initial?: string }) {
  const [value, setValue] = useState(initial ?? '');
  useEffect(() => {
    if (initial) setValue(initial);
  }, [initial]);
  const d = decodeHandle(value.trim());
  return (
    <Card
      title="Ciphertext handle decoder"
      subtitle="A handle is a 32-byte pointer to a ciphertext held by the coprocessors. Its public metadata is all anyone can read from it."
      testId="handle-decoder"
    >
      <input
        className="mono"
        placeholder="0x… (paste any FHEVM handle, or click a handle chip)"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        aria-label="Handle to decode"
      />
      {value && !isHandle(value.trim()) ? <Notice tone="warn">Not a 32-byte hex handle.</Notice> : null}
      {d ? (
        <dl className="kv">
          <dt>hash (bytes 0–20)</dt>
          <dd className="mono">{d.hashPrefix}</dd>
          <dt>byte 21 · index</dt>
          <dd>
            {d.computed
              ? '255 → computed by an FHE operation'
              : `${d.index} → position inside an input proof (encrypted input)`}
          </dd>
          <dt>bytes 22–29 · chain</dt>
          <dd>{describeChain(d.chainId)}</dd>
          <dt>byte 30 · type</dt>
          <dd>
            <Badge tone="enc">{d.typeName}</Badge>
          </dd>
          <dt>byte 31 · version</dt>
          <dd>{d.version}</dd>
          <dt>plaintext</dt>
          <dd className="lock">never in the handle — only ACL-authorised user decryption reveals it</dd>
        </dl>
      ) : null}
      {d ? (
        <div className="small muted">
          Full handle: <span className="mono">{shortHex(d.handle, 12, 12)}</span> <CopyButton text={d.handle} />
        </div>
      ) : null}
    </Card>
  );
}
