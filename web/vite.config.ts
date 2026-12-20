import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const ROOT_DEPLOYMENT = here('../deployments/bscTestnet.json');

const PLACEHOLDER = {
  network: 'bscTestnet',
  chainId: 97,
  status: 'pending-faucet',
  contracts: null,
  note:
    'Placeholder. `npm run deploy:bsc-testnet` (repo root) overwrites this file with the deployed addresses; ' +
    'commit + push it and the console switches to BSC Testnet Live mode without a rebuild.',
};

/**
 * Always ships ./deployments/bscTestnet.json (the real one from the repo root when it exists, otherwise a
 * placeholder) plus .nojekyll, so the static site never 404s and auto-wires after a deploy + push.
 */
function deploymentsPlugin(): Plugin {
  const source = () =>
    existsSync(ROOT_DEPLOYMENT) ? readFileSync(ROOT_DEPLOYMENT, 'utf8') : `${JSON.stringify(PLACEHOLDER, null, 2)}\n`;
  return {
    name: 'bastion-deployments',
    configureServer(server) {
      server.middlewares.use('/deployments/bscTestnet.json', (_req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end(source());
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'deployments/bscTestnet.json', source: source() });
      this.emitFile({ type: 'asset', fileName: '.nojekyll', source: '' });
    },
  };
}

/**
 * BSC testnet runs FHEVM protocol 0.14, for which @fhevm/sdk loads TFHE 1.6.2 and TKMS 0.14.3. The SDK's loaders
 * also reference WASM builds for older protocol versions; replace those with a module that fails loudly, instead of
 * shipping ~3 MB of WASM this console can never use.
 */
const UNUSED_ZAMA_WASM = /[\\/]wasm[\\/](tfhe[\\/]v1\.5\.3|tkms[\\/]v0\.13\.(?:10|20-0))[\\/]/;
function dropUnusedZamaWasm(): Plugin {
  const PREFIX = '\0unused-zama-wasm:';
  return {
    name: 'bastion-drop-unused-zama-wasm',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer?.includes('@fhevm') || !source.startsWith('./v')) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      return resolved && UNUSED_ZAMA_WASM.test(resolved.id) ? `${PREFIX}${resolved.id}` : null;
    },
    load(id) {
      if (!id.startsWith(PREFIX)) return null;
      const which = UNUSED_ZAMA_WASM.exec(id)?.[1] ?? 'unknown build';
      const msg = `Zama WASM ${which} is not bundled: BSC testnet (protocol 0.14) uses TFHE 1.6.2 + TKMS 0.14.3`;
      return `throw new Error(${JSON.stringify(msg)});`;
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [dropUnusedZamaWasm(), react(), deploymentsPlugin()],
  build: {
    outDir: '../docs',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    // The Zama SDK ships TFHE / TKMS WASM as lazily-loaded chunks (only fetched in Live mode).
    chunkSizeWarningLimit: 6000,
  },
  optimizeDeps: { exclude: ['@fhevm/sdk'] },
  server: { fs: { allow: ['..'] } },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
