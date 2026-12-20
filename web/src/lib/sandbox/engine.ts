/**
 * In-browser model of BastionVault.sol + MockConfidentialUSD.sol for the Interactive FHEVM Sandbox.
 *
 * It mirrors the contracts statement by statement: the same checks in the same order, the same custom
 * errors, the same FHE operation sequence (fromExternal → add/le/le/ge/and/and/select → ERC-7984 transfer
 * → add), the same ACL grants, ERC-7984 "move 0 instead of reverting" semantics and full state rollback on
 * revert. A simulated coprocessor keeps each plaintext next to its handle so the UI can show what each
 * principal could decrypt. Nothing here is real cryptography: every handle it mints is labelled SIM.
 *
 * HCU (homomorphic complexity units) are priced with the protocol-0.14 table vendored by
 * @fhevm/hardhat-plugin-v3, using the plugin's own rules (sum = global, longest dependency chain = depth).
 * engine.test.ts asserts the model reproduces the measured pay() cost: 1,407,096 HCU, depth 785,000.
 */
import { concatHex, encodePacked, keccak256, type Address, type Hex, zeroAddress, zeroHash } from 'viem';

import { buildHandle, FHE_TYPE_IDS, ZERO_HANDLE } from '../handles';

export const WINDOW = 86_400;
export const SANDBOX_CHAIN_ID = 31337n;
const MOD64 = 1n << 64n;
const BLOCK_TIME = 3;

export type FheType = 'euint64' | 'ebool';
export type ContractKey = 'vault' | 'token';
export type FheOp =
  'VerifyInput' | 'TrivialEncrypt' | 'FheAdd' | 'FheSub' | 'FheLe' | 'FheGe' | 'FheBitAnd' | 'FheIfThenElse';

/** Protocol-0.14 HCU prices (non-scalar column) for the operators these contracts use. */
export const HCU_PRICES: Readonly<Record<FheOp, Partial<Record<FheType, number>>>> = {
  VerifyInput: { euint64: 0, ebool: 0 },
  TrivialEncrypt: { euint64: 32, ebool: 32 },
  FheAdd: { euint64: 162_000 },
  FheSub: { euint64: 162_000 },
  FheLe: { euint64: 149_000 }, // comparisons are priced on the operand type
  FheGe: { euint64: 152_000 },
  FheBitAnd: { ebool: 25_000 },
  FheIfThenElse: { euint64: 55_000 },
};

export interface Ciphertext {
  handle: Hex;
  type: FheType;
  /** Plaintext held by the simulated coprocessor (ebool: 0n / 1n). Never exists on a real chain. */
  value: bigint;
  /** Persistent ACL (lower-case addresses). */
  acl: Set<string>;
  op: FheOp | 'input';
}

export interface EncryptedInput {
  handle: Hex;
  inputProof: Hex;
}

interface InputRecord {
  contract: string;
  user: string;
}

export interface PolicyState {
  active: boolean;
  windowStart: number;
  perTxCap: Hex;
  dailyCap: Hex;
  spentInWindow: Hex;
}

export interface ReceiptState {
  id: number;
  agent: Address;
  merchant: Address;
  invoiceId: Hex;
  timestamp: number;
  amount: Hex;
  txSeq: number;
}

export interface VaultState {
  now: number;
  owner: Address;
  vault: Address;
  token: Address;
  tokenOwner: Address;
  auditor: Address;
  merchants: Map<string, boolean>;
  policies: Map<string, PolicyState>;
  receipts: ReceiptState[];
  receiptIdOfInvoice: Map<string, number>;
  balances: Map<string, Hex>;
  cts: Map<string, Ciphertext>;
  inputs: Map<string, InputRecord>;
  nonce: number;
}

export interface FheStep {
  op: FheOp;
  /** Semantic name of the result, e.g. "withinTxCap". */
  name: string;
  expr: string;
  contract: ContractKey;
  inputs: Hex[];
  result: Hex;
  type: FheType;
  hcu: number;
  depth: number;
}

export interface SimTx {
  seq: number;
  /** Simulated transaction id — never a real chain hash. */
  id: Hex;
  from: Address;
  contract: ContractKey;
  fn: string;
  args: string;
  status: 'success' | 'reverted';
  error?: string;
  events: string[];
  fhe: FheStep[];
  hcu: { global: number; maxDepth: number };
  timestamp: number;
  receiptId?: number;
  settled?: Hex;
}

