import { useEffect, useState } from 'react';
import { getContractAddress, type Address } from 'viem';

import hardhatTestSrc from '../../../test/BastionVault.ts?raw';
import { useConsole } from '../components/context';
import { HandleDecoder } from '../components/fhe';
import { Addr, Badge, Button, Card, HandleChip, Notice, Stat, useAction } from '../components/ui';
import {
  addressUrl,
  FAUCET_URL,
  REPO_URL,
  TESTNET_DEPLOYER,
  txUrl,
  ZAMA_BSC_TESTNET,
  ZAMA_RELAYER_URL,
  ZAMA_VERIFIED_AT,
} from '../lib/chain';
import type { DeploymentState } from '../lib/deployments';
import { fmtInt, fmtUsd, shortHex } from '../lib/format';
import { decodeHandle, describeChain } from '../lib/handles';
import { encryptU64, tkmsSelfTest, type LiveEncrypted } from '../lib/live/fhe';
import { checkZamaStack, type StackCheck } from '../lib/live/zamaStack';
import engineTestSrc from '../lib/sandbox/engine.test.ts?raw';
import traceTestSrc from '../lib/sandbox/trace-parity.test.ts?raw';
import { localTrace } from '../lib/trace';

const testNames = (src: string) => [...src.matchAll(/\bit\(\s*'([^']+)'/g)].map((m) => m[1]!.replace(/^\d+\.\s*/, ''));

interface VitestJson {
  numTotalTests: number;
  numPassedTests: number;
  numFailedTests: number;
  startTime: number;
  success: boolean;
}
const vitestFiles = import.meta.glob<VitestJson>('../data/sandbox-test-results.json', {
  eager: true,
  import: 'default',
});
const vitestResults = Object.values(vitestFiles)[0];

export const PREDICTED_VAULT: Address = getContractAddress({ from: TESTNET_DEPLOYER, nonce: 1n });

export function EvidenceView({ inspectTarget, deployment }: { inspectTarget?: string; deployment: DeploymentState }) {
  return (
    <div className="stack">
      <DeploymentCard deployment={deployment} />
      <div className="grid">
        <div className="stack">
          <ZamaStackCard />
          <EncryptSelfTestCard />
        </div>
        <div className="stack">
          <HandleDecoder initial={inspectTarget} />
          <ArchitectureCard />
        </div>
      </div>
      <TraceCard />
      <TestSuitesCard />
    </div>
  );
}

let stackCache: StackCheck | undefined;

export function ZamaStackCard() {
  const [check, setCheck] = useState<StackCheck | undefined>(stackCache);
  const act = useAction();
  const runCheck = () =>
    act.run(async () => {
      stackCache = await checkZamaStack();
      setCheck(stackCache);
    });
  useEffect(() => {
    if (!stackCache) void runCheck();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <Card
      title="Zama FHEVM stack on BSC testnet"
      subtitle={`Host contracts from ZamaBscConfig (@fhevm/solidity 0.14.9). Previously verified at block ${fmtInt(ZAMA_VERIFIED_AT.block)} (${ZAMA_VERIFIED_AT.date}).`}
      right={
        check ? (
          <Badge tone={check.allOk ? 'live' : 'bad'}>
            {check.allOk ? `live ✓ block ${fmtInt(check.block)}` : 'check failed'}
          </Badge>
        ) : undefined
      }
      testId="zama-stack"
    >
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Contract</th>
              <th>Address</th>
              <th>Version</th>
              <th className="center">Code</th>
            </tr>
          </thead>
          <tbody>
            {ZAMA_BSC_TESTNET.map((c) => {
              const live = check?.contracts.find((x) => x.key === c.key);
              return (
                <tr key={c.key}>
                  <td>
                    {c.name}
                    <div className="muted small">{c.role}</div>
                  </td>
                  <td>
                    <a className="addr" href={addressUrl(c.address)} target="_blank" rel="noreferrer">
                      {shortHex(c.address, 6, 4)}
                    </a>
                  </td>
                  <td className="small">{live?.version ?? <span className="muted">—</span>}</td>
                  <td className="center">
                    {live ? (
                      live.ok ? (
                        <span className="yes nowrap">✓ {live.codeBytes} B</span>
                      ) : (
                        <span className="no">✗</span>
                      )
                    ) : (
                      <span className="muted">·</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {check ? (
        <div className="stats">
          <Stat
            label="KMS (threshold MPC)"
            value={check.kms ? `${check.kms.threshold} of ${check.kms.signers}` : '—'}
            hint="KMSVerifier signers"
          />
          <Stat
            label="Coprocessors"
            value={check.coprocessors ? `${check.coprocessors.threshold} of ${check.coprocessors.signers}` : '—'}
            hint="InputVerifier signers"
          />
          <Stat
            label="Checked"
            value={<span className="small">{new Date(check.checkedAt).toLocaleTimeString()}</span>}
            hint={`block ${fmtInt(check.block)}`}
          />
        </div>
      ) : null}
      <div className="btn-row">
        <Button variant="primary" busy={act.busy} onClick={() => void runCheck()} data-testid="zama-stack-check">
          Run live check (chain 97, no gas)
        </Button>
        {act.status ? <span className="status-line">{act.status}</span> : null}
      </div>
      <p className="muted small" style={{ margin: 0 }}>
        Relayer: <span className="mono">{ZAMA_RELAYER_URL}</span> · FHE key + CRS verified by the SDK against
        KMSGeneration on Sepolia.
      </p>
    </Card>
  );
}

export function EncryptSelfTestCard() {
  const { liveAccount, backend } = useConsole();
  const [result, setResult] = useState<LiveEncrypted & { contract: Address; user: Address }>();
  const [tkms, setTkms] = useState<Awaited<ReturnType<typeof tkmsSelfTest>>>();
  const act = useAction();
  const tkmsAct = useAction();
  const contract = backend.mode === 'live' ? backend.vault : PREDICTED_VAULT;
  const user = liveAccount ?? TESTNET_DEPLOYER;
  const d = result ? decodeHandle(result.handle) : undefined;
  return (
    <Card
      title={
        <>
          Live client-side encryption <Badge tone="live">real · chain 97</Badge>
        </>
      }
      subtitle="Works before the deploy: encrypts 1.25 cUSDm in this browser with Zama’s TFHE WASM + ZK proof and gets it verified by the testnet coprocessors via the relayer. No wallet, no gas."
      testId="encrypt-selftest"
    >
      <dl className="kv">
        <dt>contract</dt>
        <dd>
          <Addr address={contract} />{' '}
          <span className="muted small">
            {backend.mode === 'live' ? 'bound vault' : 'predicted vault address (deployer nonce 1)'}
          </span>
        </dd>
        <dt>user</dt>
        <dd>
          <Addr address={user} />{' '}
          <span className="muted small">{liveAccount ? 'your wallet' : 'testnet deployer (public address)'}</span>
        </dd>
      </dl>
      <div className="btn-row">
        <Button
          variant="primary"
          busy={act.busy}
          onClick={() =>
            act.run(async (p) => {
              setResult(undefined);
              const r = await encryptU64(1_250_000n, contract, user, p);
              setResult({ ...r, contract, user });
            })
          }
          data-testid="encrypt-selftest-run"
        >
          🔐 Encrypt 1.25 with Zama (live)
        </Button>
        <Button
          busy={tkmsAct.busy}
          onClick={() =>
            tkmsAct.run(async (p) => {
              setTkms(undefined);
              setTkms(await tkmsSelfTest(p));
            })
          }
          data-testid="tkms-selftest-run"
          title="Loads the decryption client (TKMS WASM) and generates an ephemeral transport key pair — no wallet, no gas"
        >
          🔑 Decryption client self-test
        </Button>
        {act.busy && act.status ? <span className="status-line">{act.status}</span> : null}
      </div>
      {!act.busy && act.status ? <Notice tone="bad">{act.status}</Notice> : null}
      {result && d ? (
        <Notice tone="ok" testId="encrypt-selftest-result">
          <div>
            Handle <HandleChip handle={result.handle} source="LIVE" /> · <b>{d.typeName}</b> ·{' '}
            {describeChain(d.chainId)} · input #{d.index}
          </div>
          <div className="small muted" style={{ marginTop: 4 }}>
            input proof {result.proofBytes} bytes (coprocessor-signed) · {(result.ms / 1000).toFixed(1)} s · this is
            exactly what <span className="mono">pay()</span> / <span className="mono">configureAgent()</span> receive as{' '}
            <span className="mono">externalEuint64</span> + proof.
          </div>
        </Notice>
      ) : null}
      {tkmsAct.busy && tkmsAct.status ? <div className="status-line">{tkmsAct.status}</div> : null}
      {!tkmsAct.busy && tkmsAct.status ? <Notice tone="bad">{tkmsAct.status}</Notice> : null}
      {tkms ? (
        <Notice tone="ok" testId="tkms-selftest-result">
          Decryption client ready: <b>TKMS {tkms.tkmsVersion}</b> WASM loaded in this browser; ephemeral transport key
          pair generated in {tkms.ms} ms (public key {tkms.publicKeyBytes} bytes; the private key never leaves this
          tab). The only remaining step of user decryption is the ACL-gated relayer → KMS call, which needs a deployed
          vault.
        </Notice>
      ) : null}
    </Card>
  );
}

function DeploymentCard({ deployment }: { deployment: DeploymentState }) {
  const d = deployment.deployment;
  if (!d) {
    return (
      <Card
        title="BSC testnet deployment record"
        subtitle="Read at runtime from ./deployments/bscTestnet.json — written by `npm run deploy:bsc-testnet`, never edited by hand."
        right={<Badge tone="warn">{deployment.loaded ? deployment.status : 'checking…'}</Badge>}
        testId="deployment-record"
      >
        <p className="text-2 small" style={{ margin: 0 }}>
          No on-chain deployment yet, so there are no BSC testnet transactions to show (none are invented). The deployer{' '}
          <span className="mono">{TESTNET_DEPLOYER}</span> needs 0.05 tBNB from the{' '}
          <a href={FAUCET_URL} target="_blank" rel="noreferrer">
            BNB Chain faucet
          </a>
          ; the deploy script then records every transaction hash here.
        </p>
      </Card>
    );
  }
  return (
    <Card
      title="BSC testnet deployment record"
      subtitle={`From ./deployments/bscTestnet.json · generated ${d.generatedAt ?? '—'} by scripts/deploy-and-demo.ts`}
      right={
        <>
          <Badge tone="live">{d.status ?? 'deployed'}</Badge>
          {d.pass !== undefined ? (
            <Badge tone={d.pass ? 'ok' : 'bad'}>{d.pass ? 'DEMO PASS' : 'DEMO FAIL'}</Badge>
          ) : null}
        </>
      }
      testId="deployment-record"
    >
      <div className="stats">
        {deployment.vault ? <Stat label="BastionVault" value={<Addr address={deployment.vault} link />} /> : null}
        {deployment.token ? <Stat label="cUSDm token" value={<Addr address={deployment.token} link />} /> : null}
        {d.decrypted
          ? Object.entries(d.decrypted).map(([k, v]) => (
              <Stat key={k} label={k} value={v} hint="decrypted by its own key" />
            ))
          : null}
      </div>
      {d.txs?.length ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Step</th>
                <th className="num">Block</th>
                <th className="num">Gas</th>
                <th>Transaction</th>
              </tr>
            </thead>
            <tbody>
              {d.txs.map((t) => (
                <tr key={t.hash}>
                  <td>{t.step}</td>
                  <td className="num small">{fmtInt(t.block)}</td>
                  <td className="num small">{fmtInt(t.gasUsed)}</td>
                  <td className="mono small">
                    <a href={txUrl(t.hash)} target="_blank" rel="noreferrer">
                      {shortHex(t.hash, 8, 6)} ↗
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </Card>
  );
}

function ArchitectureCard() {
  return (
    <Card
      title="How it fits together"
      subtitle="Same flow in both modes; only the bottom layer changes."
      testId="architecture"
    >
      <ol className="small text-2" style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 6 }}>
        <li>
          <b>Encrypt (browser):</b> <span className="mono">@fhevm/sdk</span> encrypts caps / amounts with TFHE + a ZK
          proof; Zama’s coprocessors (3 of 5) sign the input for (contract, user).
        </li>
        <li>
          <b>Decide (chain):</b> <span className="mono">BastionVault.pay()</span> runs{' '}
          <span className="mono">add / le / le / ge / and / and / select</span> symbolically through FHEVMExecutor;
          coprocessors evaluate the ciphertexts off-chain.
        </li>
        <li>
          <b>Settle:</b> ERC-7984 <span className="mono">confidentialTransfer</span> moves{' '}
          <i>min(approved, vault balance)</i> — 0 instead of a revert, so outcomes never leak.
        </li>
        <li>
          <b>Authorise:</b> the vault writes per-handle ACL grants (owner, agent, merchant, auditor) in Zama’s ACL
          contract.
        </li>
        <li>
          <b>Decrypt (browser):</b> EIP-712 permit → relayer → KMS (7 of 13) re-encrypts to your ephemeral key → local
          decrypt.
        </li>
      </ol>
      <Notice>
        <b>Sandbox</b> replaces layers 1–5 with a deterministic in-browser model (parity-tested against the Solidity
        suite and the recorded run). <b>Live</b> uses the real SDK, relayer, BSC testnet and KMS. Source:{' '}
        <a href={REPO_URL}>GitHub</a>.
      </Notice>
    </Card>
  );
}

function TraceCard() {
  const { inspect } = useConsole();
  if (!localTrace) return null;
  const t = localTrace;
  return (
    <Card
      title={
        <>
          Recorded local end-to-end run <Badge tone="local">local FHEVM · chain 31337</Badge>
        </>
      }
      subtitle={`${t.environment.disclaimer} Generated ${t.generatedAt} by ${t.generator}.`}
      right={<Badge tone={t.summary.pass ? 'ok' : 'bad'}>{t.summary.pass ? 'TRACE PASS' : 'FAIL'}</Badge>}
      testId="local-trace"
    >
      <div className="stats">
        <Stat label="pay() HCU" value={fmtInt(t.hcu.pay.global)} hint={`depth ${fmtInt(t.hcu.pay.maxDepth)}`} />
        <Stat
          label="configureAgent() HCU"
          value={fmtInt(t.hcu.configureAgent.global)}
          hint="2 verified inputs + 1 trivial encrypt"
        />
        <Stat label="Merchant balance" value={t.summary.merchantBalance} hint="1.25 + 0 + 5.00" />
        <Stat label="Agent spend (agent key)" value={t.summary.agentViewOwnSpent} hint="the 7.50 attempt settled 0" />
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Step</th>
              <th>From</th>
              <th>Result</th>
              <th className="num">Gas</th>
              <th className="num">HCU</th>
              <th>Local tx hash</th>
              <th>Handles</th>
            </tr>
          </thead>
          <tbody>
            {t.steps.map((s) => (
              <tr key={s.id}>
                <td>
                  <div>{s.label}</div>
                  <div className="muted small mono">{s.call}</div>
                  {s.outcome ? <div className="small text-2">{s.outcome}</div> : null}
                </td>
                <td className="small">{s.from}</td>
                <td>
                  {s.status === 'success' ? (
                    <Badge tone="ok">success</Badge>
                  ) : (
                    <Badge tone="warn">{s.revert ?? 'reverted'}</Badge>
                  )}
                </td>
                <td className="num small">{s.gasUsed ? fmtInt(s.gasUsed) : '—'}</td>
                <td className="num small">{s.hcu ? fmtInt(s.hcu.global) : '—'}</td>
                <td className="mono small" title={s.txHash}>
                  {s.txHash ? shortHex(s.txHash, 6, 4) : <span className="muted">simulated revert · no tx</span>}
                </td>
                <td>
                  {[
                    ...(s.encryptedInputs ?? []).map((i) => ({ name: `${i.name} (input)`, handle: i.handle })),
                    ...(s.resultHandles ?? []),
                  ]
                    .filter((h, i, arr) => arr.findIndex((x) => x.handle === h.handle) === i)
                    .slice(0, 3)
                    .map((h) => (
                      <div key={h.name} className="small nowrap">
                        <span className="muted">{h.name}</span>{' '}
                        <HandleChip handle={h.handle} source="LOCAL" onInspect={inspect} />
                      </div>
                    ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Final handle (ground truth by decrypt attempts)</th>
              <th>Handle</th>
              <th className="num">Plaintext</th>
              {(['owner', 'agent', 'merchant', 'auditor', 'stranger'] as const).map((k) => (
                <th key={k} className="center">
                  {k}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {t.handles.map((h) => (
              <tr key={h.label}>
                <td className="mono small">{h.label}</td>
                <td>
                  <HandleChip handle={h.handle} source="LOCAL" onInspect={inspect} />
                </td>
                <td className="num">{fmtUsd(BigInt(h.plaintext))}</td>
                {(['owner', 'agent', 'merchant', 'auditor', 'stranger'] as const).map((k) => (
                  <td key={k} className="center">
                    {h.acl[k] ? <span className="yes">✓</span> : <span className="no">✗</span>}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function TestSuitesCard() {
  const hardhat = testNames(hardhatTestSrc);
  const engine = testNames(engineTestSrc);
  const traceTests = testNames(traceTestSrc);
  return (
    <Card
      title="Test suites behind this console"
      subtitle="Names parsed at build time from the actual test files."
      right={
        vitestResults ? (
          <Badge tone={vitestResults.success ? 'ok' : 'bad'}>
            sandbox suite {vitestResults.numPassedTests}/{vitestResults.numTotalTests} passed ·{' '}
            {new Date(vitestResults.startTime).toISOString().slice(0, 10)}
          </Badge>
        ) : undefined
      }
      testId="test-suites"
    >
      <div className="grid">
        <div>
          <div className="small" style={{ marginBottom: 6 }}>
            <b>Solidity / Hardhat FHEVM</b> — <span className="mono">test/BastionVault.ts</span> · {hardhat.length}{' '}
            tests · run <span className="mono">npm test</span>
          </div>
          <ol className="small text-2" style={{ margin: 0, paddingLeft: 18 }}>
            {hardhat.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ol>
        </div>
        <div>
          <div className="small" style={{ marginBottom: 6 }}>
            <b>Sandbox parity</b> — <span className="mono">web/src/lib/sandbox/*.test.ts</span> ·{' '}
            {engine.length + traceTests.length} tests · run <span className="mono">npm --prefix web test</span>
          </div>
          <ol className="small text-2" style={{ margin: 0, paddingLeft: 18 }}>
            {[...engine, ...traceTests].map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ol>
        </div>
      </div>
    </Card>
  );
}
