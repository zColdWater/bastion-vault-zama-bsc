// Regenerates web/src/lib/abi.ts from the Hardhat artifacts (run from the repo root after `npm run compile`).
import { readFileSync, writeFileSync } from 'node:fs';

const sources = [
  ['bastionVaultAbi', 'artifacts/contracts/BastionVault.sol/BastionVault.json'],
  ['mockConfidentialUsdAbi', 'artifacts/contracts/mocks/MockConfidentialUSD.sol/MockConfidentialUSD.json'],
];
const lines = [
  '// Generated from Hardhat artifacts (contracts unchanged since commit 4772f20). Do not edit by hand.',
  '// Regenerate: compile with `npm run compile` at the repo root, then re-run the extraction in web/scripts.',
  '',
];
for (const [name, path] of sources) {
  const { abi } = JSON.parse(readFileSync(path, 'utf8'));
  lines.push(`export const ${name} = ${JSON.stringify(abi, null, 2)} as const;`, '');
}
writeFileSync('web/src/lib/abi.ts', lines.join('\n'));
console.log('wrote web/src/lib/abi.ts');