/** A custom-error revert, exactly as the Solidity contract would raise it. */
export class VaultRevert extends Error {
  constructor(
    readonly errorName: string,
    readonly detail = '',
  ) {
    super(detail ? `${errorName}(${detail})` : errorName);
    this.name = 'VaultRevert';
  }
}

/** User-decryption refused by the ACL (same wording the FHEVM stack uses). */
export class AclDeniedError extends Error {
  constructor(
    readonly user: string,
    readonly handle: Hex,
  ) {
    super(`User ${user} is not authorized to decrypt handle ${handle}`);
    this.name = 'AclDeniedError';
  }
}

interface Ctx {
  s: VaultState;
  sender: string;
  steps: FheStep[];
  events: string[];
  transient: Set<string>;
  depth: Map<string, number>;
}

const lc = (a: string) => a.toLowerCase();
const tkey = (h: Hex, who: string) => `${h}|${lc(who)}`;

export interface SandboxOptions {
  owner: Address;
  vault: Address;
  token: Address;
  tokenOwner?: Address;
  now?: number;
}

export interface Snapshot {
  version: number;
  state: VaultState;
  txs: readonly SimTx[];
}

export class SandboxVault {
  private state: VaultState;
  private txs: SimTx[] = [];
  private version = 0;
  private snapshot: Snapshot;
  private listeners = new Set<() => void>();

  constructor(opts: SandboxOptions) {
    if (opts.token === zeroAddress || opts.owner === zeroAddress) throw new VaultRevert('ZeroAddress');
    this.state = {
      now: opts.now ?? Math.floor(Date.now() / 1000),
      owner: opts.owner,
      vault: opts.vault,
      token: opts.token,
      tokenOwner: opts.tokenOwner ?? opts.owner,
      auditor: zeroAddress,
      merchants: new Map(),
      policies: new Map(),
      receipts: [],
      receiptIdOfInvoice: new Map(),
      balances: new Map(),
      cts: new Map(),
      inputs: new Map(),
      nonce: 0,
    };
    this.snapshot = { version: 0, state: this.state, txs: this.txs };
  }

