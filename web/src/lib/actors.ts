import { getAddress, type Address } from 'viem';

import { localTrace, type ActorKey } from './trace';

// Hardhat's well-known development accounts (public test keys) — the same ones the local E2E trace uses.
const DEFAULT_ACTORS: Record<ActorKey, Address> = {
  owner: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  agent: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  merchant: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
  merchant2: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
  auditor: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
  stranger: '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc',
};

const DEFAULT_CONTRACTS = {
  MockConfidentialUSD: '0x5FbDB2315678afecb367f032d93F642f64180aa3' as Address,
  BastionVault: '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512' as Address,
};

function normalize<T extends Record<string, string>>(o: T): { [K in keyof T]: Address } {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, getAddress(v)])) as { [K in keyof T]: Address };
}

export const SANDBOX_ACTORS = normalize(localTrace?.actors ?? DEFAULT_ACTORS);
export const SANDBOX_CONTRACTS = normalize(localTrace?.contracts ?? DEFAULT_CONTRACTS);

export const ACTOR_LABELS: Record<ActorKey, string> = {
  owner: 'Treasury owner',
  agent: 'AI agent (configured)',
  merchant: 'Merchant A · x402 API (allowlisted)',
  merchant2: 'Merchant B (not allowlisted)',
  auditor: 'Auditor (selective disclosure)',
  stranger: 'Rogue agent (no policy)',
};

export const ACTOR_SHORT: Record<ActorKey, string> = {
  owner: 'Owner',
  agent: 'Agent',
  merchant: 'Merchant A',
  merchant2: 'Merchant B',
  auditor: 'Auditor',
  stranger: 'Stranger',
};

export function sandboxLabel(address: string): string | undefined {
  const a = address.toLowerCase();
  if (a === SANDBOX_CONTRACTS.BastionVault.toLowerCase()) return 'BastionVault';
  if (a === SANDBOX_CONTRACTS.MockConfidentialUSD.toLowerCase()) return 'cUSDm token';
  const hit = (Object.keys(SANDBOX_ACTORS) as ActorKey[]).find((k) => SANDBOX_ACTORS[k].toLowerCase() === a);
  return hit ? ACTOR_SHORT[hit] : undefined;
}
