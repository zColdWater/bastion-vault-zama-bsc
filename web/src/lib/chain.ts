import type { Address } from 'viem';

/** BNB Smart Chain testnet — the only live network this console talks to. */
export const BSC_TESTNET = {
  id: 97,
  hexId: '0x61',
  name: 'BNB Smart Chain Testnet',
  currency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
  rpcUrls: [
    'https://bsc-testnet-dataseed.bnbchain.org',
    'https://bsc-testnet-rpc.publicnode.com',
    'https://data-seed-prebsc-1-s1.bnbchain.org:8545',
  ],
  explorer: 'https://testnet.bscscan.com',
} as const;

/** Sepolia hosts KMSGeneration, which the SDK uses to verify the FHE public key + CRS for chain 97. */
export const SEPOLIA_RPC_URLS = ['https://ethereum-sepolia-rpc.publicnode.com', 'https://sepolia.drpc.org'] as const;

export interface ZamaContract {
  key: string;
  name: string;
  address: Address;
  role: string;
}

/**
 * Zama Protocol host contracts on chain 97. Addresses match `ZamaBscConfig` in @fhevm/solidity 0.14.9,
 * the `bscTestnet` definition in @fhevm/sdk 0.14.9 and docs.zama.org.
 */
export const ZAMA_BSC_TESTNET: readonly ZamaContract[] = [
  {
    key: 'acl',
    name: 'ACL',
    address: '0x9Adac873Ae2f737AF011f0778305Cff0B220ac36',
    role: 'Who may compute on / decrypt each ciphertext handle',
  },
  {
    key: 'executor',
    name: 'FHEVMExecutor',
    address: '0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08',
    role: 'Symbolic FHE ops; emits events the coprocessors evaluate',
  },
  {
    key: 'inputVerifier',
    name: 'InputVerifier',
    address: '0xDd378841F0125656b97818d9d371e1027Df4c424',
    role: 'Checks coprocessor signatures on encrypted inputs + ZK proofs',
  },
  {
    key: 'kmsVerifier',
    name: 'KMSVerifier',
    address: '0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB',
    role: 'Threshold-MPC KMS signer set for decryptions',
  },
  {
    key: 'protocolConfig',
    name: 'ProtocolConfig',
    address: '0xC320dd3d4e15D8E4c20dff42fE09Aa936A88b3ED',
    role: 'Protocol version + configuration',
  },
  {
    key: 'hcuLimit',
    name: 'HCULimit',
    address: '0x7bDfa66E82659de3e47C6bc69E97B82f7142441E',
    role: 'Per-transaction homomorphic complexity budget',
  },
] as const;

export const ZAMA_ACL = ZAMA_BSC_TESTNET[0]!.address;
export const ZAMA_EXECUTOR = ZAMA_BSC_TESTNET[1]!.address;
export const ZAMA_RELAYER_URL = 'https://relayer.testnet.zama.org';

/** Gas-free check recorded in report_track4_bigticket.md before this console existed. */
export const ZAMA_VERIFIED_AT = {
  block: 149_556_955,
  date: '2026-12-20',
  note: 'ACL, FHEVMExecutor, InputVerifier and KMSVerifier proxies had deployed code; addresses matched docs.zama.org and ZamaBscConfig.',
} as const;

/** Public testnet deployer (no key material here — the key lives git-ignored in .env.bsc-testnet). */
export const TESTNET_DEPLOYER: Address = '0x401273020066Fe75b1063715608EDF46F790735b';

export const REPO_URL = 'https://github.com/zColdWater/bastion-vault-zama-bsc';
export const PAGES_URL = 'https://zcoldwater.github.io/bastion-vault-zama-bsc/';
export const FAUCET_URL = 'https://www.bnbchain.org/en/testnet-faucet';

export const txUrl = (hash: string) => `${BSC_TESTNET.explorer}/tx/${hash}`;
export const addressUrl = (address: string) => `${BSC_TESTNET.explorer}/address/${address}`;