  // ------------------------------------------------------------------------------------------------
  // React store plumbing (useSyncExternalStore)
  // ------------------------------------------------------------------------------------------------

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): Snapshot => this.snapshot;

  private publish() {
    this.version += 1;
    this.snapshot = { version: this.version, state: this.state, txs: [...this.txs] };
    for (const l of this.listeners) l();
  }

  get addresses() {
    return { owner: this.state.owner, vault: this.state.vault, token: this.state.token };
  }

  // ------------------------------------------------------------------------------------------------
  // Transactions: run on a structured clone, commit on success, discard on revert (EVM atomicity)
  // ------------------------------------------------------------------------------------------------

  private exec<T>(
    from: Address,
    contract: ContractKey,
    fn: string,
    args: string,
    body: (c: Ctx) => T,
  ): { result: T; tx: SimTx } {
    const draft = structuredClone(this.state);
    draft.now += BLOCK_TIME;
    const ctx: Ctx = { s: draft, sender: lc(from), steps: [], events: [], transient: new Set(), depth: new Map() };
    const seq = this.txs.length + 1;
    const id = keccak256(encodePacked(['string', 'uint256', 'address', 'string'], ['sim-tx', BigInt(seq), from, fn]));
    const base = { seq, id, from, contract, fn, args, timestamp: draft.now };
    try {
      const result = body(ctx);
      const tx: SimTx = {
        ...base,
        status: 'success',
        events: ctx.events,
        fhe: ctx.steps,
        hcu: summarizeHcu(ctx.steps),
      };
      this.state = draft;
      this.txs.push(tx);
      this.publish();
      return { result, tx };
    } catch (e) {
      if (e instanceof VaultRevert) {
        const tx: SimTx = {
          ...base,
          status: 'reverted',
          error: e.message,
          events: [],
          fhe: [],
          hcu: { global: 0, maxDepth: 0 },
        };
        this.txs.push(tx);
        this.publish();
      }
      throw e;
    }
  }

  // ------------------------------------------------------------------------------------------------
  // Simulated coprocessor + ACL
  // ------------------------------------------------------------------------------------------------

  private newCt(c: Ctx, type: FheType, value: bigint, op: FheOp | 'input', salt: Hex[], index = 255): Hex {
    c.s.nonce += 1;
    const hash = keccak256(
      concatHex([encodePacked(['string', 'uint256'], [op, BigInt(c.s.nonce)]), ...salt.map((h) => h)]),
    );
    const handle = buildHandle(hash, index, SANDBOX_CHAIN_ID, FHE_TYPE_IDS[type]);
    c.s.cts.set(handle, { handle, type, value, acl: new Set(), op });
    return handle;
  }

  private ct(c: Ctx, h: Hex): Ciphertext {
    const ct = c.s.cts.get(h);
    if (!ct) throw new Error(`unknown handle ${h}`);
    return ct;
  }

  private contractAddr(c: Ctx, k: ContractKey) {
    return lc(k === 'vault' ? c.s.vault : c.s.token);
  }

  private allow(c: Ctx, h: Hex, who: string) {
    this.ct(c, h).acl.add(lc(who));
  }

  private allowThis(c: Ctx, h: Hex, k: ContractKey) {
    this.allow(c, h, this.contractAddr(c, k));
  }

  private allowTransient(c: Ctx, h: Hex, who: string) {
    c.transient.add(tkey(h, who));
  }

  private isAllowedIn(c: Ctx, h: Hex, who: string) {
    return this.ct(c, h).acl.has(lc(who)) || c.transient.has(tkey(h, who));
  }

  private record(
    c: Ctx,
    k: ContractKey,
    op: FheOp,
    name: string,
    expr: string,
    inputs: Hex[],
    result: Hex,
    type: FheType,
  ) {
    const priceType: FheType = op === 'FheLe' || op === 'FheGe' ? 'euint64' : type;
    const hcu = HCU_PRICES[op][priceType] ?? 0;
    const depth = Math.max(0, ...inputs.map((h) => c.depth.get(h) ?? 0)) + hcu;
    c.depth.set(result, depth);
    c.steps.push({ op, name, expr, contract: k, inputs, result, type, hcu, depth });
    // The contract that computed a value may use it for the rest of the transaction.
    this.allowTransient(c, result, this.contractAddr(c, k));
  }

  private trivial(c: Ctx, k: ContractKey, value: bigint, name: string): Hex {
    const h = this.newCt(c, 'euint64', value, 'TrivialEncrypt', []);
    this.record(c, k, 'TrivialEncrypt', name, `FHE.asEuint64(${value.toString()})`, [], h, 'euint64');
    return h;
  }

  /** FHE library semantics: an uninitialized operand is replaced by a trivial encryption of 0. */
  private init(c: Ctx, k: ContractKey, h: Hex, name: string): Hex {
    return h === ZERO_HANDLE ? this.trivial(c, k, 0n, `${name} (uninitialized → 0)`) : h;
  }

  private add(c: Ctx, k: ContractKey, a: Hex, b: Hex, name: string, expr: string): Hex {
    a = this.init(c, k, a, 'lhs');
    b = this.init(c, k, b, 'rhs');
    const v = (this.ct(c, a).value + this.ct(c, b).value) % MOD64; // euint64 arithmetic wraps
    const h = this.newCt(c, 'euint64', v, 'FheAdd', [a, b]);
    this.record(c, k, 'FheAdd', name, expr, [a, b], h, 'euint64');
    return h;
  }

  private sub(c: Ctx, k: ContractKey, a: Hex, b: Hex, name: string, expr: string): Hex {
    a = this.init(c, k, a, 'lhs');
    b = this.init(c, k, b, 'rhs');
    const v = (((this.ct(c, a).value - this.ct(c, b).value) % MOD64) + MOD64) % MOD64;
    const h = this.newCt(c, 'euint64', v, 'FheSub', [a, b]);
    this.record(c, k, 'FheSub', name, expr, [a, b], h, 'euint64');
    return h;
  }

  private cmp(c: Ctx, k: ContractKey, op: 'FheLe' | 'FheGe', a: Hex, b: Hex, name: string, expr: string): Hex {
    a = this.init(c, k, a, 'lhs');
    b = this.init(c, k, b, 'rhs');
    const va = this.ct(c, a).value;
    const vb = this.ct(c, b).value;
    const r = op === 'FheLe' ? va <= vb : va >= vb;
    const h = this.newCt(c, 'ebool', r ? 1n : 0n, op, [a, b]);
    this.record(c, k, op, name, expr, [a, b], h, 'ebool');
    return h;
  }

  private and(c: Ctx, k: ContractKey, a: Hex, b: Hex, name: string, expr: string): Hex {
    const r = this.ct(c, a).value & this.ct(c, b).value;
    const h = this.newCt(c, 'ebool', r, 'FheBitAnd', [a, b]);
    this.record(c, k, 'FheBitAnd', name, expr, [a, b], h, 'ebool');
    return h;
  }

  private select(c: Ctx, k: ContractKey, cond: Hex, x: Hex, y: Hex, name: string, expr: string): Hex {
    const v = this.ct(c, cond).value === 1n ? this.ct(c, x).value : this.ct(c, y).value;
    const h = this.newCt(c, 'euint64', v, 'FheIfThenElse', [cond, x, y]);
    this.record(c, k, 'FheIfThenElse', name, expr, [cond, x, y], h, 'euint64');
    return h;
  }

  /** FHE.fromExternal: the input must have been encrypted for (this contract, msg.sender). */
  private fromExternal(c: Ctx, k: ContractKey, h: Hex, proof: Hex, name: string): Hex {
    const rec = c.s.inputs.get(h);
    const contract = this.contractAddr(c, k);
    if (!rec || rec.contract !== contract || rec.user !== c.sender || proof.length < 4) {
      throw new VaultRevert('InvalidInputProof', 'input not bound to this contract and sender');
    }
    this.record(c, k, 'VerifyInput', name, `FHE.fromExternal(${name}, inputProof)`, [], h, this.ct(c, h).type);
    return h;
  }

  // ------------------------------------------------------------------------------------------------
  // Client side: encrypt an input for (contract, user) — the browser-side step of the real flow
  // ------------------------------------------------------------------------------------------------

  encryptInput(value: bigint, contract: Address, user: Address): EncryptedInput {
    if (value < 0n || value >= MOD64) throw new Error('value out of euint64 range');
    const c = { s: this.state } as Ctx;
    const handle = this.newCt(c, 'euint64', value, 'input', [], 0);
    this.state.inputs.set(handle, { contract: lc(contract), user: lc(user) });
    const inputProof = encodePacked(
      ['bytes1', 'bytes32', 'address', 'address'],
      ['0x01', handle, contract, user],
    ) as Hex;
    return { handle, inputProof };
  }

  // ------------------------------------------------------------------------------------------------
  // MockConfidentialUSD
  // ------------------------------------------------------------------------------------------------

  tokenMint(from: Address, to: Address, amount: bigint) {
    return this.exec(from, 'token', 'mint', `${to}, ${amount.toString()}`, (c) => {
      if (c.sender !== lc(c.s.tokenOwner)) throw new VaultRevert('NotOwner');
      const cur = c.s.balances.get(lc(to)) ?? ZERO_HANDLE;
      const minted = this.trivial(c, 'token', amount, 'mintAmount');
      const next = this.add(c, 'token', cur, minted, 'newBalance', 'FHE.add(balance[to], FHE.asEuint64(amount))');
      c.s.balances.set(lc(to), next);
      this.allowThis(c, next, 'token');
      this.allow(c, next, to);
      c.events.push(`ConfidentialTransfer(from: 0x0, to: ${to})`);
    }).tx;
  }

  /** ERC-7984 confidentialTransfer(to, externalEuint64, proof) called directly by a holder. */
  tokenTransferExternal(from: Address, to: Address, input: EncryptedInput) {
    return this.exec(from, 'token', 'confidentialTransfer', `${to}, externalEuint64, inputProof`, (c) => {
      const amount = this.fromExternal(c, 'token', input.handle, input.inputProof, 'amount');
      return this.transfer(c, c.sender, lc(to), amount);
    });
  }

  /** ERC-7984 confidentialTransfer(to, euint64): the caller must already be allowed on the handle. */
  tokenTransferHandle(from: Address, to: Address, amount: Hex) {
    return this.exec(from, 'token', 'confidentialTransfer', `${to}, euint64`, (c) => {
      if (!c.s.cts.has(amount) || !this.isAllowedIn(c, amount, c.sender)) {
        throw new VaultRevert('UnauthorizedUseOfEncryptedAmount', `${amount}, ${from}`);
      }
      return this.transfer(c, c.sender, lc(to), amount);
    });
  }

  private transfer(c: Ctx, from: string, to: string, amount: Hex): Hex {
    const fromBal = c.s.balances.get(from) ?? ZERO_HANDLE;
    const enough = this.cmp(c, 'token', 'FheLe', amount, fromBal, 'enough', 'FHE.le(amount, balance[from])');
    const zero = this.trivial(c, 'token', 0n, 'zero');
    const transferred = this.select(c, 'token', enough, amount, zero, 'transferred', 'FHE.select(enough, amount, 0)');
    const newFrom = this.sub(c, 'token', fromBal, transferred, 'newFromBalance', 'FHE.sub(balance[from], transferred)');
    const toBal = c.s.balances.get(to) ?? ZERO_HANDLE;
    const newTo = this.add(c, 'token', toBal, transferred, 'newToBalance', 'FHE.add(balance[to], transferred)');
    c.s.balances.set(from, newFrom);
    c.s.balances.set(to, newTo);
    this.allowThis(c, newFrom, 'token');
    this.allow(c, newFrom, from);
    this.allowThis(c, newTo, 'token');
    this.allow(c, newTo, to);
    this.allowThis(c, transferred, 'token');
    this.allow(c, transferred, from);
    this.allow(c, transferred, to);
    c.events.push(`ConfidentialTransfer(from: ${from}, to: ${to})`);
    return transferred;
  }

  // ------------------------------------------------------------------------------------------------
  // BastionVault — owner configuration
  // ------------------------------------------------------------------------------------------------

  private onlyOwner(c: Ctx) {
    if (c.sender !== lc(c.s.owner)) throw new VaultRevert('NotOwner');
  }

  configureAgent(from: Address, agent: Address, perTx: EncryptedInput, daily: EncryptedInput) {
    return this.exec(from, 'vault', 'configureAgent', `${agent}, perTxCap, dailyCap`, (c) => {
      this.onlyOwner(c);
      if (agent === zeroAddress) throw new VaultRevert('ZeroAddress');
      const prev = c.s.policies.get(lc(agent));
      const p: PolicyState = prev
        ? { ...prev }
        : { active: false, windowStart: 0, perTxCap: ZERO_HANDLE, dailyCap: ZERO_HANDLE, spentInWindow: ZERO_HANDLE };
      p.perTxCap = this.fromExternal(c, 'vault', perTx.handle, perTx.inputProof, 'perTxCap');
      p.dailyCap = this.fromExternal(c, 'vault', daily.handle, daily.inputProof, 'dailyCap');
      if (!p.active) {
        p.active = true;
        p.windowStart = windowStartOf(c.s.now);
        p.spentInWindow = this.trivial(c, 'vault', 0n, 'spentInWindow');
      }
      c.s.policies.set(lc(agent), p);
      this.grantPolicyAccess(c, agent, p);
      c.events.push(`AgentConfigured(agent: ${agent})`);
    }).tx;
  }

  revokeAgent(from: Address, agent: Address) {
    return this.exec(from, 'vault', 'revokeAgent', agent, (c) => {
      this.onlyOwner(c);
      const p = c.s.policies.get(lc(agent));
      if (p) c.s.policies.set(lc(agent), { ...p, active: false });
      c.events.push(`AgentRevoked(agent: ${agent})`);
    }).tx;
  }

  setMerchant(from: Address, merchant: Address, allowed: boolean) {
    return this.exec(from, 'vault', 'setMerchant', `${merchant}, ${String(allowed)}`, (c) => {
      this.onlyOwner(c);
      if (merchant === zeroAddress) throw new VaultRevert('ZeroAddress');
      c.s.merchants.set(lc(merchant), allowed);
      c.events.push(`MerchantSet(merchant: ${merchant}, allowed: ${String(allowed)})`);
    }).tx;
  }

  setAuditor(from: Address, auditor: Address) {
    return this.exec(from, 'vault', 'setAuditor', auditor, (c) => {
      this.onlyOwner(c);
      c.s.auditor = auditor;
      c.events.push(`AuditorSet(auditor: ${auditor})`);
    }).tx;
  }

  refreshPolicyAccess(from: Address, agent: Address) {
    return this.exec(from, 'vault', 'refreshPolicyAccess', agent, (c) => {
      this.onlyOwner(c);
      const p = c.s.policies.get(lc(agent));
      if (p) this.grantPolicyAccess(c, agent, p);
    }).tx;
  }

  grantReceiptAccess(from: Address, receiptId: number) {
    return this.exec(from, 'vault', 'grantReceiptAccess', String(receiptId), (c) => {
      this.onlyOwner(c);
      const r = this.receiptIn(c.s, receiptId);
      if (c.s.auditor !== zeroAddress) this.allow(c, r.amount, c.s.auditor);
    }).tx;
  }

  withdraw(from: Address, to: Address, input: EncryptedInput) {
    return this.exec(from, 'vault', 'withdraw', `${to}, encryptedAmount`, (c) => {
      this.onlyOwner(c);
      if (to === zeroAddress) throw new VaultRevert('ZeroAddress');
      const amount = this.fromExternal(c, 'vault', input.handle, input.inputProof, 'encryptedAmount');
      this.allowTransient(c, amount, c.s.token);
      this.transfer(c, lc(c.s.vault), lc(to), amount);
      c.events.push(`Withdrawal(to: ${to})`);
    }).tx;
  }

  // ------------------------------------------------------------------------------------------------
  // BastionVault — agent payments
  // ------------------------------------------------------------------------------------------------

  pay(from: Address, merchant: Address, invoiceId: Hex, input: EncryptedInput) {
    return this.exec(from, 'vault', 'pay', `${merchant}, ${invoiceId}, encryptedAmount`, (c) => {
      const prev = c.s.policies.get(c.sender);
      if (!prev?.active) throw new VaultRevert('NotActiveAgent', from);
      if (c.s.merchants.get(lc(merchant)) !== true) throw new VaultRevert('MerchantNotAllowed', merchant);
      if (invoiceId !== zeroHash && (c.s.receiptIdOfInvoice.get(invoiceId) ?? 0) !== 0) {
        throw new VaultRevert('InvoiceAlreadyUsed', invoiceId);
      }
      const p = { ...prev };
      // _rollWindow
      const ws = windowStartOf(c.s.now);
      if (ws > p.windowStart) {
        p.windowStart = ws;
        p.spentInWindow = this.trivial(c, 'vault', 0n, 'spentInWindow (new window)');
      }
      const amount = this.fromExternal(c, 'vault', input.handle, input.inputProof, 'amount');
      // _approvedAmount
      const spent = p.spentInWindow;
      const newSpent = this.add(c, 'vault', spent, amount, 'newSpent', 'FHE.add(spent, amount)');
      const withinTxCap = this.cmp(c, 'vault', 'FheLe', amount, p.perTxCap, 'withinTxCap', 'FHE.le(amount, perTxCap)');
      const withinDailyCap = this.cmp(
        c,
        'vault',
        'FheLe',
        newSpent,
        p.dailyCap,
        'withinDailyCap',
        'FHE.le(newSpent, dailyCap)',
      );
      const noOverflow = this.cmp(c, 'vault', 'FheGe', newSpent, spent, 'noOverflow', 'FHE.ge(newSpent, spent)');
      const inner = this.and(
        c,
        'vault',
        withinDailyCap,
        noOverflow,
        'withinDailyCap ∧ noOverflow',
        'FHE.and(withinDailyCap, noOverflow)',
      );
      const ok = this.and(c, 'vault', withinTxCap, inner, 'ok', 'FHE.and(withinTxCap, …)');
      const zero = this.trivial(c, 'vault', 0n, 'zero');
      const approved = this.select(c, 'vault', ok, amount, zero, 'approved', 'FHE.select(ok, amount, 0)');
      // settlement through the ERC-7984 token (moves 0 if the vault is underfunded)
      this.allowTransient(c, approved, c.s.token);
      const settled = this.transfer(c, lc(c.s.vault), lc(merchant), approved);
      const updatedSpent = this.add(c, 'vault', spent, settled, 'spentInWindow', 'FHE.add(spent, settled)');
      p.spentInWindow = updatedSpent;
      c.s.policies.set(c.sender, p);
      this.allowPolicyHandle(c, updatedSpent, from, true);
      // _recordReceipt
      this.allowThis(c, settled, 'vault');
      this.allow(c, settled, c.s.owner);
      this.allow(c, settled, from);
      this.allow(c, settled, merchant);
      if (c.s.auditor !== zeroAddress) this.allow(c, settled, c.s.auditor);
      const id = c.s.receipts.length + 1;
      c.s.receipts.push({
        id,
        agent: from,
        merchant,
        invoiceId,
        timestamp: c.s.now,
        amount: settled,
        txSeq: this.txs.length + 1,
      });
      if (invoiceId !== zeroHash) c.s.receiptIdOfInvoice.set(invoiceId, id);
      c.events.push(
        `PaymentAttempted(receiptId: ${id}, agent: ${from}, merchant: ${merchant}, invoiceId: ${invoiceId})`,
      );
      return { id, settled };
    });
  }

  private grantPolicyAccess(c: Ctx, agent: Address, p: PolicyState) {
    this.allowPolicyHandle(c, p.perTxCap, agent, false);
    this.allowPolicyHandle(c, p.dailyCap, agent, false);
    this.allowPolicyHandle(c, p.spentInWindow, agent, true);
  }

  /** Caps are visible to owner/auditor only; spend is also visible to the agent itself. */
  private allowPolicyHandle(c: Ctx, h: Hex, agent: Address, agentMayDecrypt: boolean) {
    if (h === ZERO_HANDLE) return;
    this.allowThis(c, h, 'vault');
    this.allow(c, h, c.s.owner);
    if (agentMayDecrypt) this.allow(c, h, agent);
    if (c.s.auditor !== zeroAddress) this.allow(c, h, c.s.auditor);
  }

  private receiptIn(s: VaultState, id: number): ReceiptState {
    if (!Number.isInteger(id) || id <= 0 || id > s.receipts.length) throw new VaultRevert('UnknownReceipt', String(id));
    return s.receipts[id - 1]!;
  }

  // ------------------------------------------------------------------------------------------------
  // Views (free, no transaction)
  // ------------------------------------------------------------------------------------------------

  get now() {
    return this.state.now;
  }

  currentWindowStart() {
    return windowStartOf(this.state.now);
  }

  policyOf(agent: Address): PolicyState {
    return (
      this.state.policies.get(lc(agent)) ?? {
        active: false,
        windowStart: 0,
        perTxCap: ZERO_HANDLE,
        dailyCap: ZERO_HANDLE,
        spentInWindow: ZERO_HANDLE,
      }
    );
  }

  isMerchant(merchant: Address) {
    return this.state.merchants.get(lc(merchant)) === true;
  }

  receiptCount() {
    return this.state.receipts.length;
  }

  receiptOf(id: number): ReceiptState {
    return this.receiptIn(this.state, id);
  }

  receiptIdOfInvoice(invoiceId: Hex) {
    return this.state.receiptIdOfInvoice.get(invoiceId) ?? 0;
  }

  balanceHandleOf(account: Address): Hex {
    return this.state.balances.get(lc(account)) ?? ZERO_HANDLE;
  }

  get auditor() {
    return this.state.auditor;
  }

  /** Persistent ACL membership (what ACL.isAllowed returns on chain). */
  isAllowed(handle: Hex, account: Address) {
    return this.state.cts.get(handle)?.acl.has(lc(account)) ?? false;
  }

  ciphertext(handle: Hex): Ciphertext | undefined {
    return this.state.cts.get(handle);
  }

  /**
   * User decryption: like the KMS, require BOTH the user and the contract to be on the handle's ACL.
   * The zero handle (never initialised) decrypts to 0 without any check, as in the test helpers.
   */
  userDecrypt(handle: Hex, user: Address, contract: ContractKey = 'vault'): bigint {
    if (handle === ZERO_HANDLE) return 0n;
    const ct = this.state.cts.get(handle);
    const contractAddr = lc(contract === 'vault' ? this.state.vault : this.state.token);
    if (!ct || lc(user) === contractAddr || !ct.acl.has(lc(user)) || !ct.acl.has(contractAddr)) {
      throw new AclDeniedError(user, handle);
    }
    return ct.value;
  }

  /** Sandbox-only omniscient read for teaching views. Impossible on a real FHEVM chain. */
  peek(handle: Hex): bigint | undefined {
    if (handle === ZERO_HANDLE) return 0n;
    return this.state.cts.get(handle)?.value;
  }

  advanceTime(seconds: number) {
    this.state = { ...this.state, now: this.state.now + seconds };
    this.publish();
  }
}

export function windowStartOf(now: number) {
  return Math.floor(now / WINDOW) * WINDOW;
}

export function summarizeHcu(steps: readonly FheStep[]) {
  return {
    global: steps.reduce((n, s) => n + s.hcu, 0),
    maxDepth: steps.reduce((n, s) => Math.max(n, s.depth), 0),
  };
}
