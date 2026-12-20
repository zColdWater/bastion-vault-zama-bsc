import { parseAbi } from 'viem';

import { ZAMA_BSC_TESTNET } from '../chain';
import { bscPublicClient } from './clients';

const viewsAbi = parseAbi([
  'function getVersion() view returns (string)',
  'function getKmsSigners() view returns (address[])',
  'function getCoprocessorSigners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
]);

export interface ContractCheck {
  key: string;
  name: string;
  address: `0x${string}`;
  role: string;
  codeBytes: number;
  version?: string;
  ok: boolean;
}

export interface StackCheck {
  block: bigint;
  checkedAt: string;
  contracts: ContractCheck[];
  kms?: { signers: number; threshold: number };
  coprocessors?: { signers: number; threshold: number };
  allOk: boolean;
}

/** Gas-free live check of the Zama host contracts on chain 97 (code present, versions, signer sets). */
export async function checkZamaStack(): Promise<StackCheck> {
  const block = await bscPublicClient.getBlockNumber();
  const contracts = await Promise.all(
    ZAMA_BSC_TESTNET.map(async (c): Promise<ContractCheck> => {
      const code = await bscPublicClient.getCode({ address: c.address, blockNumber: block });
      const codeBytes = code ? (code.length - 2) / 2 : 0;
      let version: string | undefined;
      try {
        version = await bscPublicClient.readContract({ address: c.address, abi: viewsAbi, functionName: 'getVersion' });
      } catch {
        version = undefined;
      }
      return { ...c, codeBytes, version, ok: codeBytes > 0 };
    }),
  );
  const kmsAddr = ZAMA_BSC_TESTNET.find((c) => c.key === 'kmsVerifier')!.address;
  const ivAddr = ZAMA_BSC_TESTNET.find((c) => c.key === 'inputVerifier')!.address;
  const read = async <T>(fn: () => Promise<T>) => {
    try {
      return await fn();
    } catch {
      return undefined;
    }
  };
  const [kmsSigners, kmsThreshold, copSigners, copThreshold] = await Promise.all([
    read(() => bscPublicClient.readContract({ address: kmsAddr, abi: viewsAbi, functionName: 'getKmsSigners' })),
    read(() => bscPublicClient.readContract({ address: kmsAddr, abi: viewsAbi, functionName: 'getThreshold' })),
    read(() => bscPublicClient.readContract({ address: ivAddr, abi: viewsAbi, functionName: 'getCoprocessorSigners' })),
    read(() => bscPublicClient.readContract({ address: ivAddr, abi: viewsAbi, functionName: 'getThreshold' })),
  ]);
  return {
    block,
    checkedAt: new Date().toISOString(),
    contracts,
    kms:
      kmsSigners && kmsThreshold !== undefined
        ? { signers: kmsSigners.length, threshold: Number(kmsThreshold) }
        : undefined,
    coprocessors:
      copSigners && copThreshold !== undefined
        ? { signers: copSigners.length, threshold: Number(copThreshold) }
        : undefined,
    allOk: contracts.every((c) => c.ok),
  };
}
