/**
 * One interface, two implementations: the Owner / Agent / Merchant views are written once against `Backend`
 * and run unchanged on the in-browser sandbox or on the deployed contract on BSC testnet.
 */
import { zeroAddress, type Address, type Hex } from 'viem';

import { ACTOR_SHORT, SANDBOX_ACTORS, SANDBOX_CONTRACTS } from './actors';
import { txUrl } from './chain';
import { errorMessage } from './format';
import { encryptU64, userDecryptU64 } from './live/fhe';
import {
  readAclIsAllowed,
  readBalanceHandle,
  readIsMerchant,
  readPolicy,
  readReceiptIdOfInvoice,
  readReceipts,
  readVaultCore,
  revertName,
  sendVaultTx,
  type VaultWrite,
} from './live/vault';
import type { LiveWalletClient } from './live/wallet';
import { AclDeniedError, SandboxVault, VaultRevert, type SimTx } from './sandbox/engine';
import { recordedGas } from './trace';

export type Mode = 'sandbox' | 'live';
export type ContractKey = 'vault' | 'token';
export type Progress = (message: string) => void;

export interface PolicyView {
  active: boolean;
  windowStart: number;
  perTxCap: Hex;
  dailyCap: Hex;
  spentInWindow: Hex;
}

export interface ReceiptView {
  id: number;
  agent: Address;
  merchant: Address;
  invoiceId: Hex;
  timestamp: number;
  amount: Hex;
}

export interface FheStepView {
  op: string;
  name: string;
  expr?: string;
  contract: 'vault' | 'token' | 'other';
  inputs: Hex[];
  result: Hex;
  type?: string;
  hcu?: number;
  depth?: number;
}

export interface EncryptedInputView {
  name: string;
  handle: Hex;
  proofBytes: number;
  ms?: number;
}

export interface TxView {
  fn: string;
  from: Address;
  /** success = mined/committed · reverted = contract revert (custom error) · failed = wallet/network error */
  status: 'success' | 'reverted' | 'failed';
  /** Sandbox: simulated id. Live: the real transaction hash. Absent when nothing was sent. */
  ref?: Hex;
  url?: string;
  simulated: boolean;
  error?: string;
  events: string[];
  fhe: FheStepView[];
  hcu?: { global: number; maxDepth: number };
  gasUsed?: string;
  gasRef?: string;
  block?: number;
  timestamp: number;
  receiptId?: number;
  inputs: EncryptedInputView[];
}

export interface Principal {
  key: string;
  label: string;
  address: Address;
  kind: 'contract' | 'user';
}

export interface Backend {
  mode: Mode;
  version: number;
  vault: Address;
  token: Address;
  owner: Address;
  auditor: Address;
  now: number;
  windowStart: number;
  principals: Principal[];
  /** Default agent / merchant to show (sandbox personas, or the accounts in deployments/bscTestnet.json). */
  defaults: { agent?: Address; merchant?: Address };
  label(address: string): string | undefined;
  policyOf(agent: Address): Promise<PolicyView>;
  isMerchant(merchant: Address): Promise<boolean>;
  receipts(): Promise<ReceiptView[]>;
  receiptIdOfInvoice(invoiceId: Hex): Promise<number>;
  balanceHandle(account: Address): Promise<Hex>;
  isAllowed(handle: Hex, account: Address): Promise<boolean>;
  configureAgent(actor: Address, agent: Address, perTx: bigint, daily: bigint, p?: Progress): Promise<TxView>;
  setMerchant(actor: Address, merchant: Address, allowed: boolean, p?: Progress): Promise<TxView>;
  revokeAgent(actor: Address, agent: Address, p?: Progress): Promise<TxView>;
  setAuditor(actor: Address, auditor: Address, p?: Progress): Promise<TxView>;
  refreshPolicyAccess(actor: Address, agent: Address, p?: Progress): Promise<TxView>;
  grantReceiptAccess(actor: Address, receiptId: number, p?: Progress): Promise<TxView>;
  withdraw(actor: Address, to: Address, amount: bigint, p?: Progress): Promise<TxView>;
  pay(actor: Address, merchant: Address, invoiceId: Hex, amount: bigint, p?: Progress): Promise<TxView>;
  /** User decryption as `actor`. Rejects with an ACL error when the actor (or contract) is not allowed. */
  decrypt(actor: Address, handles: Hex[], contract: ContractKey, p?: Progress): Promise<bigint[]>;
  /** Sandbox-only omniscient read (teaching lens). Undefined in live mode. */
  peek?(handle: Hex): bigint | undefined;
  /** Sandbox-only helpers. */
  mintToVault?(amount: bigint): Promise<TxView>;
  advanceTime?(seconds: number): void;
}

