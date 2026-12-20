// End-to-end deployment + live demo of BastionVault.
//   Local (mock FHE):  npx hardhat run scripts/deploy-and-demo.ts
//   BSC testnet:       npx hardhat run scripts/deploy-and-demo.ts --network bscTestnet
// Writes every address, tx hash and decrypted result to deployments/<network>.json: first right after the
// contracts exist (status "contracts-deployed"), then at the end (status "complete", or "failed" + error).
// On BSC testnet (chain 97):
//   - encrypted inputs and user decryptions go through @fhevm/sdk + Zama's relayer/KMS (scripts/lib/zama-live.ts),
//     because @fhevm/hardhat-plugin-v3@0.14.1 serves development networks only;
//   - the file is mirrored to docs/deployments/bscTestnet.json, which the GitHub Pages console loads at runtime,
//     so committing and pushing it wires the live console without a rebuild;
//   - a re-run reuses the contracts recorded in deployments/bscTestnet.json when they still have code and the
//     same owner, and skips setup steps already done, so a failed later step never costs a second deployment.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { network } from 'hardhat';
import { type Address, formatEther, type Hex, keccak256, parseEther, toHex } from 'viem';

import { type DecryptSession, ZAMA_BSC_TESTNET, createLiveFhevm, isZeroHandle } from './lib/zama-live.js';

const USD = (n: number) => BigInt(Math.round(n * 1_000_000));
const fmt = (v: bigint) => (Number(v) / 1_000_000).toFixed(2);

const connection = await network.create();
const { viem, fhevm } = connection;
const publicClient = await viem.getPublicClient();
const [owner, agent, merchant] = await viem.getWalletClients();
const chainId = await publicClient.getChainId();
const live = chainId === 97;
const explorer = live ? 'https://testnet.bscscan.com' : undefined;
const outFile = `deployments/${connection.networkName}.json`;
const pagesCopy = live ? 'docs/deployments/bscTestnet.json' : undefined;

type Wallet = typeof owner;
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

// FHE inputs/outputs: the plugin's mock helpers locally; @fhevm/sdk + Zama relayer/KMS on chain 97.
const zama = live ? await createLiveFhevm(publicClient) : undefined;
if (zama) console.log(`  Zama relayer ${ZAMA_BSC_TESTNET.relayer} · FHEVM protocol ${zama.protocolVersion}`);

async function encrypt64(value: bigint, contractAddress: Address, user: Wallet) {
  if (zama) return zama.encryptU64(value, contractAddress, user.account.address);
  const e = await fhevm.helpers.encryptUint64({ value, contractAddress, userAddress: user.account.address });
  return { handle: e.externalEuint64, inputProof: e.inputProof };
}

// 1. Deploy the confidential stablecoin (ERC-7984 subset) and the vault — or reuse a previous live deployment.
type Deployment = {
  chainId?: number;
  status?: string;
  generatedAt?: string;
  contracts?: { MockConfidentialUSD?: Address; BastionVault?: Address };
  txs?: Tx[];
};
function readPreviousDeployment(): Deployment | undefined {
  if (!live || !existsSync(outFile)) return undefined;
  try {
    return JSON.parse(readFileSync(outFile, 'utf8')) as Deployment;
  } catch {
    return undefined;
  }
}
async function reusableContracts(prev: Deployment | undefined) {
  const tokenAddress = prev?.contracts?.MockConfidentialUSD;
  const vaultAddress = prev?.contracts?.BastionVault;
  if (prev?.chainId !== chainId || !tokenAddress || !vaultAddress) return undefined;
  const [tokenCode, vaultCode] = await Promise.all([
    publicClient.getCode({ address: tokenAddress }),
    publicClient.getCode({ address: vaultAddress }),
  ]);
  if (!tokenCode || tokenCode === '0x' || !vaultCode || vaultCode === '0x') return undefined;
  const existing = await viem.getContractAt('BastionVault', vaultAddress);
  const [vaultOwner, vaultToken] = await Promise.all([existing.read.owner(), existing.read.token()]);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (!same(vaultOwner, owner.account.address) || !same(vaultToken, tokenAddress)) return undefined;
  return { tokenAddress, vaultAddress };
}

