// Zama Protocol (FHEVM) on a PUBLIC chain — BNB Smart Chain testnet, chain 97 — through @fhevm/sdk directly.
//
// @fhevm/hardhat-plugin-v3@0.14.1 serves development networks only (`fhevm.client is not available on
// '<network>' ... only development networks are supported yet`), so live scripts encrypt inputs and
// user-decrypt results here instead of through `fhevm.helpers`:
//   - encryption: TFHE (WASM) + a ZK proof of knowledge, checked by Zama's coprocessors via the relayer;
//   - the FHE public key and CRS are verified against `KMSGeneration`, which only exists on the canonical chain
//     of the testnet group (Sepolia): hence the read-only `keyVerification` Sepolia client;
//   - user decryption: a fresh transport key pair + an EIP-712 legacy (V1) decryption permit signed by the user,
//     KMS threshold re-encryption through the relayer, then local decryption (TKMS WASM).
// Nothing here sends a transaction or needs gas.
import { bscTestnet as fhevmBscTestnet, sepolia as fhevmSepolia } from '@fhevm/sdk/chains';
import { createFhevmClient, hasFhevmRuntimeConfig, setFhevmRuntimeConfig } from '@fhevm/sdk/viem';
import { type Address, type Hex, type PublicClient, createPublicClient, fallback, http } from 'viem';
import { sepolia as viemSepolia } from 'viem/chains';

/** Zama FHEVM host stack on BSC testnet, as compiled into the contracts by `ZamaBscConfig` (@fhevm/solidity 0.14.9). */
export const ZAMA_BSC_TESTNET = {
  chainId: 97,
  relayer: 'https://relayer.testnet.zama.org',
  acl: '0x9Adac873Ae2f737AF011f0778305Cff0B220ac36',
  fhevmExecutor: '0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08',
  inputVerifier: '0xDd378841F0125656b97818d9d371e1027Df4c424',
  kmsVerifier: '0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB',
} as const satisfies Record<string, string | number>;

// Read-only, CORS-enabled public Sepolia RPCs used only to read KMSGeneration (key/CRS digests).
// An optional SEPOLIA_RPC_URL is tried first and is never logged.
const SEPOLIA_RPCS = ['https://ethereum-sepolia-rpc.publicnode.com', 'https://sepolia.drpc.org'];

const PERMIT_START_MARGIN_SECONDS = 60;
const PERMIT_DURATION_SECONDS = 24 * 60 * 60;

export type Encrypted64 = { handle: Hex; inputProof: Hex };

export type DecryptSession = {
  readonly signerAddress: Address;
  /** The signed EIP-712 permit (public data: typed data + signature; no key material). */
  readonly permit: { readonly version: number; readonly signerAddress: string; readonly signature: string };
  /** User-decrypts a euint64 handle of `contractAddress`; the zero handle is 0 without a relayer call. */
  decryptU64(handle: Hex, contractAddress: Address): Promise<bigint>;
};

export type LiveFhevm = {
  readonly protocolVersion: string;
  /** Encrypts one euint64 input for `contractAddress`, bound to `userAddress` (the future msg.sender). */
  encryptU64(value: bigint, contractAddress: Address, userAddress: Address): Promise<Encrypted64>;
  /**
   * Opens a user-decryption session: one transport key pair + one legacy permit for `contractAddresses`,
   * signed (EIP-712, off-chain, gas-free) by `signer` — any object with a viem-style `signTypedData`.
   */
  openDecryptSession(
    signer: unknown,
    signerAddress: Address,
    contractAddresses: readonly Address[],
  ): Promise<DecryptSession>;
};

export const isZeroHandle = (handle: Hex): boolean => BigInt(handle) === 0n;

const FHE_TYPE_NAMES: Readonly<Record<number, string>> = {
  0: 'ebool',
  2: 'euint8',
  3: 'euint16',
  4: 'euint32',
  5: 'euint64',
  6: 'euint128',
  7: 'eaddress',
  8: 'euint256',
};

