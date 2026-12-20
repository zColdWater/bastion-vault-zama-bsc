/**
 * Parity suite: every scenario of the Solidity test-suite (test/BastionVault.ts, 15 tests) replayed against
 * the in-browser sandbox engine with the same inputs and the same assertions. If the sandbox ever drifts
 * from the contract semantics, this file fails.
 */
import { keccak256, toHex, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import { AclDeniedError, SandboxVault, VaultRevert } from './engine';

const owner: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const agent: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const merchant: Address = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const merchant2: Address = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const auditor: Address = '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65';
const stranger: Address = '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc';
const VAULT: Address = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512';
const TOKEN: Address = '0x5FbDB2315678afecb367f032d93F642f64180aa3';

const USD = (n: number) => BigInt(Math.round(n * 1_000_000));
const invoice = (label: string): Hex => keccak256(toHex(label));
const ACL_DENIED = /not authorized to decrypt/;

function deploy(vaultFunding = USD(1_000)) {
  const v = new SandboxVault({ owner, vault: VAULT, token: TOKEN, now: 1_766_000_000 });
  if (vaultFunding > 0n) v.tokenMint(owner, VAULT, vaultFunding);
  v.setMerchant(owner, merchant, true);
  return v;
}
const enc = (v: SandboxVault, value: bigint, user: Address, contract: Address = VAULT) =>
  v.encryptInput(value, contract, user);
function configure(v: SandboxVault, who: Address, perTx: bigint, daily: bigint) {
  return v.configureAgent(owner, who, enc(v, perTx, owner), enc(v, daily, owner));
}
function pay(v: SandboxVault, from: Address, to: Address, inv: Hex, amount: bigint) {
  const { result, tx } = v.pay(from, to, inv, enc(v, amount, from));
  expect(tx.status, 'policy outcome must never surface as a revert').toBe('success');
  return { ...result, tx };
}
const spentOf = (v: SandboxVault, who: Address, viewer: Address) =>
  v.userDecrypt(v.policyOf(who).spentInWindow, viewer);
const receiptAmount = (v: SandboxVault, id: number, viewer: Address) => v.userDecrypt(v.receiptOf(id).amount, viewer);
const balanceOf = (v: SandboxVault, who: Address) => v.userDecrypt(v.balanceHandleOf(who), who, 'token');
function reverts(fn: () => unknown, name: string) {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(VaultRevert);
    expect((e as VaultRevert).errorName).toBe(name);
    return;
  }
  throw new Error(`expected revert ${name}`);
}

