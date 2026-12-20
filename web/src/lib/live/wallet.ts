import { createWalletClient, custom, getAddress, type Address } from 'viem';
import { bscTestnet } from 'viem/chains';

import { BSC_TESTNET } from '../chain';

export interface Eip1193Provider {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface WalletInfo {
  uuid: string;
  name: string;
  icon?: string;
  rdns: string;
  provider: Eip1193Provider;
}

interface Eip6963AnnounceEvent extends Event {
  detail: { info: { uuid: string; name: string; icon: string; rdns: string }; provider: Eip1193Provider };
}

declare global {
  interface Window {
    ethereum?: Eip1193Provider & { isMetaMask?: boolean; isRabby?: boolean; isOkxWallet?: boolean };
  }
}

/**
 * EIP-6963 multi-wallet discovery (MetaMask, Rabby, OKX, Coinbase… all announce themselves), with the
 * legacy injected `window.ethereum` as a fallback. Returns an unsubscribe function.
 */
export function discoverWallets(onChange: (wallets: WalletInfo[]) => void): () => void {
  const found = new Map<string, WalletInfo>();
  const emit = () => onChange([...found.values()]);
  const onAnnounce = (event: Event) => {
    const { info, provider } = (event as Eip6963AnnounceEvent).detail;
    if (!found.has(info.rdns)) {
      found.set(info.rdns, { uuid: info.uuid, name: info.name, icon: info.icon, rdns: info.rdns, provider });
      emit();
    }
  };
  window.addEventListener('eip6963:announceProvider', onAnnounce);
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  const fallbackTimer = window.setTimeout(() => {
    const eth = window.ethereum;
    if (found.size === 0 && eth) {
      const name = eth.isRabby
        ? 'Rabby'
        : eth.isOkxWallet
          ? 'OKX Wallet'
          : eth.isMetaMask
            ? 'MetaMask'
            : 'Injected wallet';
      found.set('injected', { uuid: 'injected', name, rdns: 'injected', provider: eth });
      emit();
    }
  }, 400);
  return () => {
    window.removeEventListener('eip6963:announceProvider', onAnnounce);
    window.clearTimeout(fallbackTimer);
  };
}

export async function requestAccount(provider: Eip1193Provider): Promise<Address> {
  const accounts = (await provider.request({ method: 'eth_requestAccounts' })) as string[];
  if (!accounts[0]) throw new Error('The wallet returned no account');
  return getAddress(accounts[0]);
}

export async function readChainId(provider: Eip1193Provider): Promise<number> {
  return Number(BigInt((await provider.request({ method: 'eth_chainId' })) as string));
}

/** Switches the wallet to chain 97, adding the network first if the wallet does not know it (EIP-3085). */
export async function ensureBscTestnet(provider: Eip1193Provider): Promise<void> {
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: BSC_TESTNET.hexId }] });
  } catch (e) {
    const code = (e as { code?: number; data?: { originalError?: { code?: number } } }).code;
    const nested = (e as { data?: { originalError?: { code?: number } } }).data?.originalError?.code;
    if (code !== 4902 && nested !== 4902) throw e;
    await provider.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId: BSC_TESTNET.hexId,
          chainName: BSC_TESTNET.name,
          nativeCurrency: BSC_TESTNET.currency,
          rpcUrls: [BSC_TESTNET.rpcUrls[0]],
          blockExplorerUrls: [BSC_TESTNET.explorer],
        },
      ],
    });
  }
}

export function makeWalletClient(provider: Eip1193Provider, account: Address) {
  return createWalletClient({ account, chain: bscTestnet, transport: custom(provider) });
}

export type LiveWalletClient = ReturnType<typeof makeWalletClient>;