const previous = readPreviousDeployment();
const reuse = await reusableContracts(previous);
let tokenAddress: Address;
let vaultAddress: Address;
if (reuse) {
  console.log(`↺ reusing contracts from ${outFile} (status ${previous?.status ?? 'unknown'})`);
  txs.push(...(previous?.txs ?? []));
  ({ tokenAddress, vaultAddress } = reuse);
} else {
  const tokenDeploy = await viem.sendDeploymentTransaction('MockConfidentialUSD', []);
  await confirm('deploy MockConfidentialUSD (cUSDm)', tokenDeploy.deploymentTransaction.hash);
  tokenAddress = tokenDeploy.contract.address;

  const vaultDeploy = await viem.sendDeploymentTransaction('BastionVault', [tokenAddress, owner.account.address]);
  await confirm('deploy BastionVault', vaultDeploy.deploymentTransaction.hash);
  vaultAddress = vaultDeploy.contract.address;
}
const token = await viem.getContractAt('MockConfidentialUSD', tokenAddress);
const vault = await viem.getContractAt('BastionVault', vaultAddress);

function save(status: 'contracts-deployed' | 'complete' | 'failed', extra: Record<string, unknown> = {}) {
  const out = {
    network: connection.networkName,
    chainId,
    status,
    generatedAt: new Date().toISOString(),
    ...(reuse && previous?.generatedAt ? { resumedFrom: previous.generatedAt } : {}),
    explorer,
    zama: live
      ? {
          relayer: ZAMA_BSC_TESTNET.relayer,
          acl: ZAMA_BSC_TESTNET.acl,
          fhevmExecutor: ZAMA_BSC_TESTNET.fhevmExecutor,
          inputVerifier: ZAMA_BSC_TESTNET.inputVerifier,
          kmsVerifier: ZAMA_BSC_TESTNET.kmsVerifier,
          protocolVersion: zama?.protocolVersion,
        }
      : 'local mock FHEVM',
    contracts: { MockConfidentialUSD: token.address, BastionVault: vault.address },
    accounts: { owner: owner.account.address, agent: agent.account.address, merchant: merchant.account.address },
    policy: { perTxCap: '5.00 (encrypted)', dailyCap: '20.00 (encrypted)' },
    ...extra,
    txs,
  };
  const json = JSON.stringify(out, null, 2) + '\n';
  for (const file of pagesCopy ? [outFile, pagesCopy] : [outFile]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, json);
  }
  console.log(`Wrote ${outFile}${pagesCopy ? ` + ${pagesCopy}` : ''} (status ${status})`);
}
save('contracts-deployed');

// User decryption: each party decrypts only what the ACL lets it see (relayer + KMS on testnet). On chain 97 a
// party signs ONE EIP-712 permit (off-chain, no gas) covering the vault and the token, reused for its reads.
const sessions = new Map<Address, Promise<DecryptSession>>();
async function decrypt64(handle: Hex, contractAddress: Address, user: Wallet): Promise<bigint> {
  if (isZeroHandle(handle)) return 0n;
  if (!zama)
    return fhevm.helpers.decryptUint64({ euint64: handle, contractAddress, userAddress: user.account.address });
  let session = sessions.get(user.account.address);
  if (!session) {
    session = zama.openDecryptSession(user, user.account.address, [vault.address, token.address]);
    sessions.set(user.account.address, session);
  }
  return (await session).decryptU64(handle, contractAddress);
}

