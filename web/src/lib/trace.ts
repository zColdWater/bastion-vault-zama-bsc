/**
 * The recorded local end-to-end trace written by `npm run trace:export` (scripts/export-sandbox-trace.ts):
 * the real BastionVault + MockConfidentialUSD contracts executed on Hardhat's in-process chain with the
 * local FHEVM mock. Handles, tx hashes, gas and HCU are genuine for that local chain (31337) — not testnet.
 */
export type ActorKey = 'owner' | 'agent' | 'merchant' | 'merchant2' | 'auditor' | 'stranger';

export interface TraceStep {
  id: string;
  label: string;
  from: ActorKey;
  call: string;
  status: 'success' | 'reverted';
  txHash?: string;
  block?: number;
  gasUsed?: string;
  revert?: string;
  hcu?: { global: number; maxDepth: number };
  encryptedInputs?: Array<{ name: string; plaintext: string; handle: string; inputProofBytes: number }>;
  resultHandles?: Array<{ name: string; handle: string }>;
  events?: string[];
  outcome?: string;
  invoice?: { label: string; invoiceId: string };
}

export interface TraceHandle {
  label: string;
  handle: string;
  type: 'euint64';
  plaintext: string;
  acl: Record<Exclude<ActorKey, 'merchant2'>, boolean>;
}

export interface LocalTrace {
  schema: 'bastionvault.local-e2e-trace/v1';
  generatedAt: string;
  generator: string;
  environment: { network: string; chainId: number; versions: Record<string, string>; disclaimer: string };
  actors: Record<ActorKey, `0x${string}`>;
  contracts: { MockConfidentialUSD: `0x${string}`; BastionVault: `0x${string}` };
  steps: TraceStep[];
  handles: TraceHandle[];
  hcu: { pay: { global: number; maxDepth: number }; configureAgent: { global: number; maxDepth: number } };
  summary: { pass: boolean; merchantBalance: string; ownerViewAgentSpent: string; agentViewOwnSpent: string };
}

const files = import.meta.glob<LocalTrace>('../data/local-e2e-trace.json', { eager: true, import: 'default' });

export const localTrace: LocalTrace | undefined = Object.values(files)[0];

/** Gas actually used by the same call in the recorded local run, for side-by-side display in the sandbox. */
export function recordedGas(fn: string, outcome?: 'settled' | 'zero'): string | undefined {
  if (!localTrace) return undefined;
  const byCall = (needle: string) =>
    localTrace.steps.find((s) => s.status === 'success' && s.call.startsWith(needle) && s.gasUsed);
  switch (fn) {
    case 'pay': {
      const pays = localTrace.steps.filter((s) => s.status === 'success' && s.call.startsWith('pay(') && s.gasUsed);
      const pick = outcome === 'zero' ? pays.find((s) => /0\.00|encrypted 0/i.test(s.outcome ?? '')) : pays[0];
      return (pick ?? pays[0])?.gasUsed;
    }
    case 'mint':
      return byCall('mint(')?.gasUsed;
    default:
      return byCall(`${fn}(`)?.gasUsed;
  }
}
