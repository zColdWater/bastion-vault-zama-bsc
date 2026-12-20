// End-to-end deployment + live demo of BastionVault.
//   Local (mock FHE):  npx hardhat run scripts/deploy-and-demo.ts
//   BSC testnet:       npx hardhat run scripts/deploy-and-demo.ts --network bscTestnet
// Writes every address, tx hash and decrypted result to deployments/<network>.json.
import { mkdirSync, writeFileSync } from 'node:fs';

import { network } from 'hardhat';
import { type Address, formatEther, type Hex, keccak256, parseEther, toHex } from 'viem';

const USD = (n: number) => BigInt(Math.round(n * 1_000_000));
const fmt = (v: bigint) => (Number(v) / 1_000_000).toFixed(2);

const connection = await network.create();
const { viem, fhevm } = connection;
const publicClient = await viem.getPublicClient();
const [owner, agent, merchant] = await viem.getWalletClients();
const chainId = await publicClient.getChainId();
const live = chainId === 97;
const explorer = live ? 'https://testnet.bscscan.com' : undefined;

type Tx = { step: string; hash: Hex; block: string; gasUsed: string; url?: string };
const txs: Tx[] = [];
async function confirm(step: string, hash: Hex) {
  const r = await publicClient.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${step} failed: ${hash}`);
  txs.push({
    step,
    hash,
    block: r.blockNumber.toString(),
    gasUsed: r.gasUsed.toString(),
    url: explorer && `${explorer}/tx/${hash}`,
  });
  console.log(`✔ ${step.padEnd(44)} ${hash}`);
  return r;
}

console.log(`Network ${connection.networkName} (chainId ${String(chainId)})`);
console.log(
  `  owner    ${owner.account.address}\n  agent    ${agent.account.address}\n  merchant ${merchant.account.address}`,
);

if (live) {
  const bal = await publicClient.getBalance({ address: owner.account.address });
  console.log(`  owner balance ${formatEther(bal)} tBNB`);
  if (bal < parseEther('0.02')) {
    console.error(
      `\nOwner needs >= 0.02 tBNB. Fund ${owner.account.address} from the BNB Chain testnet faucet and re-run.`,
    );
    process.exit(2);
  }
}

// 1. Deploy the confidential stablecoin (ERC-7984 subset) and the vault.
const tokenDeploy = await viem.sendDeploymentTransaction('MockConfidentialUSD', []);
await confirm('deploy MockConfidentialUSD (cUSDm)', tokenDeploy.deploymentTransaction.hash);
const token = tokenDeploy.contract;

const vaultDeploy = await viem.sendDeploymentTransaction('BastionVault', [token.address, owner.account.address]);
await confirm('deploy BastionVault', vaultDeploy.deploymentTransaction.hash);
const vault = vaultDeploy.contract;

// 2. Treasury setup: fund the vault, allowlist the merchant, give the agent an ENCRYPTED policy.
await confirm('mint 1,000 cUSDm to vault', await token.write.mint([vault.address, USD(1_000)]));
await confirm('allowlist merchant', await vault.write.setMerchant([merchant.account.address, true]));

const perTx = await fhevm.helpers.encryptUint64({
  value: USD(5),
  contractAddress: vault.address,
  userAddress: owner.account.address,
});
const daily = await fhevm.helpers.encryptUint64({
  value: USD(20),
  contractAddress: vault.address,
  userAddress: owner.account.address,
});
await confirm(
  'configure agent (encrypted caps 5 / 20 per day)',
  await vault.write.configureAgent([
    agent.account.address,
    perTx.externalEuint64,
    perTx.inputProof,
    daily.externalEuint64,
    daily.inputProof,
  ]),
);

if (live) {
  const agentBal = await publicClient.getBalance({ address: agent.account.address });
  if (agentBal < parseEther('0.004')) {
    await confirm(
      'send agent 0.006 tBNB for gas',
      await owner.sendTransaction({ to: agent.account.address, value: parseEther('0.006') }),
    );
  }
}

// 3. The agent pays an x402-style invoice inside its policy, then tries one above its hidden cap.
const vaultAsAgent = await viem.getContractAt('BastionVault', vault.address, { client: { wallet: agent } });
const invoices: { label: string; id: Hex; amount: bigint }[] = [
  {
    label: 'x402 GET /v1/scan (1.25 cUSDm)',
    id: keccak256(toHex(`x402:scan:${String(Date.now())}`)),
    amount: USD(1.25),
  },
  {
    label: 'x402 GET /v1/bulk (7.50 cUSDm, over cap)',
    id: keccak256(toHex(`x402:bulk:${String(Date.now())}`)),
    amount: USD(7.5),
  },
];
for (const inv of invoices) {
  const e = await fhevm.helpers.encryptUint64({
    value: inv.amount,
    contractAddress: vault.address,
    userAddress: agent.account.address,
  });
  await confirm(
    `agent pays ${inv.label}`,
    await vaultAsAgent.write.pay([merchant.account.address, inv.id, e.externalEuint64, e.inputProof]),
  );
}

// 4. Each party decrypts only what the ACL lets it see (user decryption via relayer + KMS on testnet).
const decrypt = (euint64: Hex, contractAddress: Address, userAddress: Address) =>
  BigInt(euint64) === 0n ? Promise.resolve(0n) : fhevm.helpers.decryptUint64({ euint64, contractAddress, userAddress });

const r1 = await vault.read.receiptOf([1n]);
const r2 = await vault.read.receiptOf([2n]);
const merchantSeesR1 = await decrypt(r1.amount, vault.address, merchant.account.address);
const merchantSeesR2 = await decrypt(r2.amount, vault.address, merchant.account.address);
const merchantBalance = await decrypt(
  await token.read.confidentialBalanceOf([merchant.account.address]),
  token.address,
  merchant.account.address,
);
const [, , , , spentHandle] = await vault.read.policyOf([agent.account.address]);
const ownerSeesSpent = await decrypt(spentHandle, vault.address, owner.account.address);
const agentSeesSpent = await decrypt(spentHandle, vault.address, agent.account.address);

console.log('\nDecrypted views (each by its own key):');
console.log(
  `  merchant: receipt #1 = ${fmt(merchantSeesR1)}, receipt #2 = ${fmt(merchantSeesR2)}, balance = ${fmt(merchantBalance)}`,
);
console.log(`  owner:    agent spent today = ${fmt(ownerSeesSpent)}`);
console.log(`  agent:    own spend today   = ${fmt(agentSeesSpent)} (caps stay hidden from the agent)`);