describe('sandbox parity with test/BastionVault.ts', () => {
  it('1. deploys with an immutable owner, the payment token and no receipts', () => {
    const v = deploy();
    expect(v.addresses.owner).toBe(owner);
    expect(v.addresses.token).toBe(TOKEN);
    expect(v.receiptCount()).toBe(0);
    expect(v.isMerchant(merchant)).toBe(true);
    expect(v.isMerchant(merchant2)).toBe(false);
  });

  it('2. stores encrypted caps: owner can decrypt them, the agent can only see its own spend', () => {
    const v = deploy();
    configure(v, agent, USD(5), USD(20));
    const p = v.policyOf(agent);
    expect(p.active).toBe(true);
    expect(p.windowStart).toBe(v.currentWindowStart());
    expect(p.perTxCap).not.toBe(zeroHash);
    expect(v.userDecrypt(p.perTxCap, owner)).toBe(USD(5));
    expect(v.userDecrypt(p.dailyCap, owner)).toBe(USD(20));
    expect(v.userDecrypt(p.spentInWindow, agent)).toBe(0n);
    expect(() => v.userDecrypt(p.perTxCap, agent)).toThrow(ACL_DENIED);
    expect(() => v.userDecrypt(p.dailyCap, agent)).toThrow(ACL_DENIED);
    expect(() => v.userDecrypt(p.spentInWindow, stranger)).toThrow(AclDeniedError);
  });

  it('3. settles a payment that fits both caps; only payer, payee and owner can read the receipt', () => {
    const v = deploy();
    configure(v, agent, USD(5), USD(20));
    pay(v, agent, merchant, invoice('x402:/v1/scan#1'), USD(1.25));
    expect(v.receiptCount()).toBe(1);
    const r = v.receiptOf(1);
    expect(r.agent).toBe(agent);
    expect(r.merchant).toBe(merchant);
    expect(r.invoiceId).toBe(invoice('x402:/v1/scan#1'));
    expect(v.receiptIdOfInvoice(invoice('x402:/v1/scan#1'))).toBe(1);
    expect(receiptAmount(v, 1, merchant)).toBe(USD(1.25));
    expect(receiptAmount(v, 1, agent)).toBe(USD(1.25));
    expect(receiptAmount(v, 1, owner)).toBe(USD(1.25));
    expect(() => receiptAmount(v, 1, stranger)).toThrow(ACL_DENIED);
    expect(balanceOf(v, merchant)).toBe(USD(1.25));
    expect(spentOf(v, agent, agent)).toBe(USD(1.25));
  });

  it('4. settles an encrypted 0 (without reverting) when a payment exceeds the per-payment cap', () => {
    const v = deploy();
    configure(v, agent, USD(5), USD(20));
    pay(v, agent, merchant, invoice('too-big'), USD(5.01));
    expect(receiptAmount(v, 1, owner)).toBe(0n);
    expect(balanceOf(v, merchant)).toBe(0n);
    expect(spentOf(v, agent, owner)).toBe(0n);
  });

  it('5. enforces the rolling 24h budget across several payments', () => {
    const v = deploy();
    configure(v, agent, USD(5), USD(12));
    pay(v, agent, merchant, invoice('d1'), USD(5));
    pay(v, agent, merchant, invoice('d2'), USD(5));
    pay(v, agent, merchant, invoice('d3'), USD(4)); // 14 > 12 -> 0
    pay(v, agent, merchant, invoice('d4'), USD(2)); // 12 == cap -> ok
    expect(receiptAmount(v, 3, owner)).toBe(0n);
    expect(receiptAmount(v, 4, owner)).toBe(USD(2));
    expect(spentOf(v, agent, owner)).toBe(USD(12));
    expect(balanceOf(v, merchant)).toBe(USD(12));
  });

  it('6. resets the budget in the next 24h window', () => {
    const v = deploy();
    configure(v, agent, USD(5), USD(5));
    pay(v, agent, merchant, invoice('w1'), USD(5));
    pay(v, agent, merchant, invoice('w1-over'), USD(1));
    expect(receiptAmount(v, 2, owner)).toBe(0n);
    const before = v.policyOf(agent).windowStart;
    v.advanceTime(86_400);
    pay(v, agent, merchant, invoice('w2'), USD(3));
    expect(v.policyOf(agent).windowStart).toBeGreaterThan(before);
    expect(receiptAmount(v, 3, owner)).toBe(USD(3));
    expect(spentOf(v, agent, owner)).toBe(USD(3));
    expect(balanceOf(v, merchant)).toBe(USD(8));
  });

  it('7. settles 0 and does not consume budget when the vault itself is underfunded', () => {
    const v = deploy(USD(2));
    configure(v, agent, USD(5), USD(20));
    pay(v, agent, merchant, invoice('u1'), USD(3));
    expect(receiptAmount(v, 1, owner)).toBe(0n);
    expect(spentOf(v, agent, owner)).toBe(0n);
    expect(balanceOf(v, merchant)).toBe(0n);
    pay(v, agent, merchant, invoice('u2'), USD(2));
    expect(receiptAmount(v, 2, owner)).toBe(USD(2));
    expect(spentOf(v, agent, owner)).toBe(USD(2));
  });

  it('8. rejects unknown or revoked agents, non-allowlisted merchants and replayed invoices', () => {
    const v = deploy();
    configure(v, agent, USD(5), USD(20));
    reverts(() => v.pay(stranger, merchant, invoice('s'), enc(v, USD(1), stranger)), 'NotActiveAgent');
    reverts(() => v.pay(agent, merchant2, invoice('m2'), enc(v, USD(1), agent)), 'MerchantNotAllowed');
    pay(v, agent, merchant, invoice('once'), USD(1));
    reverts(() => v.pay(agent, merchant, invoice('once'), enc(v, USD(1), agent)), 'InvoiceAlreadyUsed');
    pay(v, agent, merchant, zeroHash, USD(1)); // invoiceId 0 opts out of replay protection
    pay(v, agent, merchant, zeroHash, USD(1));
    v.revokeAgent(owner, agent);
    reverts(() => v.pay(agent, merchant, invoice('after-revoke'), enc(v, USD(1), agent)), 'NotActiveAgent');
  });

  it('9. restricts every configuration and treasury function to the owner', () => {
    const v = deploy();
    const a = enc(v, USD(1), stranger);
    reverts(() => v.configureAgent(stranger, stranger, a, a), 'NotOwner');
    reverts(() => v.setMerchant(stranger, stranger, true), 'NotOwner');
    reverts(() => v.setAuditor(stranger, stranger), 'NotOwner');
    reverts(() => v.revokeAgent(stranger, agent), 'NotOwner');
    reverts(() => v.withdraw(stranger, stranger, a), 'NotOwner');
  });

  it('10. keeps spend when an active agent is reconfigured (lowering a cap cannot reset a budget)', () => {
    const v = deploy();
    configure(v, agent, USD(5), USD(10));
    pay(v, agent, merchant, invoice('r1'), USD(4));
    configure(v, agent, USD(5), USD(6));
    pay(v, agent, merchant, invoice('r2'), USD(3)); // 7 > 6 -> 0
    pay(v, agent, merchant, invoice('r3'), USD(2)); // 6 -> ok
    expect(receiptAmount(v, 2, owner)).toBe(0n);
    expect(receiptAmount(v, 3, owner)).toBe(USD(2));
    expect(spentOf(v, agent, agent)).toBe(USD(6));
  });

  it('11. gives an auditor selective disclosure of policies and receipts', () => {
    const v = deploy();
    configure(v, agent, USD(5), USD(20));
    pay(v, agent, merchant, invoice('pre-audit'), USD(1));
    v.setAuditor(owner, auditor);
    expect(() => receiptAmount(v, 1, auditor)).toThrow(ACL_DENIED);
    v.grantReceiptAccess(owner, 1);
    v.refreshPolicyAccess(owner, agent);
    expect(receiptAmount(v, 1, auditor)).toBe(USD(1));
    expect(v.userDecrypt(v.policyOf(agent).perTxCap, auditor)).toBe(USD(5));
    pay(v, agent, merchant, invoice('post-audit'), USD(2));
    expect(receiptAmount(v, 2, auditor)).toBe(USD(2));
  });

  it('12. lets the owner withdraw an encrypted amount of treasury funds', () => {
    const v = deploy(USD(100));
    v.withdraw(owner, owner, enc(v, USD(40), owner));
    expect(balanceOf(v, owner)).toBe(USD(40));
  });

  it('13. guards zero addresses, unknown receipts and no-op access refreshes', () => {
    expect(() => new SandboxVault({ owner, vault: VAULT, token: zeroAddress })).toThrow(VaultRevert);
    expect(() => new SandboxVault({ owner: zeroAddress, vault: VAULT, token: TOKEN })).toThrow(VaultRevert);
    const v = deploy();
    const a = enc(v, USD(1), owner);
    reverts(() => v.configureAgent(owner, zeroAddress, a, a), 'ZeroAddress');
    reverts(() => v.setMerchant(owner, zeroAddress, true), 'ZeroAddress');
    reverts(() => v.withdraw(owner, zeroAddress, a), 'ZeroAddress');
    reverts(() => v.receiptOf(0), 'UnknownReceipt');
    reverts(() => v.receiptOf(1), 'UnknownReceipt');
    reverts(() => v.grantReceiptAccess(owner, 7), 'UnknownReceipt');
    expect(v.refreshPolicyAccess(owner, stranger).status).toBe('success');
  });

  it('14. mock token: owner-only mint, direct encrypted transfer, and no use of foreign handles', () => {
    const v = new SandboxVault({ owner, vault: VAULT, token: TOKEN, now: 1_766_000_000 });
    reverts(() => v.tokenMint(stranger, stranger, USD(1)), 'NotOwner');
    v.tokenMint(owner, owner, USD(10));
    v.tokenTransferExternal(owner, merchant, enc(v, USD(4), owner, TOKEN));
    expect(balanceOf(v, merchant)).toBe(USD(4));
    expect(balanceOf(v, owner)).toBe(USD(6));
    v.tokenTransferExternal(owner, merchant, enc(v, USD(100), owner, TOKEN)); // moves 0, no revert
    expect(balanceOf(v, merchant)).toBe(USD(4));
    reverts(
      () => v.tokenTransferHandle(stranger, stranger, v.balanceHandleOf(merchant)),
      'UnauthorizedUseOfEncryptedAmount',
    );
  });

  it('15. keeps a payment within the HCU budget — and reproduces the measured 1,407,096 HCU / depth 785,000', () => {
    const v = deploy();
    configure(v, agent, USD(5), USD(20));
    const { tx } = pay(v, agent, merchant, invoice('hcu'), USD(1));
    expect(tx.hcu.global).toBe(1_407_096);
    expect(tx.hcu.maxDepth).toBe(785_000);
    expect(tx.hcu.global).toBeLessThan(20_000_000);
  });
});

