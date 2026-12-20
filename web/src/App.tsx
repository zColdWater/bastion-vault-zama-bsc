import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { getAddress, isAddress, type Address } from 'viem';

import { ConsoleContext, decryptKey, type ConsoleState, type DecryptEntry } from './components/context';
import { LiveControls, LiveUnbound, useLiveSession } from './components/live';
import { ActivityLog, BrandMark, Footer, HandleDrawer, TabBar, type Tab } from './components/shell';
import { Badge, Button } from './components/ui';
import { createDemoSandbox, createLiveBackend, createSandboxBackend, simTxToView, type TxView } from './lib/backend';
import { FAUCET_URL, TESTNET_DEPLOYER } from './lib/chain';
import { loadDeployment, type DeploymentState } from './lib/deployments';
import { shortHex } from './lib/format';
import { AgentView } from './views/AgentView';
import { EvidenceView } from './views/EvidenceView';
import { MerchantView } from './views/MerchantView';
import { OwnerView } from './views/OwnerView';

type Mode = 'sandbox' | 'live';

const TAB_IDS: Tab[] = ['owner', 'agent', 'merchant', 'evidence'];
const tabFromHash = (): Tab => {
  const h = window.location.hash.replace('#', '') as Tab;
  return TAB_IDS.includes(h) ? h : 'owner';
};
const modeFromUrl = (): Mode | undefined => {
  const m = new URLSearchParams(window.location.search).get('mode');
  return m === 'live' || m === 'sandbox' ? m : undefined;
};

