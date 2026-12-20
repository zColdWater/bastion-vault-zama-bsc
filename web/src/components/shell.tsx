import type { ReactNode } from 'react';

import type { Backend, TxView } from '../lib/backend';
import { fmtInt, shortHex } from '../lib/format';
import { decodeHandle, describeChain } from '../lib/handles';
import { useConsole } from './context';
import { Badge, Button, CopyButton, useAsync } from './ui';

export type Tab = 'owner' | 'agent' | 'merchant' | 'evidence';

export const TABS: Array<{ id: Tab; label: string; hint: string }> = [
  { id: 'owner', label: 'Owner', hint: 'policy · allowlist · ACL' },
  { id: 'agent', label: 'Agent', hint: 'encrypted payments' },
  { id: 'merchant', label: 'Merchant', hint: 'settlements · decrypt' },
  { id: 'evidence', label: 'Evidence', hint: 'live stack · trace · tests' },
];

export function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 64 64" aria-hidden>
      <rect width="64" height="64" rx="14" fill="#0d1119" stroke="#283143" />
      <path
        d="M32 8 12 16v14c0 12.6 8.4 22.6 20 26 11.6-3.4 20-13.4 20-26V16L32 8Z"
        fill="none"
        stroke="#f0b90b"
        strokeWidth="4"
        strokeLinejoin="round"
      />
      <rect x="24" y="29" width="16" height="12" rx="2.5" fill="#f0b90b" />
      <path d="M27 29v-4a5 5 0 0 1 10 0v4" fill="none" stroke="#f0b90b" strokeWidth="3.2" />
    </svg>
  );
}

export function TabBar({ tab, onTab }: { tab: Tab; onTab: (t: Tab) => void }) {
  return (
    <nav className="tabs" role="tablist" aria-label="Roles">
      {TABS.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          className="tab"
          aria-selected={tab === t.id}
          onClick={() => onTab(t.id)}
          data-testid={`tab-${t.id}`}
        >
          {t.label} <span className="tab-hint">{t.hint}</span>
        </button>
      ))}
    </nav>
  );
}

/** Replaces 32-byte ids with short forms and addresses with their role label. */
function prettyEvent(e: string, label: (a: string) => string | undefined) {
  return e
    .replace(/0x[0-9a-fA-F]{64}/g, (h) => shortHex(h, 6, 4))
    .replace(/0x[0-9a-fA-F]{40}/g, (a) => label(a) ?? shortHex(a, 4, 4));
}

