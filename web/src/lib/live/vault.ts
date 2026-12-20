import {
  BaseError,
  ContractFunctionRevertedError,
  decodeEventLog,
  parseAbi,
  type Address,
  type Hex,
  type TransactionReceipt,
} from 'viem';

import { bastionVaultAbi, mockConfidentialUsdAbi } from '../abi';
import { ZAMA_ACL, ZAMA_EXECUTOR } from '../chain';
import { bscPublicClient } from './clients';
import { decodeExecutorEvents, labelPaySteps } from './executorEvents';
import type { LiveWalletClient } from './wallet';

const aclAbi = parseAbi(['function isAllowed(bytes32 handle, address account) view returns (bool)']);

export interface LivePolicy {
  active: boolean;
  windowStart: number;
  perTxCap: Hex;
  dailyCap: Hex;
  spentInWindow: Hex;
}

export interface LiveReceipt {
  id: number;
  agent: Address;
  merchant: Address;
  invoiceId: Hex;
  timestamp: number;
  amount: Hex;
}

export interface VaultCore {
  hasCode: boolean;
  owner: Address;
  token: Address;
  auditor: Address;
  receiptCount: number;
  currentWindowStart: number;
  block: bigint;
  blockTime: number;
}

export async function readVaultCore(vault: Address): Promise<VaultCore> {
  const block = await bscPublicClient.getBlock();
  const code = await bscPublicClient.getCode({ address: vault });
  if (!code || code === '0x') {
    throw new Error(`No contract code at ${vault} on chain 97 — wrong address or not deployed yet.`);
  }
  const read = <T>(functionName: string, args: readonly unknown[] = []) =>
    bscPublicClient.readContract({
      address: vault,
      abi: bastionVaultAbi,
      functionName: functionName as never,
      args: args as never,
    }) as Promise<T>;
  const [owner, token, auditor, receiptCount, cws] = await Promise.all([
    read<Address>('owner'),
    read<Address>('token'),
    read<Address>('auditor'),
    read<bigint>('receiptCount'),
    read<bigint>('currentWindowStart'),
  ]);
  return {
    hasCode: true,
    owner,
    token,
    auditor,
    receiptCount: Number(receiptCount),
    currentWindowStart: Number(cws),
    block: block.number,
    blockTime: Number(block.timestamp),
  };
}

export async function readPolicy(vault: Address, agent: Address): Promise<LivePolicy> {
  const [active, windowStart, perTxCap, dailyCap, spentInWindow] = await bscPublicClient.readContract({
    address: vault,
    abi: bastionVaultAbi,
    functionName: 'policyOf',
    args: [agent],
  });
  return { active, windowStart: Number(windowStart), perTxCap, dailyCap, spentInWindow };
}

export async function readIsMerchant(vault: Address, merchant: Address): Promise<boolean> {
  return bscPublicClient.readContract({
    address: vault,
    abi: bastionVaultAbi,
    functionName: 'isMerchant',
    args: [merchant],
  });
}

export async function readReceiptIdOfInvoice(vault: Address, invoiceId: Hex): Promise<number> {
  const id = await bscPublicClient.readContract({
    address: vault,
    abi: bastionVaultAbi,
    functionName: 'receiptIdOfInvoice',
    args: [invoiceId],
  });
  return Number(id);
}

export async function readReceipt(vault: Address, id: number): Promise<LiveReceipt> {
  const r = await bscPublicClient.readContract({
    address: vault,
    abi: bastionVaultAbi,
    functionName: 'receiptOf',
    args: [BigInt(id)],
  });
  return {
    id,
    agent: r.agent,
    merchant: r.merchant,
    invoiceId: r.invoiceId,
    timestamp: Number(r.timestamp),
    amount: r.amount,
  };
}

/** The latest `limit` receipts (receipts are 1-based and append-only). */
export async function readReceipts(vault: Address, count: number, limit = 40): Promise<LiveReceipt[]> {
  const ids: number[] = [];
  for (let id = count; id >= 1 && ids.length < limit; id--) ids.push(id);
  return Promise.all(ids.map((id) => readReceipt(vault, id)));
}

export async function readBalanceHandle(token: Address, account: Address): Promise<Hex> {
  return bscPublicClient.readContract({
    address: token,
    abi: mockConfidentialUsdAbi,
    functionName: 'confidentialBalanceOf',
    args: [account],
  });
}

/** Persistent ACL membership straight from Zama's ACL contract (gas-free view call). */
export async function readAclIsAllowed(handle: Hex, account: Address): Promise<boolean> {
  if (/^0x0{64}$/.test(handle)) return false;
  return bscPublicClient.readContract({
    address: ZAMA_ACL,
    abi: aclAbi,
    functionName: 'isAllowed',
    args: [handle, account],
  });
}

export interface LiveTx {
  hash: Hex;
  receipt: TransactionReceipt;
  events: string[];
  fhe: ReturnType<typeof labelPaySteps>;
  receiptId?: number;
}

/** Extracts the custom-error name (e.g. "NotOwner") from a viem revert, if there is one. */
export function revertName(e: unknown): string | undefined {
  if (e instanceof BaseError) {
    const r = e.walk((err) => err instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return r.data?.errorName ?? r.reason ?? undefined;
  }
  return undefined;
}

export type VaultWrite =
  | 'configureAgent'
  | 'revokeAgent'
  | 'setMerchant'
  | 'setAuditor'
  | 'refreshPolicyAccess'
  | 'grantReceiptAccess'
  | 'withdraw'
  | 'pay';

/**
 * Simulates first (so a policy revert surfaces with its custom-error name before any signature), then sends
 * through the user's wallet and decodes vault events + FHEVMExecutor operator events from the receipt.
 */
export async function sendVaultTx(
  wallet: LiveWalletClient,
  account: Address,
  vault: Address,
  token: Address,
  functionName: VaultWrite,
  args: readonly unknown[],
  onStatus?: (s: string) => void,
): Promise<LiveTx> {
  onStatus?.(`Simulating ${functionName} on chain 97…`);
  const { request } = await bscPublicClient.simulateContract({
    address: vault,
    abi: bastionVaultAbi,
    functionName: functionName as never,
    args: args as never,
    account,
  });
  onStatus?.('Confirm the transaction in your wallet…');
  const hash = await wallet.writeContract(request as never);
  onStatus?.(`Waiting for ${hash.slice(0, 10)}… to be mined`);
  const receipt = await bscPublicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== 'success') throw new Error(`Transaction ${hash} reverted`);
  const events: string[] = [];
  let receiptId: number | undefined;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== vault.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: bastionVaultAbi, data: log.data, topics: log.topics });
      const args2 = ev.args as unknown as Record<string, unknown>;
      events.push(
        `${ev.eventName}(${Object.entries(args2)
          .map(([k, v]) => `${k}: ${String(v)}`)
          .join(', ')})`,
      );
      if (ev.eventName === 'PaymentAttempted') receiptId = Number(args2.receiptId as bigint);
    } catch {
      // not a BastionVault event
    }
  }
  const fhe = labelPaySteps(decodeExecutorEvents(receipt.logs, ZAMA_EXECUTOR), vault, token);
  return { hash, receipt, events, fhe, receiptId };
}
