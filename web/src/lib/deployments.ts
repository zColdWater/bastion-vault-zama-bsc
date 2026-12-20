import { getAddress, isAddress, type Address } from 'viem';

/**
 * Shape of deployments/bscTestnet.json as written by scripts/deploy-and-demo.ts. The site ships a copy at
 * ./deployments/bscTestnet.json: a "pending-faucet" placeholder until the deploy script overwrites it, so the
 * console can auto-wire with a plain `git push` (no rebuild) and never logs a 404.
 */
export interface BscDeployment {
  network?: string;
  chainId?: number;
  status?: string;
  generatedAt?: string;
  explorer?: string;
  contracts?: { BastionVault?: string; MockConfidentialUSD?: string } | null;
  accounts?: { owner?: string; agent?: string; merchant?: string };
  txs?: Array<{ step: string; hash: string; block: string; gasUsed: string; url?: string }>;
  decrypted?: Record<string, string>;
  pass?: boolean;
  note?: string;
}

export interface DeploymentState {
  loaded: boolean;
  /** The deployment file, when it names a BastionVault on chain 97. */
  deployment?: BscDeployment;
  vault?: Address;
  token?: Address;
  /** Placeholder / error description when there is no usable deployment. */
  status: string;
}

export const DEPLOYMENT_PATH = './deployments/bscTestnet.json';

export async function loadDeployment(signal?: AbortSignal): Promise<DeploymentState> {
  try {
    const res = await fetch(DEPLOYMENT_PATH, { cache: 'no-store', signal });
    if (!res.ok) return { loaded: true, status: `deployments/bscTestnet.json not published (HTTP ${res.status})` };
    const d = (await res.json()) as BscDeployment;
    const vault = d.contracts?.BastionVault;
    if (d.chainId === 97 && vault && isAddress(vault)) {
      const token = d.contracts?.MockConfidentialUSD;
      return {
        loaded: true,
        deployment: d,
        vault: getAddress(vault),
        token: token && isAddress(token) ? getAddress(token) : undefined,
        status: d.status ?? 'deployed',
      };
    }
    return { loaded: true, status: d.status ?? 'pending-faucet' };
  } catch (e) {
    if ((e as Error).name === 'AbortError') return { loaded: false, status: 'loading' };
    return { loaded: true, status: 'deployments/bscTestnet.json unavailable' };
  }
}

const PASTED_KEY = 'bastion.console.vault';

export function readUrlVault(): Address | undefined {
  const v = new URLSearchParams(window.location.search).get('vault');
  return v && isAddress(v) ? getAddress(v) : undefined;
}

export function readPastedVault(): Address | undefined {
  try {
    const v = window.localStorage.getItem(PASTED_KEY);
    return v && isAddress(v) ? getAddress(v) : undefined;
  } catch {
    return undefined;
  }
}

export function savePastedVault(v: Address | undefined) {
  try {
    if (v) window.localStorage.setItem(PASTED_KEY, v);
    else window.localStorage.removeItem(PASTED_KEY);
  } catch {
    // storage unavailable (private mode) — binding simply isn't remembered
  }
}