/** FHEVM handle layout: hash (bytes 0-20) | index (21, 0xff = computed) | chainId (22-29) | FHE type (30) | version (31). */
export function decodeHandle(handle: Hex) {
  const hex = handle.slice(2).padStart(64, '0');
  const fheType = parseInt(hex.slice(60, 62), 16);
  return {
    hash21: `0x${hex.slice(0, 42)}`,
    index: parseInt(hex.slice(42, 44), 16),
    chainId: Number(BigInt(`0x${hex.slice(44, 60)}`)),
    fheType,
    typeName: FHE_TYPE_NAMES[fheType] ?? `unknown(${String(fheType)})`,
    version: parseInt(hex.slice(62, 64), 16),
  };
}

function toBigInt(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' || typeof value === 'string') return BigInt(value);
  throw new Error(`zama-live: unexpected decrypted value ${String(value)}`);
}

/** The contracts must have been compiled against the same stack the SDK talks to. */
function assertSdkMatchesZamaBscConfig(): void {
  const sdk = fhevmBscTestnet.fhevm;
  const pairs: [string, string, string][] = [
    ['ACL', sdk.contracts.acl.address, ZAMA_BSC_TESTNET.acl],
    ['InputVerifier', sdk.contracts.inputVerifier.address, ZAMA_BSC_TESTNET.inputVerifier],
    ['KMSVerifier', sdk.contracts.kmsVerifier.address, ZAMA_BSC_TESTNET.kmsVerifier],
    ['relayer', sdk.relayerUrl, ZAMA_BSC_TESTNET.relayer],
  ];
  for (const [name, fromSdk, fromSolidity] of pairs) {
    if (fromSdk.toLowerCase() !== fromSolidity.toLowerCase()) {
      throw new Error(`zama-live: ${name} mismatch — @fhevm/sdk has ${fromSdk}, ZamaBscConfig has ${fromSolidity}`);
    }
  }
}

/** Connects @fhevm/sdk to BSC testnet through `publicClient` (must be on chain 97) and resolves its on-chain context. */
export async function createLiveFhevm(publicClient: PublicClient): Promise<LiveFhevm> {
  const chainId = await publicClient.getChainId();
  if (chainId !== ZAMA_BSC_TESTNET.chainId) {
    throw new Error(`zama-live: expected chain ${String(ZAMA_BSC_TESTNET.chainId)}, got ${String(chainId)}`);
  }
  assertSdkMatchesZamaBscConfig();
  if (!hasFhevmRuntimeConfig()) setFhevmRuntimeConfig({});

  const extraSepoliaRpc = process.env.SEPOLIA_RPC_URL;
  const sepoliaRpcs = extraSepoliaRpc ? [extraSepoliaRpc, ...SEPOLIA_RPCS] : SEPOLIA_RPCS;
  const sepoliaClient = createPublicClient({
    chain: viemSepolia,
    transport: fallback(sepoliaRpcs.map((u) => http(u))),
  });

  const client = createFhevmClient({
    publicClient,
    chain: fhevmBscTestnet,
    options: { keyVerification: { chain: fhevmSepolia, client: sepoliaClient } },
  });
  await client.ready;

  return {
    protocolVersion: `${client.protocolVersion.version} (${client.protocolVersion.comparator})`,

    async encryptU64(value, contractAddress, userAddress) {
      const res = await client.encryptValue({ value: { type: 'euint64', value }, contractAddress, userAddress });
      return { handle: res.encryptedValue as unknown as Hex, inputProof: res.inputProof as Hex };
    },

    async openDecryptSession(signer, signerAddress, contractAddresses) {
      const transportKeyPair = await client.generateTransportKeyPair();
      const permit = await client.signLegacyDecryptionPermit({
        contractAddresses,
        startTimestamp: Math.floor(Date.now() / 1000) - PERMIT_START_MARGIN_SECONDS,
        durationSeconds: PERMIT_DURATION_SECONDS,
        signerAddress,
        signer,
        transportKeyPair,
      });
      return {
        signerAddress,
        permit: { version: permit.version, signerAddress: permit.signerAddress, signature: permit.signature },
        async decryptU64(handle, contractAddress) {
          if (isZeroHandle(handle)) return 0n;
          const typed = await client.decryptValue({
            encryptedValue: handle,
            contractAddress,
            transportKeyPair,
            signedPermit: permit,
          });
          return toBigInt(typed.value);
        },
      };
    },
  };
}
