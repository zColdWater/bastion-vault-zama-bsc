import { useEffect, useMemo, useState } from 'react';
import { getAddress, isAddress, type Address } from 'viem';

import type { TxView } from '../lib/backend';
import { FAUCET_URL, TESTNET_DEPLOYER } from '../lib/chain';
import { savePastedVault, readPastedVault, readUrlVault, type DeploymentState } from '../lib/deployments';
import { errorMessage, fmtInt, shortHex } from '../lib/format';
import { readVaultCore, type VaultCore } from '../lib/live/vault';
import {
  discoverWallets,
  ensureBscTestnet,
  makeWalletClient,
  readChainId,
  requestAccount,
  type WalletInfo,
} from '../lib/live/wallet';
import { Addr, Badge, Button, Notice } from './ui';

export type VaultSource = 'url' | 'file' | 'pasted';

/** Wallet (EIP-6963 / EIP-1193), chain and vault binding for BSC Testnet Live mode. */
export function useLiveSession(enabled: boolean, deployment: DeploymentState) {
  const [wallets, setWallets] = useState<WalletInfo[]>([]);
  const [wallet, setWallet] = useState<WalletInfo>();
  const [account, setAccount] = useState<Address>();
  const [chainId, setChainId] = useState<number>();
  const [error, setError] = useState<string>();
  const urlVault = useMemo(() => readUrlVault(), []);
  const [binding, setBinding] = useState<{ vault?: Address; source?: VaultSource }>(() =>
    urlVault ? { vault: urlVault, source: 'url' } : {},
  );
  const [core, setCore] = useState<VaultCore>();
  const [coreError, setCoreError] = useState<string>();
  const [version, setVersion] = useState(0);
  const [activity, setActivity] = useState<TxView[]>([]);

  useEffect(() => {
    if (!enabled) return;
    return discoverWallets(setWallets);
  }, [enabled]);

  // Default binding: URL param > deployments/bscTestnet.json > a previously pasted address.
  useEffect(() => {
    if (binding.vault) return;
    if (deployment.vault) setBinding({ vault: deployment.vault, source: 'file' });
    else if (deployment.loaded) {
      const pasted = readPastedVault();
      if (pasted) setBinding({ vault: pasted, source: 'pasted' });
    }
  }, [deployment.vault, deployment.loaded, binding.vault]);

  useEffect(() => {
    if (!enabled || !binding.vault) {
      setCore(undefined);
      return;
    }
    let alive = true;
    setCoreError(undefined);
    readVaultCore(binding.vault).then(
      (c) => alive && setCore(c),
      (e: unknown) => {
        if (!alive) return;
        setCore(undefined);
        setCoreError(errorMessage(e));
      },
    );
    return () => {
      alive = false;
    };
  }, [enabled, binding.vault, version]);

  useEffect(() => {
    const p = wallet?.provider;
    if (!p?.on) return;
    const onAccounts = (a: unknown) => {
      const list = a as string[];
      setAccount(list[0] ? getAddress(list[0]) : undefined);
    };
    const onChain = (c: unknown) => setChainId(Number(BigInt(c as string)));
    p.on('accountsChanged', onAccounts);
    p.on('chainChanged', onChain);
    return () => {
      p.removeListener?.('accountsChanged', onAccounts);
      p.removeListener?.('chainChanged', onChain);
    };
  }, [wallet]);

  const connect = async (w: WalletInfo) => {
    setError(undefined);
    try {
      const a = await requestAccount(w.provider);
      setWallet(w);
      setAccount(a);
      let c = await readChainId(w.provider);
      if (c !== 97) {
        await ensureBscTestnet(w.provider);
        c = await readChainId(w.provider);
      }
      setChainId(c);
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const switchChain = async () => {
    if (!wallet) return;
    setError(undefined);
    try {
      await ensureBscTestnet(wallet.provider);
      setChainId(await readChainId(wallet.provider));
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const disconnect = () => {
    setWallet(undefined);
    setAccount(undefined);
    setChainId(undefined);
  };
  const bindVault = (v: Address | undefined, source: VaultSource) => {
    if (source === 'pasted') savePastedVault(v);
    setBinding({ vault: v, source: v ? source : undefined });
  };
  const walletClient = useMemo(
    () => (wallet && account ? makeWalletClient(wallet.provider, account) : undefined),
    [wallet, account],
  );
  const refresh = () => setVersion((v) => v + 1);
  const record = (tx: TxView) => {
    setActivity((a) => [tx, ...a].slice(0, 60));
    setVersion((v) => v + 1);
  };
  return {
    wallets,
    wallet,
    account,
    chainId,
    chainOk: chainId === 97,
    error,
    binding,
    core,
    coreError,
    version,
    activity,
    walletClient,
    connect,
    switchChain,
    disconnect,
    bindVault,
    refresh,
    record,
  };
}

export type LiveSession = ReturnType<typeof useLiveSession>;

export function LiveControls({ live, deployment }: { live: LiveSession; deployment: DeploymentState }) {
  const [paste, setPaste] = useState('');
  return (
    <div className="stack" style={{ gap: 10 }} data-testid="live-controls">
      <div className="btn-row">
        <span className="small muted">Wallet</span>
        {live.account ? (
          <>
            <Addr address={live.account} link />
            {live.chainOk ? (
              <Badge tone="live">chain 97</Badge>
            ) : (
              <Badge tone="warn">chain {live.chainId ?? '?'}</Badge>
            )}
            {!live.chainOk ? (
              <Button size="sm" onClick={() => void live.switchChain()}>
                Switch to BSC testnet
              </Button>
            ) : null}
            <span className="small muted">via {live.wallet?.name}</span>
            <Button size="sm" variant="ghost" onClick={live.disconnect}>
              Disconnect
            </Button>
          </>
        ) : live.wallets.length > 0 ? (
          live.wallets.map((w) => (
            <Button key={w.rdns} size="sm" variant="primary" onClick={() => void live.connect(w)}>
              {w.icon ? <img src={w.icon} alt="" width={14} height={14} /> : null}
              Connect {w.name}
            </Button>
          ))
        ) : (
          <span className="small text-2">
            No EIP-1193 wallet detected — install MetaMask, Rabby or OKX Wallet to send transactions (reads work without
            one).
          </span>
        )}
      </div>
      <div className="btn-row">
        <span className="small muted">Vault</span>
        {live.binding.vault ? (
          <>
            <Addr address={live.binding.vault} link />
            <Badge tone={live.binding.source === 'file' ? 'live' : 'gold'}>
              {live.binding.source === 'file'
                ? 'deployments/bscTestnet.json'
                : live.binding.source === 'url'
                  ? '?vault= URL'
                  : 'pasted address'}
            </Badge>
            {live.core ? (
              <span className="small muted">
                owner {shortHex(live.core.owner, 4, 4)} · {live.core.receiptCount} receipts · block{' '}
                {fmtInt(live.core.block)}
              </span>
            ) : null}
            <Button size="sm" variant="ghost" onClick={live.refresh}>
              ↻ Refresh
            </Button>
          </>
        ) : (
          <span className="small text-2">
            not bound — deployments/bscTestnet.json says <b>{deployment.status}</b>
          </span>
        )}
        <input
          className="mono"
          style={{ maxWidth: 340 }}
          placeholder="paste a BastionVault address (chain 97)"
          value={paste}
          onChange={(e) => setPaste(e.target.value.trim())}
          aria-label="Vault address"
        />
        <Button
          size="sm"
          disabled={!isAddress(paste)}
          onClick={() => {
            live.bindVault(getAddress(paste), 'pasted');
            setPaste('');
          }}
        >
          Bind
        </Button>
        {deployment.vault && live.binding.source !== 'file' ? (
          <Button size="sm" variant="ghost" onClick={() => live.bindVault(deployment.vault, 'file')}>
            Use deployment file
          </Button>
        ) : null}
      </div>
      {live.coreError ? <Notice tone="bad">{live.coreError}</Notice> : null}
      {live.error ? <Notice tone="bad">{live.error}</Notice> : null}
    </div>
  );
}

export function LiveUnbound({ deployment, onEvidence }: { deployment: DeploymentState; onEvidence: () => void }) {
  return (
    <div className="card" data-testid="live-unbound">
      <div className="card-body">
        <h3 style={{ margin: '0 0 8px' }}>No BastionVault bound on chain 97 yet</h3>
        <p className="text-2" style={{ marginTop: 0 }}>
          <span className="mono">deployments/bscTestnet.json</span> currently says <b>{deployment.status}</b>. The
          deploy is waiting only for <b>0.05 tBNB</b> at <span className="mono">{TESTNET_DEPLOYER}</span> (the{' '}
          <a href={FAUCET_URL} target="_blank" rel="noreferrer">
            BNB Chain faucet
          </a>{' '}
          has a CAPTCHA, so a human does it). Then <span className="mono">npm run deploy:bsc-testnet</span> writes the
          file, and a <span className="mono">git push</span> wires this page automatically — no rebuild.
        </p>
        <ul className="text-2 small" style={{ paddingLeft: 18 }}>
          <li>Paste any deployed BastionVault address above to use it right now.</li>
          <li>
            Or open{' '}
            <a
              href="#evidence"
              onClick={(e) => {
                e.preventDefault();
                onEvidence();
              }}
            >
              Evidence
            </a>{' '}
            for things that are live today: the Zama stack check on chain 97 and real client-side FHE encryption via
            Zama’s relayer.
          </li>
          <li>The Interactive Sandbox runs the full Owner / Agent / Merchant flow in the meantime.</li>
        </ul>
      </div>
    </div>
  );
}