export default function App() {
  const [deployment, setDeployment] = useState<DeploymentState>({ loaded: false, status: 'loading' });
  const [mode, setModeState] = useState<Mode>(() => modeFromUrl() ?? 'sandbox');
  const [modeTouched, setModeTouched] = useState(() => modeFromUrl() !== undefined);
  const [tab, setTabState] = useState<Tab>(tabFromHash);
  const [engine, setEngine] = useState(() => createDemoSandbox('demo'));
  const snap = useSyncExternalStore(engine.subscribe, engine.getSnapshot);
  const [decrypted, setDecryptedMap] = useState<Map<string, DecryptEntry>>(new Map());
  const [lastPay, setLastPay] = useState<TxView>();
  const [inspectTarget, setInspectTarget] = useState<string>();

  // deployments/bscTestnet.json decides the default mode: Live when a vault is published, Sandbox otherwise.
  useEffect(() => {
    const ctrl = new AbortController();
    void loadDeployment(ctrl.signal).then((d) => {
      setDeployment(d);
      if (d.vault && !modeTouched) setModeState('live');
    });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onHash = () => setTabState(tabFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const setTab = (t: Tab) => {
    setTabState(t);
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${t}`);
  };
  const clearSession = () => {
    setDecryptedMap(new Map());
    setLastPay(undefined);
    setInspectTarget(undefined);
  };
  const setMode = (m: Mode) => {
    setModeTouched(true);
    setModeState(m);
    clearSession();
  };
  const resetSandbox = (kind: 'demo' | 'fresh') => {
    setEngine(createDemoSandbox(kind));
    clearSession();
  };

  const live = useLiveSession(mode === 'live', deployment);
  useEffect(() => setDecryptedMap(new Map()), [live.account]);

  const sandboxBackend = useMemo(() => createSandboxBackend(engine, snap.version), [engine, snap.version]);
  const fileAccounts = deployment.deployment?.accounts;
  const asAddr = (a?: string): Address | undefined => (a && isAddress(a) ? getAddress(a) : undefined);
  const liveBackend = useMemo(() => {
    if (!live.core || !live.binding.vault) return undefined;
    const fromFile = live.binding.vault === deployment.vault;
    return createLiveBackend({
      version: live.version,
      vault: live.binding.vault,
      token: live.core.token,
      owner: live.core.owner,
      auditor: live.core.auditor,
      now: live.core.blockTime,
      windowStart: live.core.currentWindowStart,
      account: live.account,
      wallet: live.walletClient,
      chainOk: live.chainOk,
      knownAccounts: fromFile
        ? {
            owner: asAddr(fileAccounts?.owner),
            agent: asAddr(fileAccounts?.agent),
            merchant: asAddr(fileAccounts?.merchant),
          }
        : {},
      record: live.record,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live.core, live.binding.vault, live.version, live.account, live.walletClient, live.chainOk, deployment.vault]);

  const backend = mode === 'live' && liveBackend ? liveBackend : sandboxBackend;
  const liveBlocker =
    mode !== 'live'
      ? undefined
      : !live.account
        ? 'Connect a wallet first'
        : !live.chainOk
          ? 'Switch the wallet to BSC testnet (97)'
          : undefined;

  const setDecrypted = useCallback((actor: Address, handle: string, entry: DecryptEntry) => {
    setDecryptedMap((m) => new Map(m).set(decryptKey(actor, handle), entry));
  }, []);

  const activity: TxView[] = mode === 'live' ? live.activity : [...snap.txs].reverse().map((t) => simTxToView(t));

  const ctx: ConsoleState = {
    backend,
    source: mode === 'live' && liveBackend ? 'LIVE' : 'SIM',
    liveAccount: mode === 'live' ? live.account : undefined,
    liveReady: mode === 'live' && !liveBlocker,
    liveBlocker,
    decrypted,
    setDecrypted,
    lastPay,
    setLastPay,
    activity,
    inspect: setInspectTarget,
  };

  const roleView = mode === 'live' && !liveBackend && tab !== 'evidence';

  return (
    <ConsoleContext.Provider value={ctx}>
      <div className="app">
        <header className="header">
          <div className="brand">
            <BrandMark />
            <div style={{ minWidth: 0 }}>
              <div className="brand-title">BastionVault Console</div>
              <div className="brand-sub">Confidential spend policies for AI agents · Zama FHEVM × BNB Smart Chain</div>
            </div>
          </div>
          <div className="header-spacer" />
          <div className="segmented" role="group" aria-label="Mode">
            <button
              type="button"
              aria-pressed={mode === 'sandbox'}
              onClick={() => setMode('sandbox')}
              data-testid="mode-sandbox"
            >
              <span className="dot sim" /> Interactive Sandbox
            </button>
            <button
              type="button"
              aria-pressed={mode === 'live'}
              onClick={() => setMode('live')}
              data-testid="mode-live"
            >
              <span className={`dot ${deployment.vault ? 'live' : 'warn'}`} /> BSC Testnet Live
            </button>
          </div>
        </header>

        {mode === 'sandbox' ? (
          <section className="banner sim" data-testid="banner-sandbox">
            <div>
              <h2>
                Interactive FHEVM Sandbox (Pre-Testnet Deploy) <Badge tone="sim">simulated · no chain</Badge>
                <Badge tone="ok">parity-tested vs Solidity suite + recorded run</Badge>
              </h2>
              <p>
                A deterministic in-browser model of <span className="mono">BastionVault.sol</span> + its ERC-7984 token:
                the same checks, custom-error reverts, FHE operation graph, ACL grants and HCU cost as the contracts.
                Nothing here touches a chain — <b>SIM</b> handles are not ciphertexts and sim ids are not transactions.
                Recorded handles from a real local FHEVM run are tagged <b>LOCAL</b> (Evidence tab).
              </p>
              <p style={{ marginTop: 6 }}>
                BSC testnet deployment:{' '}
                {deployment.vault ? (
                  <>
                    <Badge tone="live">deployed</Badge> vault <span className="mono">{shortHex(deployment.vault)}</span>{' '}
                    — switch to Live.
                  </>
                ) : (
                  <>
                    <Badge tone="warn">{deployment.loaded ? deployment.status : 'checking…'}</Badge> waiting for 0.05
                    tBNB at <span className="mono">{shortHex(TESTNET_DEPLOYER)}</span> (
                    <a href={FAUCET_URL} target="_blank" rel="noreferrer">
                      faucet
                    </a>
                    , human CAPTCHA). Live encryption against chain 97 already works in Evidence.
                  </>
                )}
              </p>
            </div>
            <div className="banner-actions">
              <Button size="sm" onClick={() => resetSandbox('demo')} data-testid="reset-demo">
                ↺ Reset demo state
              </Button>
              <Button size="sm" variant="ghost" onClick={() => resetSandbox('fresh')}>
                Fresh vault
              </Button>
              {backend.advanceTime ? (
                <Button size="sm" variant="ghost" onClick={() => backend.advanceTime?.(86_400)}>
                  ⏩ +24h
                </Button>
              ) : null}
            </div>
          </section>
        ) : (
          <section className="banner live" data-testid="banner-live">
            <div>
              <h2>
                BSC Testnet Live Mode <Badge tone="live">chain 97</Badge>
                <Badge tone="gold">@fhevm/sdk 0.14.9 · Zama relayer + KMS</Badge>
                {liveBackend ? <Badge tone="ok">vault bound</Badge> : <Badge tone="warn">no vault bound</Badge>}
              </h2>
              <p>
                Real client-side encryption, real transactions from your wallet, real user decryption. Handles are
                tagged <b>LIVE</b>; transaction links go to BscScan. Your keys never leave your wallet; transport keys
                stay in this tab.
              </p>
              <div style={{ marginTop: 10 }}>
                <LiveControls live={live} deployment={deployment} />
              </div>
            </div>
          </section>
        )}

        <TabBar tab={tab} onTab={setTab} />

        {roleView ? (
          <LiveUnbound deployment={deployment} onEvidence={() => setTab('evidence')} />
        ) : tab === 'owner' ? (
          <OwnerView key={`${mode}-${backend.vault}`} />
        ) : tab === 'agent' ? (
          <AgentView key={`${mode}-${backend.vault}`} />
        ) : tab === 'merchant' ? (
          <MerchantView key={`${mode}-${backend.vault}`} />
        ) : (
          <EvidenceView inspectTarget={inspectTarget} deployment={deployment} />
        )}

        {!roleView && tab !== 'evidence' ? (
          <div style={{ marginTop: 16 }}>
            <ActivityLog txs={activity} backend={backend} />
          </div>
        ) : null}

        <Footer />
      </div>
      {tab !== 'evidence' ? <HandleDrawer handle={inspectTarget} onClose={() => setInspectTarget(undefined)} /> : null}
    </ConsoleContext.Provider>
  );
}
