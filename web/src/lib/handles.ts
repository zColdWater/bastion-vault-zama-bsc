import type { Hex } from 'viem';

/** FHE type ids encoded in byte 30 of an FHEVM handle (matches @fhevm/sdk FheType). */
export const FHE_TYPE_NAMES: Readonly<Record<number, string>> = {
  0: 'ebool',
  2: 'euint8',
  3: 'euint16',
  4: 'euint32',
  5: 'euint64',
  6: 'euint128',
  7: 'eaddress',
  8: 'euint256',
};

export const FHE_TYPE_IDS = { ebool: 0, euint64: 5 } as const;

export interface DecodedHandle {
  handle: Hex;
  hashPrefix: Hex; // bytes 0..20
  index: number; // byte 21 — 255 = computed by an FHE op, otherwise the position inside an input proof
  computed: boolean;
  chainId: bigint; // bytes 22..29
  typeId: number; // byte 30
  typeName: string;
  version: number; // byte 31
}

export const ZERO_HANDLE: Hex = `0x${'00'.repeat(32)}`;

export function isHandle(value: string): value is Hex {
  return /^0x[0-9a-fA-F]{64}$/.test(value);
}

export const isZeroHandle = (h: string) => /^0x0{64}$/.test(h);

/**
 * Decodes the public metadata every FHEVM handle carries. A handle is a 32-byte pointer to a ciphertext
 * held by the coprocessors; it never contains the plaintext.
 */
export function decodeHandle(handle: string): DecodedHandle | undefined {
  if (!isHandle(handle) || isZeroHandle(handle)) return undefined;
  const hex = handle.slice(2).toLowerCase();
  const byteAt = (i: number) => parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const index = byteAt(21);
  const typeId = byteAt(30);
  return {
    handle: handle as Hex,
    hashPrefix: `0x${hex.slice(0, 42)}`,
    index,
    computed: index === 255,
    chainId: BigInt(`0x${hex.slice(44, 60)}`),
    typeId,
    typeName: FHE_TYPE_NAMES[typeId] ?? `unknown(${typeId})`,
    version: byteAt(31),
  };
}

/**
 * Builds a handle-shaped value for the in-browser sandbox. It follows the FHEVM layout so the decoder and
 * the ACL inspector behave exactly as on chain, but it is NOT a ciphertext: the sandbox keeps the plaintext
 * next to it in memory and every such handle is labelled "SIM" in the UI.
 */
export function buildHandle(hash32: Hex, index: number, chainId: bigint, typeId: number, version = 0): Hex {
  const prefix = hash32.slice(2, 44);
  const idx = index.toString(16).padStart(2, '0');
  const chain = chainId.toString(16).padStart(16, '0');
  const type = typeId.toString(16).padStart(2, '0');
  const ver = version.toString(16).padStart(2, '0');
  return `0x${prefix}${idx}${chain}${type}${ver}`;
}

export function describeChain(chainId: bigint): string {
  if (chainId === 97n) return 'BSC testnet (97)';
  if (chainId === 56n) return 'BSC mainnet (56)';
  if (chainId === 31337n) return 'local Hardhat (31337)';
  if (chainId === 11155111n) return 'Sepolia (11155111)';
  if (chainId === 1n) return 'Ethereum (1)';
  return `chain ${chainId.toString()}`;
}
