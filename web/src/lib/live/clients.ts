import { createPublicClient, fallback, http } from 'viem';
import { bscTestnet, sepolia } from 'viem/chains';

import { BSC_TESTNET, SEPOLIA_RPC_URLS } from '../chain';

/** Read-only client for chain 97 (public RPCs, CORS-enabled). Works without any wallet. */
export const bscPublicClient = createPublicClient({
  chain: bscTestnet,
  transport: fallback(
    BSC_TESTNET.rpcUrls.map((url) => http(url, { timeout: 15_000, retryCount: 1 })),
    { rank: false },
  ),
});

/** Sepolia client used only by the SDK to verify the FHE public key + CRS against KMSGeneration. */
export const sepoliaPublicClient = createPublicClient({
  chain: sepolia,
  transport: fallback(SEPOLIA_RPC_URLS.map((url) => http(url, { timeout: 20_000, retryCount: 1 }))),
});