export function ActivityLog({ txs, backend }: { txs: TxView[]; backend: Backend }) {
  return (
    <section className="card" data-testid="activity">
      <header className="card-head">
        <div>
          <h3 className="card-title">
            Activity{' '}
            {backend.mode === 'sandbox' ? (
              <Badge tone="sim">sandbox ids — not chain txs</Badge>
            ) : (
              <Badge tone="live">BSC testnet</Badge>
            )}
          </h3>
          <p className="card-sub">
            Every call, including reverts. Policy outcomes never appear here: approved and rejected payments both
            succeed.
          </p>
        </div>
      </header>
      <div className="card-body">
        {txs.length === 0 ? (
          <p className="muted">No activity yet.</p>
        ) : (
          <div className="log">
            {txs.map((tx, i) => (
              <div className="log-row" key={`${tx.ref ?? 'x'}-${i}`}>
                <span>{tx.status === 'success' ? '✅' : tx.status === 'reverted' ? '↩️' : '⚠️'}</span>
                <div style={{ minWidth: 0 }}>
                  <span className="log-fn">{tx.fn}</span>{' '}
                  <span className="muted">from {backend.label(tx.from) ?? shortHex(tx.from, 4, 4)}</span>
                  {tx.error ? (
                    <div className="log-meta" style={{ color: 'var(--amber)' }}>
                      {tx.error}
                    </div>
                  ) : null}
                  {tx.events.length > 0 ? (
                    <div className="log-meta">{tx.events.map((e) => prettyEvent(e, backend.label)).join(' · ')}</div>
                  ) : null}
                </div>
                <div className="log-meta" style={{ textAlign: 'right' }}>
                  {tx.url ? (
                    <a href={tx.url} target="_blank" rel="noreferrer">
                      {shortHex(tx.ref ?? '', 6, 4)} ↗
                    </a>
                  ) : tx.ref ? (
                    <span title="Simulated id">sim {shortHex(tx.ref, 4, 4)}</span>
                  ) : (
                    'not sent'
                  )}
                  {tx.hcu && tx.hcu.global > 0 ? <div>{fmtInt(tx.hcu.global)} HCU</div> : null}
                  {tx.gasUsed ? <div>{fmtInt(tx.gasUsed)} gas</div> : null}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

/** Side drawer: decode any clicked handle and show its ACL across principals. */
export function HandleDrawer({ handle, onClose }: { handle?: string; onClose: () => void }) {
  const { backend } = useConsole();
  const d = handle ? decodeHandle(handle) : undefined;
  const acl = useAsync(
    async () => (d ? Promise.all(backend.principals.map((p) => backend.isAllowed(d.handle, p.address))) : undefined),
    [handle, backend.version, backend.mode],
  );
  if (!handle || !d) return null;
  const foreign = backend.mode === 'live' ? d.chainId !== 97n : d.chainId !== 31337n;
  return (
    <aside
      style={{
        position: 'fixed',
        right: 16,
        bottom: 16,
        width: 'min(440px, calc(100vw - 32px))',
        zIndex: 40,
        boxShadow: '0 20px 60px rgba(0,0,0,.55)',
      }}
      className="card"
      data-testid="handle-drawer"
      aria-label="Handle inspector"
    >
      <header className="card-head">
        <div>
          <h3 className="card-title">
            Handle inspector <Badge tone="enc">{d.typeName}</Badge>
          </h3>
          <p className="card-sub mono" style={{ overflowWrap: 'anywhere' }}>
            {shortHex(d.handle, 14, 10)} <CopyButton text={d.handle} />
          </p>
        </div>
        <div className="card-right">
          <Button size="sm" variant="ghost" onClick={onClose} aria-label="Close inspector">
            ✕
          </Button>
        </div>
      </header>
      <div className="card-body">
        <dl className="kv">
          <dt>origin</dt>
          <dd>{d.computed ? 'computed by an FHE operation (index 255)' : `encrypted input #${d.index}`}</dd>
          <dt>chain</dt>
          <dd>{describeChain(d.chainId)}</dd>
          <dt>version</dt>
          <dd>{d.version}</dd>
        </dl>
        {foreign ? (
          <p className="muted small">
            This handle belongs to another chain/context — ACL shown for the current {backend.mode} vault only.
          </p>
        ) : null}
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                {backend.principals.map((p) => (
                  <th key={p.key} className="center">
                    {p.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                {backend.principals.map((p, i) => (
                  <td key={p.key} className="center">
                    {acl.data === undefined ? (
                      '…'
                    ) : acl.data[i] ? (
                      <span className="yes">✓</span>
                    ) : (
                      <span className="no">✗</span>
                    )}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
        <p className="muted small" style={{ margin: 0 }}>
          ✓ = on the persistent ACL ({backend.mode === 'live' ? 'Zama ACL.isAllowed on chain 97' : 'sandbox ACL'}).
          Intermediate ebools of a payment are on nobody’s ACL.
        </p>
      </div>
    </aside>
  );
}

export function Footer({ children }: { children?: ReactNode }) {
  return (
    <footer className="footer">
      <span>
        BastionVault · Zama FHEVM × BNB Smart Chain ·{' '}
        <a href="https://github.com/zColdWater/bastion-vault-zama-bsc">source on GitHub</a> ·{' '}
        <a href="https://docs.zama.org/protocol">Zama docs</a> ·{' '}
        <a href="https://testnet.bscscan.com">BscScan testnet</a>
      </span>
      <span>
        {children ??
          'Static site · no backend, no analytics, no cookies · all encryption and decryption run in your browser.'}
      </span>
    </footer>
  );
}