export const isAclError = (e: unknown) =>
  e instanceof AclDeniedError || /not authori[sz]ed|not allowed|acl/i.test(errorMessage(e));

// ---------------------------------------------------------------------------------------------------
// Sandbox
// ---------------------------------------------------------------------------------------------------

const USD = (n: number) => BigInt(Math.round(n * 1_000_000));

export function createDemoSandbox(kind: 'demo' | 'fresh' = 'demo'): SandboxVault {
  const v = new SandboxVault({
    owner: SANDBOX_ACTORS.owner,
    vault: SANDBOX_CONTRACTS.BastionVault,
    token: SANDBOX_CONTRACTS.MockConfidentialUSD,
  });
  v.tokenMint(SANDBOX_ACTORS.owner, SANDBOX_CONTRACTS.BastionVault, USD(1_000));
  if (kind === 'demo') {
    v.setMerchant(SANDBOX_ACTORS.owner, SANDBOX_ACTORS.merchant, true);
    const enc = (x: bigint) => v.encryptInput(x, SANDBOX_CONTRACTS.BastionVault, SANDBOX_ACTORS.owner);
    v.configureAgent(SANDBOX_ACTORS.owner, SANDBOX_ACTORS.agent, enc(USD(5)), enc(USD(20)));
  }
  return v;
}

export function simTxToView(tx: SimTx, inputs: EncryptedInputView[] = []): TxView {
  return {
    fn: tx.fn,
    from: tx.from,
    status: tx.status,
    ref: tx.id,
    simulated: true,
    error: tx.error,
    events: tx.events,
    fhe: tx.fhe.map((s) => ({ ...s })),
    hcu: tx.hcu,
    gasRef: tx.status === 'success' ? recordedGas(tx.fn) : undefined,
    timestamp: tx.timestamp,
    receiptId: tx.receiptId,
    inputs,
  };
}