try {
  // 2. Treasury setup: fund the vault, allowlist the merchant, give the agent an ENCRYPTED policy.
  if (!txs.some((t) => t.step.startsWith('mint '))) {
    await confirm('mint 1,000 cUSDm to vault', await token.write.mint([vault.address, USD(1_000)]));
  }
  if (!(await vault.read.isMerchant([merchant.account.address]))) {
    await confirm('allowlist merchant', await vault.write.setMerchant([merchant.account.address, true]));
  }

  const [agentActiveBefore, windowBefore, , , spentHandleBefore] = await vault.read.policyOf([agent.account.address]);
  if (agentActiveBefore) {
    console.log('↺ agent already configured (its encrypted caps and spend are kept)');
  } else {
    const perTx = await encrypt64(USD(5), vault.address, owner);
    const daily = await encrypt64(USD(20), vault.address, owner);
    await confirm(
      'configure agent (encrypted caps 5 / 20 per day)',
      await vault.write.configureAgent([
        agent.account.address,
        perTx.handle,
        perTx.inputProof,
        daily.handle,
        daily.inputProof,
      ]),
    );
  }

  // Baselines, so a resumed run checks only what THIS run adds (both are 0 on a fresh deployment).
  const spentBefore =
    agentActiveBefore && windowBefore === (await vault.read.currentWindowStart())
      ? await decrypt64(spentHandleBefore, vault.address, owner)
      : 0n;
  const merchantBalanceBefore = await decrypt64(
    await token.read.confidentialBalanceOf([merchant.account.address]),
    token.address,
    merchant,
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
  const receiptIds: bigint[] = [];
  for (const inv of invoices) {
    const e = await encrypt64(inv.amount, vault.address, agent);
    await confirm(
      `agent pays ${inv.label}`,
      await vaultAsAgent.write.pay([merchant.account.address, inv.id, e.handle, e.inputProof]),
    );
    receiptIds.push(await vault.read.receiptIdOfInvoice([inv.id]));
  }

  // 4. Each party decrypts only what the ACL lets it see.
  const [receiptId1 = 0n, receiptId2 = 0n] = receiptIds;
  const r1 = await vault.read.receiptOf([receiptId1]);
  const r2 = await vault.read.receiptOf([receiptId2]);
  const merchantSeesR1 = await decrypt64(r1.amount, vault.address, merchant);
  const merchantSeesR2 = await decrypt64(r2.amount, vault.address, merchant);
  const merchantBalance = await decrypt64(
    await token.read.confidentialBalanceOf([merchant.account.address]),
    token.address,
    merchant,
  );
  const [, , , , spentHandle] = await vault.read.policyOf([agent.account.address]);
  const ownerSeesSpent = await decrypt64(spentHandle, vault.address, owner);
  const agentSeesSpent = await decrypt64(spentHandle, vault.address, agent);

  console.log('\nDecrypted views (each by its own key):');
  console.log(
    `  merchant: receipt #${String(receiptId1)} = ${fmt(merchantSeesR1)}, receipt #${String(receiptId2)} = ${fmt(merchantSeesR2)}, balance = ${fmt(merchantBalance)}`,
  );
  console.log(`  owner:    agent spent today = ${fmt(ownerSeesSpent)}`);
  console.log(`  agent:    own spend today   = ${fmt(agentSeesSpent)} (caps stay hidden from the agent)`);

  const ok =
    merchantSeesR1 === USD(1.25) &&
    merchantSeesR2 === 0n &&
    ownerSeesSpent === spentBefore + USD(1.25) &&
    agentSeesSpent === ownerSeesSpent &&
    merchantBalance === merchantBalanceBefore + USD(1.25);
  console.log(
    ok ? '\nDEMO PASS: policy enforced under FHE, over-cap payment settled 0 without revert.' : '\nDEMO FAIL',
  );

  save('complete', {
    invoices: invoices.map((inv, i) => ({
      label: inv.label,
      invoiceId: inv.id,
      receiptId: String(receiptIds[i] ?? 0n),
    })),
    decrypted: {
      merchantReceipt1: fmt(merchantSeesR1),
      merchantReceipt2: fmt(merchantSeesR2),
      merchantBalance: fmt(merchantBalance),
      ownerViewAgentSpent: fmt(ownerSeesSpent),
      agentViewOwnSpent: fmt(agentSeesSpent),
    },
    pass: ok,
  });
  if (!ok) process.exit(1);
} catch (error) {
  save('failed', { error: (error instanceof Error ? error.message : String(error)).slice(0, 600) });
  throw error;
}