describe('sandbox invariants beyond the Solidity suite', () => {
  it('rolls back every state change of a reverted transaction (EVM atomicity)', () => {
    const v = deploy();
    configure(v, agent, USD(5), USD(20));
    const before = v.getSnapshot().state;
    reverts(() => v.pay(agent, merchant2, invoice('x'), enc(v, USD(1), agent)), 'MerchantNotAllowed');
    expect(v.getSnapshot().state.receipts).toEqual(before.receipts);
    expect(v.policyOf(agent).spentInWindow).toBe(before.policies.get(agent.toLowerCase())?.spentInWindow);
    expect(v.getSnapshot().txs.at(-1)?.status).toBe('reverted');
  });

  it('rejects an encrypted input bound to another sender (input proofs are per contract + user)', () => {
    const v = deploy();
    configure(v, agent, USD(5), USD(20));
    const stolen = enc(v, USD(1), owner); // encrypted for the owner, replayed by the agent
    reverts(() => v.pay(agent, merchant, invoice('stolen'), stolen), 'InvalidInputProof');
  });

  it('emits the same public event for approved and rejected payments (no outcome leak)', () => {
    const v = deploy();
    configure(v, agent, USD(5), USD(20));
    // Warm-up: the first payment to a merchant also trivially encrypts its uninitialised balance (+32 HCU).
    // That depends on public history, not on the outcome — so compare approved vs rejected from the same state.
    pay(v, agent, merchant, invoice('warm-up'), USD(1));
    const ok = pay(v, agent, merchant, invoice('ok'), USD(1)).tx;
    const no = pay(v, agent, merchant, invoice('no'), USD(9)).tx;
    expect(ok.hcu).toEqual(no.hcu);
    expect(ok.status).toBe(no.status);
    expect(ok.events.map((e) => e.split('(')[0])).toEqual(no.events.map((e) => e.split('(')[0]));
    expect(ok.fhe.map((s) => s.op)).toEqual(no.fhe.map((s) => s.op)); // identical op graph either way
  });

  it('guards uint64 wrap-around: a huge amount cannot overflow the running total past the cap', () => {
    const v = deploy();
    configure(v, agent, (1n << 64n) - 1n, USD(20));
    pay(v, agent, merchant, invoice('a'), USD(1));
    const { tx } = pay(v, agent, merchant, invoice('wrap'), (1n << 64n) - USD(1)); // spent + amount wraps to 0
    const bit = (name: string) => v.peek(tx.fhe.find((s) => s.name === name)!.result);
    expect(bit('withinTxCap')).toBe(1n);
    expect(bit('withinDailyCap')).toBe(1n); // the wrapped total looks tiny…
    expect(bit('noOverflow')).toBe(0n); // …but the wrap-around guard catches it
    expect(bit('approved')).toBe(0n);
    expect(receiptAmount(v, 2, owner)).toBe(0n);
    expect(spentOf(v, agent, owner)).toBe(USD(1));
  });
});
