/**
 * Data-driven parity: replays the scenario recorded by `npm run trace:export` (the real Solidity contracts on
 * Hardhat's local FHEVM) through the sandbox engine and requires the same outcome for every step — reverts,
 * per-transaction HCU (global + depth), final plaintexts and the decryptability matrix of every handle.
 */
import { keccak256, toHex, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import trace from '../../data/local-e2e-trace.json';
import { SandboxVault, VaultRevert } from './engine';

type Actor = 'owner' | 'agent' | 'merchant' | 'merchant2' | 'auditor' | 'stranger';
const A = trace.actors as Record<Actor, Address>;
const VAULT = trace.contracts.BastionVault as Address;
const TOKEN = trace.contracts.MockConfidentialUSD as Address;
const USD = (n: number) => BigInt(Math.round(n * 1_000_000));
const inv = (label: string): Hex => keccak256(toHex(label));

function replay() {
  const v = new SandboxVault({ owner: A.owner, vault: VAULT, token: TOKEN, now: 1_766_000_000 });
  const enc = (value: bigint, user: Address) => v.encryptInput(value, VAULT, user);
  const hcu = new Map<string, { global: number; maxDepth: number }>();
  const reverts = new Map<string, string>();
  const step = (id: string, fn: () => { hcu: { global: number; maxDepth: number } }) => {
    try {
      hcu.set(id, fn().hcu);
    } catch (e) {
      if (!(e instanceof VaultRevert)) throw e;
      reverts.set(id, e.errorName);
    }
  };
  const label = (id: string) => trace.steps.find((s) => s.id === id)?.invoice?.label ?? id;
  step('mint', () => v.tokenMint(A.owner, VAULT, USD(1_000)));
  step('allowlist-merchant', () => v.setMerchant(A.owner, A.merchant, true));
  step('configure-agent', () => v.configureAgent(A.owner, A.agent, enc(USD(5), A.owner), enc(USD(20), A.owner)));
  step('pay-1', () => v.pay(A.agent, A.merchant, inv(label('pay-1')), enc(USD(1.25), A.agent)).tx);
  step('pay-2', () => v.pay(A.agent, A.merchant, inv(label('pay-2')), enc(USD(7.5), A.agent)).tx);
  step('pay-3', () => v.pay(A.agent, A.merchant, inv(label('pay-3')), enc(USD(5), A.agent)).tx);
  step('replay-invoice-1', () => v.pay(A.agent, A.merchant, inv(label('pay-1')), enc(USD(1.25), A.agent)).tx);
  step('pay-merchant2', () => v.pay(A.agent, A.merchant2, inv('merchant2'), enc(USD(1), A.agent)).tx);
  step('stranger-pays', () => v.pay(A.stranger, A.merchant, inv('stranger'), enc(USD(1), A.stranger)).tx);
  step('set-auditor', () => v.setAuditor(A.owner, A.auditor));
  for (const id of [1, 2, 3]) step(`grant-receipt-${String(id)}`, () => v.grantReceiptAccess(A.owner, id));
  step('refresh-policy-access', () => v.refreshPolicyAccess(A.owner, A.agent));
  return { v, hcu, reverts };
}

describe('sandbox ≡ recorded local E2E run of the real contracts', () => {
  const { v, hcu, reverts } = replay();

  it('reverts exactly where the contracts reverted, with the same custom error', () => {
    for (const s of trace.steps.filter((x) => x.status === 'reverted')) {
      expect(reverts.get(s.id), s.id).toBe(s.revert);
    }
    expect(reverts.size).toBe(trace.steps.filter((x) => x.status === 'reverted').length);
  });

  it('reproduces the measured HCU (global and depth) of every FHE transaction', () => {
    const measured = trace.steps.filter((s) => s.hcu);
    expect(measured.length).toBeGreaterThanOrEqual(5);
    for (const s of measured) expect(hcu.get(s.id), s.id).toEqual(s.hcu);
  });

  it('ends with the same plaintexts and the same decryptability matrix for every recorded handle', () => {
    const p = v.policyOf(A.agent);
    const handleOf: Record<string, Hex> = {
      'policy.perTxCap': p.perTxCap,
      'policy.dailyCap': p.dailyCap,
      'policy.spentInWindow': p.spentInWindow,
      'receipt#1.amount': v.receiptOf(1).amount,
      'receipt#2.amount': v.receiptOf(2).amount,
      'receipt#3.amount': v.receiptOf(3).amount,
      'token.balanceOf(merchant)': v.balanceHandleOf(A.merchant),
      'token.balanceOf(vault)': v.balanceHandleOf(VAULT),
    };
    for (const h of trace.handles) {
      const handle = handleOf[h.label];
      expect(handle, h.label).toBeDefined();
      expect(v.peek(handle!), h.label).toBe(BigInt(h.plaintext));
      const contract = h.label.startsWith('token.') ? 'token' : 'vault';
      for (const [who, allowed] of Object.entries(h.acl)) {
        let ok = true;
        try {
          v.userDecrypt(handle!, A[who as Actor], contract);
        } catch {
          ok = false;
        }
        expect(ok, `${h.label} decryptable by ${who}`).toBe(allowed);
      }
    }
  });
});