export function createSandboxBackend(engine: SandboxVault, version: number): Backend {
  const { owner, vault, token } = engine.addresses;
  const enc = (value: bigint, user: Address, name: string): EncryptedInputView & { proof: Hex } => {
    const e = engine.encryptInput(value, vault, user);
    return { name, handle: e.handle, proofBytes: (e.inputProof.length - 2) / 2, proof: e.inputProof };
  };
  const run = (fn: () => { tx: SimTx }, inputs: EncryptedInputView[] = []): Promise<TxView> => {
    try {
      return Promise.resolve(simTxToView(fn().tx, inputs));
    } catch (e) {
      if (e instanceof VaultRevert) {
        const last = engine.getSnapshot().txs.at(-1);
        return Promise.resolve(
          last
            ? simTxToView(last, inputs)
            : {
                fn: 'call',
                from: zeroAddress,
                status: 'reverted',
                simulated: true,
                error: e.message,
                events: [],
                fhe: [],
                timestamp: engine.now,
                inputs,
              },
        );
      }
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  };
  const principals: Principal[] = [
    { key: 'vault', label: 'Vault', address: vault, kind: 'contract' },
    { key: 'owner', label: ACTOR_SHORT.owner, address: SANDBOX_ACTORS.owner, kind: 'user' },
    { key: 'agent', label: ACTOR_SHORT.agent, address: SANDBOX_ACTORS.agent, kind: 'user' },
    { key: 'merchant', label: ACTOR_SHORT.merchant, address: SANDBOX_ACTORS.merchant, kind: 'user' },
    { key: 'auditor', label: ACTOR_SHORT.auditor, address: SANDBOX_ACTORS.auditor, kind: 'user' },
    { key: 'stranger', label: ACTOR_SHORT.stranger, address: SANDBOX_ACTORS.stranger, kind: 'user' },
  ];
  return {
    mode: 'sandbox',
    version,
    vault,
    token,
    owner,
    auditor: engine.auditor,
    now: engine.now,
    windowStart: engine.currentWindowStart(),
    principals,
    defaults: { agent: SANDBOX_ACTORS.agent, merchant: SANDBOX_ACTORS.merchant },
    label: (a) =>
      principals.find((p) => p.address.toLowerCase() === a.toLowerCase())?.label ??
      (a.toLowerCase() === token.toLowerCase() ? 'cUSDm token' : undefined),
    policyOf: (agent) => Promise.resolve(engine.policyOf(agent)),
    isMerchant: (m) => Promise.resolve(engine.isMerchant(m)),
    receipts: () => Promise.resolve([...engine.getSnapshot().state.receipts].reverse()),
    receiptIdOfInvoice: (id) => Promise.resolve(engine.receiptIdOfInvoice(id)),
    balanceHandle: (a) => Promise.resolve(engine.balanceHandleOf(a)),
    isAllowed: (h, a) => Promise.resolve(engine.isAllowed(h, a)),
    configureAgent: (actor, agent, perTx, daily) => {
      const a = enc(perTx, actor, 'perTxCap');
      const b = enc(daily, actor, 'dailyCap');
      return run(
        () => ({
          tx: engine.configureAgent(
            actor,
            agent,
            { handle: a.handle, inputProof: a.proof },
            { handle: b.handle, inputProof: b.proof },
          ),
        }),
        [a, b],
      );
    },
    setMerchant: (actor, m, allowed) => run(() => ({ tx: engine.setMerchant(actor, m, allowed) })),
    revokeAgent: (actor, agent) => run(() => ({ tx: engine.revokeAgent(actor, agent) })),
    setAuditor: (actor, a) => run(() => ({ tx: engine.setAuditor(actor, a) })),
    refreshPolicyAccess: (actor, agent) => run(() => ({ tx: engine.refreshPolicyAccess(actor, agent) })),
    grantReceiptAccess: (actor, id) => run(() => ({ tx: engine.grantReceiptAccess(actor, id) })),
    withdraw: (actor, to, amount) => {
      const a = enc(amount, actor, 'encryptedAmount');
      return run(() => ({ tx: engine.withdraw(actor, to, { handle: a.handle, inputProof: a.proof }) }), [a]);
    },
    pay: (actor, merchant, invoiceId, amount) => {
      const a = enc(amount, actor, 'amount');
      return run(() => {
        const { result, tx } = engine.pay(actor, merchant, invoiceId, { handle: a.handle, inputProof: a.proof });
        return { tx: { ...tx, receiptId: result.id } };
      }, [a]);
    },
    decrypt: (actor, handles, contract) => {
      try {
        return Promise.resolve(handles.map((h) => engine.userDecrypt(h, actor, contract)));
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
    },
    peek: (h) => engine.peek(h),
    mintToVault: (amount) => run(() => ({ tx: engine.tokenMint(SANDBOX_ACTORS.owner, vault, amount) })),
    advanceTime: (s) => engine.advanceTime(s),
  };
}

// ---------------------------------------------------------------------------------------------------
// Live (BSC testnet, chain 97)
// ---------------------------------------------------------------------------------------------------

export interface LiveContext {
  version: number;
  vault: Address;
  token: Address;
  owner: Address;
  auditor: Address;
  now: number;
  windowStart: number;
  account?: Address;
  wallet?: LiveWalletClient;
  chainOk: boolean;
  knownAccounts: { owner?: Address; agent?: Address; merchant?: Address };
  record: (tx: TxView) => void;
}

export function createLiveBackend(ctx: LiveContext): Backend {
  const { vault, token } = ctx;
  const need = (actor: Address): LiveWalletClient => {
    if (!ctx.wallet || !ctx.account) throw new Error('Connect a wallet (MetaMask, Rabby, OKX…) first.');
    if (!ctx.chainOk) throw new Error('Switch your wallet to BNB Smart Chain Testnet (chain 97).');
    if (actor.toLowerCase() !== ctx.account.toLowerCase())
      throw new Error('Live actions are sent from your connected wallet.');
    return ctx.wallet;
  };

  async function send(
    actor: Address,
    fn: VaultWrite,
    args: readonly unknown[],
    inputs: EncryptedInputView[],
    p?: Progress,
  ): Promise<TxView> {
    const base = { fn, from: actor, simulated: false, timestamp: Math.floor(Date.now() / 1000), inputs };
    try {
      const wallet = need(actor);
      const tx = await sendVaultTx(wallet, actor, vault, token, fn, args, p);
      const view: TxView = {
        ...base,
        status: 'success',
        ref: tx.hash,
        url: txUrl(tx.hash),
        events: tx.events,
        fhe: tx.fhe.map((e) => ({ op: e.op, name: e.name, contract: e.contract, inputs: e.inputs, result: e.result })),
        gasUsed: tx.receipt.gasUsed.toString(),
        block: Number(tx.receipt.blockNumber),
        receiptId: tx.receiptId,
      };
      ctx.record(view);
      return view;
    } catch (e) {
      const name = revertName(e);
      const view: TxView = {
        ...base,
        status: name ? 'reverted' : 'failed',
        error: name ? `${name} (eth_call simulation — nothing was sent)` : errorMessage(e),
        events: [],
        fhe: [],
      };
      ctx.record(view);
      return view;
    }
  }

  async function encrypt(value: bigint, actor: Address, name: string, p?: Progress) {
    need(actor);
    p?.(`Encrypting ${name}…`);
    const e = await encryptU64(value, vault, actor, p);
    return { view: { name, handle: e.handle, proofBytes: e.proofBytes, ms: e.ms }, e };
  }

  const principals: Principal[] = [{ key: 'vault', label: 'Vault', address: vault, kind: 'contract' }];
  const addP = (key: string, label: string, address?: Address) => {
    if (address && !principals.some((x) => x.address.toLowerCase() === address.toLowerCase())) {
      principals.push({ key, label, address, kind: 'user' });
    }
  };
  addP('owner', 'Owner', ctx.owner);
  addP('agent', 'Agent', ctx.knownAccounts.agent);
  addP('merchant', 'Merchant', ctx.knownAccounts.merchant);
  if (ctx.auditor !== zeroAddress) addP('auditor', 'Auditor', ctx.auditor);
  addP('you', 'You', ctx.account);

  return {
    mode: 'live',
    version: ctx.version,
    vault,
    token,
    owner: ctx.owner,
    auditor: ctx.auditor,
    now: ctx.now,
    windowStart: ctx.windowStart,
    principals,
    defaults: { agent: ctx.knownAccounts.agent, merchant: ctx.knownAccounts.merchant },
    label: (a) => {
      const l = a.toLowerCase();
      if (l === token.toLowerCase()) return 'cUSDm token';
      const p = principals.filter((x) => x.address.toLowerCase() === l).map((x) => x.label);
      return p.length ? p.join(' / ') : undefined;
    },
    policyOf: (agent) => readPolicy(vault, agent),
    isMerchant: (m) => readIsMerchant(vault, m),
    receipts: async () => readReceipts(vault, (await readVaultCore(vault)).receiptCount),
    receiptIdOfInvoice: (id) => readReceiptIdOfInvoice(vault, id),
    balanceHandle: (a) => readBalanceHandle(token, a),
    isAllowed: (h, a) => readAclIsAllowed(h, a),
    configureAgent: async (actor, agent, perTx, daily, p) => {
      try {
        const a = await encrypt(perTx, actor, 'perTxCap', p);
        const b = await encrypt(daily, actor, 'dailyCap', p);
        return send(
          actor,
          'configureAgent',
          [agent, a.e.handle, a.e.inputProof, b.e.handle, b.e.inputProof],
          [a.view, b.view],
          p,
        );
      } catch (e) {
        return failed('configureAgent', actor, e);
      }
    },
    setMerchant: (actor, m, allowed, p) => send(actor, 'setMerchant', [m, allowed], [], p),
    revokeAgent: (actor, agent, p) => send(actor, 'revokeAgent', [agent], [], p),
    setAuditor: (actor, a, p) => send(actor, 'setAuditor', [a], [], p),
    refreshPolicyAccess: (actor, agent, p) => send(actor, 'refreshPolicyAccess', [agent], [], p),
    grantReceiptAccess: (actor, id, p) => send(actor, 'grantReceiptAccess', [BigInt(id)], [], p),
    withdraw: async (actor, to, amount, p) => {
      try {
        const a = await encrypt(amount, actor, 'encryptedAmount', p);
        return send(actor, 'withdraw', [to, a.e.handle, a.e.inputProof], [a.view], p);
      } catch (e) {
        return failed('withdraw', actor, e);
      }
    },
    pay: async (actor, merchant, invoiceId, amount, p) => {
      try {
        const a = await encrypt(amount, actor, 'amount', p);
        return send(actor, 'pay', [merchant, invoiceId, a.e.handle, a.e.inputProof], [a.view], p);
      } catch (e) {
        return failed('pay', actor, e);
      }
    },
    decrypt: async (actor, handles, contract, p) => {
      const wallet = need(actor);
      return userDecryptU64(handles, contract === 'vault' ? vault : token, [vault, token], wallet, actor, p);
    },
  };

  function failed(fn: string, actor: Address, e: unknown): TxView {
    const view: TxView = {
      fn,
      from: actor,
      status: 'failed',
      simulated: false,
      error: errorMessage(e),
      events: [],
      fhe: [],
      timestamp: Math.floor(Date.now() / 1000),
      inputs: [],
    };
    ctx.record(view);
    return view;
  }
}
