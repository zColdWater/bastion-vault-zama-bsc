import { decodeEventLog, parseAbi, type Hex, type Log } from 'viem';

/**
 * Operator events emitted by FHEVMExecutor (FHEEvents.sol, @fhevm host contracts). The coprocessors evaluate
 * these symbolic operations off-chain; decoding them from a receipt reveals the real FHE computation graph of
 * a transaction — handles only, never plaintext.
 */
export const fheEventsAbi = parseAbi([
  'event FheAdd(address indexed caller, bytes32 lhs, bytes32 rhs, bytes1 scalarByte, bytes32 result)',
  'event FheSub(address indexed caller, bytes32 lhs, bytes32 rhs, bytes1 scalarByte, bytes32 result)',
  'event FheLe(address indexed caller, bytes32 lhs, bytes32 rhs, bytes1 scalarByte, bytes32 result)',
  'event FheGe(address indexed caller, bytes32 lhs, bytes32 rhs, bytes1 scalarByte, bytes32 result)',
  'event FheLt(address indexed caller, bytes32 lhs, bytes32 rhs, bytes1 scalarByte, bytes32 result)',
  'event FheGt(address indexed caller, bytes32 lhs, bytes32 rhs, bytes1 scalarByte, bytes32 result)',
  'event FheEq(address indexed caller, bytes32 lhs, bytes32 rhs, bytes1 scalarByte, bytes32 result)',
  'event FheBitAnd(address indexed caller, bytes32 lhs, bytes32 rhs, bytes1 scalarByte, bytes32 result)',
  'event FheBitOr(address indexed caller, bytes32 lhs, bytes32 rhs, bytes1 scalarByte, bytes32 result)',
  'event FheIfThenElse(address indexed caller, bytes32 control, bytes32 ifTrue, bytes32 ifFalse, bytes32 result)',
  'event TrivialEncrypt(address indexed caller, uint256 pt, uint8 toType, bytes32 result)',
  'event VerifyInput(address indexed caller, bytes32 inputHandle, address userAddress, bytes inputProof, uint8 inputType, bytes32 result)',
]);

export interface DecodedFheEvent {
  op: string;
  caller: `0x${string}`;
  inputs: Hex[];
  result: Hex;
  scalar: boolean;
}

export function decodeExecutorEvents(logs: readonly Log[], executor: string): DecodedFheEvent[] {
  const out: DecodedFheEvent[] = [];
  for (const log of logs) {
    if (log.address.toLowerCase() !== executor.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: fheEventsAbi, data: log.data, topics: log.topics });
      const a = ev.args as Record<string, unknown>;
      const caller = a.caller as `0x${string}`;
      switch (ev.eventName) {
        case 'FheIfThenElse':
          out.push({
            op: ev.eventName,
            caller,
            inputs: [a.control as Hex, a.ifTrue as Hex, a.ifFalse as Hex],
            result: a.result as Hex,
            scalar: false,
          });
          break;
        case 'TrivialEncrypt':
          out.push({ op: ev.eventName, caller, inputs: [], result: a.result as Hex, scalar: false });
          break;
        case 'VerifyInput':
          out.push({
            op: ev.eventName,
            caller,
            inputs: [a.inputHandle as Hex],
            result: a.result as Hex,
            scalar: false,
          });
          break;
        default:
          out.push({
            op: ev.eventName,
            caller,
            inputs: [a.lhs as Hex, a.rhs as Hex],
            result: a.result as Hex,
            scalar: (a.scalarByte as string) === '0x01',
          });
      }
    } catch {
      // an executor event this console does not render (e.g. admin events) — skip
    }
  }
  return out;
}

/**
 * Names the vault's and token's steps by their position in the (fixed) BastionVault.pay() code path, so the
 * live graph reads like the source. Falls back to raw operator names if the sequence differs.
 */
export function labelPaySteps(events: DecodedFheEvent[], vault: string, token: string) {
  const vaultNames: Record<string, string[]> = {
    VerifyInput: ['amount'],
    FheAdd: ['newSpent', 'spentInWindow'],
    FheLe: ['withinTxCap', 'withinDailyCap'],
    FheGe: ['noOverflow'],
    FheBitAnd: ['withinDailyCap ∧ noOverflow', 'ok'],
    FheIfThenElse: ['approved'],
    TrivialEncrypt: ['zero'],
  };
  const tokenNames: Record<string, string[]> = {
    FheLe: ['enough'],
    FheIfThenElse: ['transferred'],
    FheSub: ['newFromBalance'],
    FheAdd: ['newToBalance'],
    TrivialEncrypt: ['zero'],
  };
  const seen = new Map<string, number>();
  return events.map((e) => {
    const who =
      e.caller.toLowerCase() === vault.toLowerCase()
        ? 'vault'
        : e.caller.toLowerCase() === token.toLowerCase()
          ? 'token'
          : 'other';
    const key = `${who}:${e.op}`;
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    const table = who === 'vault' ? vaultNames : who === 'token' ? tokenNames : {};
    const name = table[e.op]?.[n] ?? e.op;
    return { ...e, contract: who as 'vault' | 'token' | 'other', name };
  });
}
