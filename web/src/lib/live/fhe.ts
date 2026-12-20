/**
 * Live FHE client for chain 97, built on @fhevm/sdk 0.14.9 (Zama's official SDK; the successor of the
 * relayer-sdk). The SDK and its WASM (TFHE for encryption, TKMS for decryption) are loaded lazily, only when a
 * Live feature is used, so the sandbox stays light.
 *
 * Encryption:  browser TFHE + ZK proof  →  relayer.testnet.zama.org /v2/input-proof  →  coprocessor-signed proof
 * Decryption:  transport key pair + EIP-712 permit signed by YOUR wallet  →  relayer /v2/user-decrypt  →
 *              13 KMS nodes (threshold 7) re-encrypt for the transport key  →  TKMS decrypts in the browser.
 * The relayer and KMS check the on-chain ACL: only a user AND contract allowed on a handle get its value.
 */
import type { Address, Hex } from 'viem';

import { bscPublicClient, sepoliaPublicClient } from './clients';
import type { LiveWalletClient } from './wallet';

type SdkViem = typeof import('@fhevm/sdk/viem');
type FhevmClient = ReturnType<SdkViem['createFhevmClient']>;
type TransportKeyPair = Awaited<ReturnType<FhevmClient['generateTransportKeyPair']>>;
type SignedPermit = Awaited<ReturnType<FhevmClient['signLegacyDecryptionPermit']>>;

export type Progress = (message: string) => void;

let clientPromise: Promise<FhevmClient> | undefined;

/** Relayer jobs are async (202 queued → poll). Fail cleanly instead of hanging if the testnet relayer stalls. */
const RELAYER_TIMEOUT_MS = 120_000;
/** `ready` touches 5 public endpoints (BSC RPC, relayer, S3 key + CRS, Sepolia RPC); never hang on one of them. */
const READY_TIMEOUT_MS = 90_000;

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

function relayerProgress(what: string, progress?: Progress) {
  return (a: { type: string; elapsed?: number }) => {
    const secs = a.elapsed !== undefined ? ` · ${(a.elapsed / 1000).toFixed(0)}s` : '';
    const label: Record<string, string> = {
      queued: 'queued at the Zama relayer',
      throttled: 'relayer busy (throttled), retrying',
      succeeded: 'done',
      timeout: 'timed out',
      failed: 'failed',
      abort: 'aborted',
    };
    progress?.(`${what}: ${label[a.type] ?? a.type}${secs}`);
  };
}

/** Creates (once) the SDK client bound to chain 97, verifying the FHE key material against Sepolia. */
export function getFhevmClient(progress?: Progress): Promise<FhevmClient> {
  clientPromise ??= (async () => {
    progress?.('Loading @fhevm/sdk (WASM, first use only)…');
    const [sdk, chains] = await Promise.all([import('@fhevm/sdk/viem'), import('@fhevm/sdk/chains')]);
    // GitHub Pages cannot send COOP/COEP headers, so SharedArrayBuffer threads are unavailable: run TFHE
    // single-threaded (inside the SDK's worker) instead of letting the SDK probe and fall back.
    if (!sdk.hasFhevmRuntimeConfig()) sdk.setFhevmRuntimeConfig({ singleThread: true });
    const client = sdk.createFhevmClient({
      publicClient: bscPublicClient,
      chain: chains.bscTestnet,
      options: { keyVerification: { chain: chains.sepolia, client: sepoliaPublicClient } },
    });
    progress?.('Resolving chain 97 FHEVM context (ACL, KMS, coprocessor signers, FHE key + CRS)…');
    await withTimeout(
      client.ready,
      READY_TIMEOUT_MS,
      'Timed out resolving the chain 97 FHEVM context (public RPC / relayer / key download). Please retry.',
    );
    return client;
  })();
  clientPromise.catch(() => {
    clientPromise = undefined; // allow a retry after a network failure
  });
  return clientPromise;
}

export interface LiveEncrypted {
  handle: Hex;
  inputProof: Hex;
  proofBytes: number;
  ms: number;
}