const ok =
  merchantSeesR1 === USD(1.25) &&
  merchantSeesR2 === 0n &&
  ownerSeesSpent === USD(1.25) &&
  merchantBalance === USD(1.25);
console.log(ok ? '\nDEMO PASS: policy enforced under FHE, over-cap payment settled 0 without revert.' : '\nDEMO FAIL');

const out = {
  network: connection.networkName,
  chainId,
  generatedAt: new Date().toISOString(),
  explorer,
  zama: live
    ? { relayer: 'https://relayer.testnet.zama.org', acl: '0x9Adac873Ae2f737AF011f0778305Cff0B220ac36' }
    : 'local mock FHEVM',
  contracts: { MockConfidentialUSD: token.address, BastionVault: vault.address },
  accounts: { owner: owner.account.address, agent: agent.account.address, merchant: merchant.account.address },
  policy: { perTxCap: '5.00 (encrypted)', dailyCap: '20.00 (encrypted)' },
  invoices: invoices.map((i) => ({ label: i.label, invoiceId: i.id })),
  decrypted: {
    merchantReceipt1: fmt(merchantSeesR1),
    merchantReceipt2: fmt(merchantSeesR2),
    merchantBalance: fmt(merchantBalance),
    ownerViewAgentSpent: fmt(ownerSeesSpent),
    agentViewOwnSpent: fmt(agentSeesSpent),
  },
  pass: ok,
  txs,
};
mkdirSync('deployments', { recursive: true });
writeFileSync(`deployments/${connection.networkName}.json`, JSON.stringify(out, null, 2) + '\n');
console.log(`Wrote deployments/${connection.networkName}.json`);
if (!ok) process.exit(1);