/** Client-side encryption of a uint64 bound to (contract, user), proven via Zama's relayer + coprocessors. */
export async function encryptU64(
  value: bigint,
  contractAddress: Address,
  userAddress: Address,
  progress?: Progress,
): Promise<LiveEncrypted> {
  const client = await getFhevmClient(progress);
  progress?.('Encrypting locally (TFHE) + ZK proof, then relayer input verification…');
  const t0 = performance.now();
  const res = await client.encryptValue({
    value: { type: 'euint64', value },
    contractAddress,
    userAddress,
    options: { timeout: RELAYER_TIMEOUT_MS, onProgress: relayerProgress('Input proof', progress) },
  });
  const ms = Math.round(performance.now() - t0);
  const handle = res.encryptedValue as unknown as Hex;
  return { handle, inputProof: res.inputProof, proofBytes: (res.inputProof.length - 2) / 2, ms };
}

/**
 * Gas-free check of the browser decryption client: loads the TKMS WASM the chain uses and generates an ephemeral
 * transport key pair — everything user decryption needs before the (ACL-gated) relayer call.
 */
export async function tkmsSelfTest(progress?: Progress) {
  const client = await getFhevmClient(progress);
  progress?.('Generating an ephemeral transport key pair (TKMS WASM)…');
  const t0 = performance.now();
  const kp = await client.generateTransportKeyPair();
  return {
    ms: Math.round(performance.now() - t0),
    tkmsVersion: kp.tkmsVersion ?? String(client.tkmsVersion),
    publicKeyBytes: (kp.publicKey.length - 2) / 2,
  };
}

interface DecryptSession {
  user: string;
  contracts: string;
  expiresAt: number;
  transportKeyPair: TransportKeyPair;
  signedPermit: SignedPermit;
}

// Kept in memory only (never persisted): the transport private key must not outlive the tab.
const sessions = new Map<string, DecryptSession>();
const PERMIT_SECONDS = 86_400;

export function hasDecryptSession(user: Address, contracts: Address[]) {
  const s = sessions.get(sessionKey(user, contracts));
  return s !== undefined && s.expiresAt > Date.now() / 1000;
}

const sessionKey = (user: Address, contracts: Address[]) =>
  `${user.toLowerCase()}|${contracts
    .map((c) => c.toLowerCase())
    .sort()
    .join(',')}`;

async function session(
  client: FhevmClient,
  wallet: LiveWalletClient,
  user: Address,
  contracts: Address[],
  progress?: Progress,
): Promise<DecryptSession> {
  const key = sessionKey(user, contracts);
  const now = Math.floor(Date.now() / 1000);
  const cached = sessions.get(key);
  if (cached && cached.expiresAt > now + 60) return cached;
  progress?.('Generating an ephemeral transport key pair (TKMS)…');
  const transportKeyPair = await client.generateTransportKeyPair();
  progress?.('Sign the EIP-712 user-decryption permit in your wallet (no gas, valid 24h)…');
  const signedPermit = await client.signLegacyDecryptionPermit({
    contractAddresses: contracts,
    startTimestamp: now - 60,
    durationSeconds: PERMIT_SECONDS,
    signerAddress: user,
    signer: wallet,
    transportKeyPair,
  });
  const s: DecryptSession = {
    user,
    contracts: key,
    expiresAt: now - 60 + PERMIT_SECONDS,
    transportKeyPair,
    signedPermit,
  };
  sessions.set(key, s);
  return s;
}

/**
 * User decryption of euint64 handles owned by one contract. Reuses one signed permit per (user, contracts)
 * for 24h. The zero handle (never initialised) is 0 without a relayer round-trip.
 */
export async function userDecryptU64(
  handles: Hex[],
  contractAddress: Address,
  permitContracts: Address[],
  wallet: LiveWalletClient,
  user: Address,
  progress?: Progress,
): Promise<bigint[]> {
  const isZero = (h: Hex) => /^0x0{64}$/.test(h);
  const pending = handles.filter((h) => !isZero(h));
  const values = new Map<string, bigint>();
  if (pending.length > 0) {
    const client = await getFhevmClient(progress);
    const s = await session(client, wallet, user, permitContracts, progress);
    progress?.('Relayer → KMS threshold re-encryption → local TKMS decryption…');
    const res = await client.decryptValues({
      encryptedValues: pending,
      contractAddress,
      transportKeyPair: s.transportKeyPair,
      signedPermit: s.signedPermit,
      options: { timeout: RELAYER_TIMEOUT_MS, onProgress: relayerProgress('User decryption', progress) },
    });
    pending.forEach((h, i) => {
      const v = res[i]?.value;
      values.set(h, typeof v === 'bigint' ? v : BigInt(String(v)));
    });
  }
  return handles.map((h) => (isZero(h) ? 0n : (values.get(h) ?? 0n)));
}
