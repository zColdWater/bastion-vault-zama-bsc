// Records a REAL end-to-end run of BastionVault on the local Hardhat FHEVM mock (cleartext coprocessor, chain 31337)
// for the web console's sandbox / evidence views: tx hashes, gas, HCU, encrypted-input and result handles, reverted
// guards (simulated, so they have no tx hash), and an ACL matrix established by actual user-decryption attempts
// (an ACL denial => false). Plaintexts are read from the mock's cleartext DB (test tooling, no ACL check) so that
// even values no user may decrypt — the vault's own balance — are shown truthfully.
//   npm run trace:export   ->  web/src/data/local-e2e-trace.json
// Local only: it refuses any chain but 31337, so its hashes can never be mistaken for BSC testnet ones.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { config, network } from 'hardhat';
import {
  type Abi,
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  type Hex,
  type Log,
  getAddress,
  keccak256,
  parseEventLogs,
  toHex,
} from 'viem';

const OUT = 'web/src/data/local-e2e-trace.json';
const USD = (n: number) => BigInt(Math.round(n * 1_000_000));
const usd = (v: bigint) => (Number(v) / 1_000_000).toFixed(2);
const ACL_DENIED = /not authorized to decrypt/;

const connection = await network.create();
const { viem, fhevm } = connection;
const publicClient = await viem.getPublicClient();
const [owner, agent, merchant, merchant2, auditor, stranger] = await viem.getWalletClients();
const chainId = await publicClient.getChainId();
if (chainId !== 31337) {
  console.error(`trace:export records the LOCAL mock FHEVM only (chain 31337), not chain ${String(chainId)}.`);
  process.exit(1);
}

type Wallet = typeof owner;
type Role = 'owner' | 'agent' | 'merchant' | 'merchant2' | 'auditor' | 'stranger';
const wallets: Record<Role, Wallet> = { owner, agent, merchant, merchant2, auditor, stranger };
type AclRole = 'owner' | 'agent' | 'merchant' | 'auditor' | 'stranger';
const ACL_ROLES: AclRole[] = ['owner', 'agent', 'merchant', 'auditor', 'stranger'];

type EncryptedInput = { name: string; plaintext: string; handle: Hex; inputProofBytes: number };
type Step = {
  id: string;
  label: string;
  from: Role;
  call: string;
  status: 'success' | 'reverted';
  txHash?: Hex;
  block?: number;
  gasUsed?: string;
  revert?: string;
  hcu?: { global: number; maxDepth: number };
  encryptedInputs?: EncryptedInput[];
  resultHandles?: { name: string; handle: Hex }[];
  events?: string[];
  outcome?: string;
  invoice?: { label: string; invoiceId: Hex };
};
type StepInput = Pick<Step, 'id' | 'label' | 'from' | 'call' | 'encryptedInputs' | 'invoice'>;
const steps: Step[] = [];

const pkgVersion = (name: string) =>
  (JSON.parse(readFileSync(`node_modules/${name}/package.json`, 'utf8')) as { version: string }).version;

// ---------------------------------------------------------------------------------------------------------------
// Recording helpers
// ---------------------------------------------------------------------------------------------------------------

const names = new Map<string, string>(
  Object.entries(wallets).map(([role, w]) => [w.account.address.toLowerCase(), role] as [string, string]),
);
const display = (value: unknown): string => {
  if (typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value)) return names.get(value.toLowerCase()) ?? value;
  return typeof value === 'bigint' ? value.toString() : String(value);
};

let eventAbi: Abi = [];
function describeEvents(logs: Log[]): string[] {
  return parseEventLogs({ abi: eventAbi, logs }).map((event) => {
    const args = Object.entries((event as { args?: Record<string, unknown> }).args ?? {})
      .map(([key, value]) => `${key}=${display(value)}`)
      .join(', ');
    return `${event.eventName}(${args})`;
  });
}

async function sent(input: StepInput, hash: Hex, options: { hcu?: boolean; outcome?: string } = {}) {
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${input.id} failed: ${hash}`);
  const step: Step = {
    ...input,
    status: 'success',
    txHash: hash,
    block: Number(receipt.blockNumber),
    gasUsed: receipt.gasUsed.toString(),
  };
  if (options.hcu) {
    const info = await fhevm.computeTransactionHCU(hash);
    step.hcu = { global: info.globalHCU, maxDepth: info.maxHCUDepth };
  }
  const events = describeEvents(receipt.logs);
  if (events.length > 0) step.events = events;
  if (options.outcome) step.outcome = options.outcome;
  steps.push(step);
  const hcu = step.hcu ? ` · HCU ${String(step.hcu.global)} (depth ${String(step.hcu.maxDepth)})` : '';
  console.log(`✔ ${input.id.padEnd(22)} gas ${receipt.gasUsed.toString().padStart(8)}${hcu}`);
  return step;
}

function revertName(error: unknown): string | undefined {
  if (error instanceof BaseError) {
    const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError && reverted.data?.errorName) return reverted.data.errorName;
  }
  const text = error instanceof Error ? error.message : String(error);
  return /\b(InvoiceAlreadyUsed|MerchantNotAllowed|NotActiveAgent|NotOwner|ZeroAddress|UnknownReceipt)\b/.exec(
    text,
  )?.[1];
}

/** A guarded call that must revert: simulated with eth_call, so it is recorded WITHOUT a tx hash. */
async function reverts(input: StepInput, expected: string, simulate: () => Promise<unknown>, outcome: string) {
  let name: string | undefined;
  try {
    await simulate();
  } catch (error) {
    name = revertName(error);
    if (name !== expected) throw error;
  }
  if (name === undefined) throw new Error(`${input.id}: expected a ${expected} revert, but the call succeeded`);
  steps.push({ ...input, status: 'reverted', revert: name, outcome });
  console.log(`✘ ${input.id.padEnd(22)} reverted ${name} (simulated with eth_call, no tx)`);
}

async function encrypt(name: string, value: bigint, contractAddress: Address, user: Wallet) {
  const e = await fhevm.helpers.encryptUint64({ value, contractAddress, userAddress: user.account.address });
  const record: EncryptedInput = {
    name,
    plaintext: value.toString(),
    handle: e.externalEuint64,
    inputProofBytes: (e.inputProof.length - 2) / 2,
  };
  return { handle: e.externalEuint64, inputProof: e.inputProof, record };
}

const decrypt = (handle: Hex, contractAddress: Address, user: Wallet) =>
  BigInt(handle) === 0n
    ? Promise.resolve(0n)
    : fhevm.helpers.decryptUint64({ euint64: handle, contractAddress, userAddress: user.account.address });

async function canDecrypt(handle: Hex, contractAddress: Address, user: Wallet): Promise<boolean> {
  if (BigInt(handle) === 0n) return false;
  try {
    await fhevm.helpers.decryptUint64({ euint64: handle, contractAddress, userAddress: user.account.address });
    return true;
  } catch (error) {
    if (ACL_DENIED.test(error instanceof Error ? error.message : String(error))) return false;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Scenario
// ---------------------------------------------------------------------------------------------------------------

const tokenDeploy = await viem.sendDeploymentTransaction('MockConfidentialUSD', []);
await sent(
  {
    id: 'deploy-token',
    label: 'Deploy MockConfidentialUSD (cUSDm, 6 decimals)',
    from: 'owner',
    call: 'new MockConfidentialUSD()',
  },
  tokenDeploy.deploymentTransaction.hash,
);
const token = await viem.getContractAt('MockConfidentialUSD', tokenDeploy.contract.address);

const vaultDeploy = await viem.sendDeploymentTransaction('BastionVault', [token.address, owner.account.address]);
await sent(
  { id: 'deploy-vault', label: 'Deploy BastionVault', from: 'owner', call: 'new BastionVault(token, owner)' },
  vaultDeploy.deploymentTransaction.hash,
);
const vault = await viem.getContractAt('BastionVault', vaultDeploy.contract.address);
const vaultAsAgent = await viem.getContractAt('BastionVault', vault.address, { client: { wallet: agent } });
eventAbi = [...vault.abi, ...token.abi] as Abi;
names.set(vault.address.toLowerCase(), 'vault');
names.set(token.address.toLowerCase(), 'token');

const mint = await sent(
  {
    id: 'mint',
    label: 'Mint 1,000 cUSDm to the vault',
    from: 'owner',
    call: `mint(vault, ${USD(1_000).toString()})`,
  },
  await token.write.mint([vault.address, USD(1_000)]),
  { hcu: true },
);
mint.resultHandles = [
  { name: 'token.balanceOf(vault)', handle: await token.read.confidentialBalanceOf([vault.address]) },
];

await sent(
  { id: 'allowlist-merchant', label: 'Allowlist the merchant', from: 'owner', call: 'setMerchant(merchant, true)' },
  await vault.write.setMerchant([merchant.account.address, true]),
);

const perTx = await encrypt('perTxCap', USD(5), vault.address, owner);
const daily = await encrypt('dailyCap', USD(20), vault.address, owner);
const configure = await sent(
  {
    id: 'configure-agent',
    label: 'Configure the agent with encrypted caps 5.00 per payment / 20.00 per 24h',
    from: 'owner',
    call: 'configureAgent(agent, enc(perTxCap), proof, enc(dailyCap), proof)',
    encryptedInputs: [perTx.record, daily.record],
  },
  await vault.write.configureAgent([
    agent.account.address,
    perTx.handle,
    perTx.inputProof,
    daily.handle,
    daily.inputProof,
  ]),
  { hcu: true, outcome: 'Policy stored as euint64 handles; caps readable by the owner only, spend also by the agent' },
);
{
  const [, , perTxCap, dailyCap, spent] = await vault.read.policyOf([agent.account.address]);
  configure.resultHandles = [
    { name: 'policy.perTxCap', handle: perTxCap },
    { name: 'policy.dailyCap', handle: dailyCap },
    { name: 'policy.spentInWindow', handle: spent },
  ];
}

const payments = [
  { id: 'pay-1', invoice: 'x402:GET /v1/scan#1', amount: USD(1.25), note: 'within both caps' },
  { id: 'pay-2', invoice: 'x402:GET /v1/bulk#2', amount: USD(7.5), note: 'over the hidden 5.00 per-payment cap' },
  { id: 'pay-3', invoice: 'x402:GET /v1/scan#3', amount: USD(5), note: 'exactly the per-payment cap' },
];
for (const p of payments) {
  const invoiceId = keccak256(toHex(p.invoice));
  const amount = await encrypt('amount', p.amount, vault.address, agent);
  const step = await sent(
    {
      id: p.id,
      label: `Agent pays ${usd(p.amount)} cUSDm for ${p.invoice} (${p.note})`,
      from: 'agent',
      call: 'pay(merchant, invoiceId, enc(amount), proof)',
      encryptedInputs: [amount.record],
      invoice: { label: p.invoice, invoiceId },
    },
    await vaultAsAgent.write.pay([merchant.account.address, invoiceId, amount.handle, amount.inputProof]),
    { hcu: true },
  );
  const receiptId = await vault.read.receiptIdOfInvoice([invoiceId]);
  const receipt = await vault.read.receiptOf([receiptId]);
  const [, , , , spent] = await vault.read.policyOf([agent.account.address]);
  const settled = await fhevm.cleartextDb.readUint64({ euint64: receipt.amount });
  step.resultHandles = [
    { name: `receipt#${receiptId.toString()}.amount`, handle: receipt.amount },
    { name: 'policy.spentInWindow', handle: spent },
    { name: 'token.balanceOf(merchant)', handle: await token.read.confidentialBalanceOf([merchant.account.address]) },
  ];
  step.outcome =
    settled === 0n
      ? `Settled an encrypted 0 (${p.note}); the tx still succeeded, so observers cannot tell. Receipt #${receiptId.toString()}`
      : `Settled ${usd(settled)} cUSDm (${p.note}). Receipt #${receiptId.toString()}`;
}

// Public guards revert BEFORE any FHE work, on plaintext facts only (agent status, allowlist, invoice reuse).
{
  const replay = await encrypt('amount', USD(1.25), vault.address, agent);
  const invoiceId = keccak256(toHex('x402:GET /v1/scan#1'));
  await reverts(
    {
      id: 'replay-invoice-1',
      label: 'Replay invoice x402:GET /v1/scan#1',
      from: 'agent',
      call: 'pay(merchant, invoiceId#1, enc(1.25), proof)',
      invoice: { label: 'x402:GET /v1/scan#1', invoiceId },
    },
    'InvoiceAlreadyUsed',
    () =>
      vault.simulate.pay([merchant.account.address, invoiceId, replay.handle, replay.inputProof], {
        account: agent.account.address,
      }),
    'Non-zero invoice ids are single-use (replay protection)',
  );
}
{
  const other = await encrypt('amount', USD(1), vault.address, agent);
  const invoiceId = keccak256(toHex('x402:GET /v1/scan#4'));
  await reverts(
    {
      id: 'pay-merchant2',
      label: 'Pay a merchant that is not allowlisted',
      from: 'agent',
      call: 'pay(merchant2, invoiceId, enc(1.00), proof)',
      invoice: { label: 'x402:GET /v1/scan#4', invoiceId },
    },
    'MerchantNotAllowed',
    () =>
      vault.simulate.pay([merchant2.account.address, invoiceId, other.handle, other.inputProof], {
        account: agent.account.address,
      }),
    'Only allowlisted payees can be paid',
  );
}
{
  const theirs = await encrypt('amount', USD(1), vault.address, stranger);
  const invoiceId = keccak256(toHex('x402:GET /v1/scan#5'));
  await reverts(
    {
      id: 'stranger-pays',
      label: 'An address without a policy tries to pay',
      from: 'stranger',
      call: 'pay(merchant, invoiceId, enc(1.00), proof)',
      invoice: { label: 'x402:GET /v1/scan#5', invoiceId },
    },
    'NotActiveAgent',
    () =>
      vault.simulate.pay([merchant.account.address, invoiceId, theirs.handle, theirs.inputProof], {
        account: stranger.account.address,
      }),
    'Only configured, active agents can pay',
  );
}

// Selective disclosure: an auditor gets past receipts and the current policy handles.
await sent(
  { id: 'set-auditor', label: 'Set the selective-disclosure auditor', from: 'owner', call: 'setAuditor(auditor)' },
  await vault.write.setAuditor([auditor.account.address]),
);
for (const id of [1n, 2n, 3n]) {
  await sent(
    {
      id: `grant-receipt-${id.toString()}`,
      label: `Grant the auditor receipt #${id.toString()}`,
      from: 'owner',
      call: `grantReceiptAccess(${id.toString()})`,
    },
    await vault.write.grantReceiptAccess([id]),
  );
}
await sent(
  {
    id: 'refresh-policy-access',
    label: "Grant the auditor the agent's current policy handles",
    from: 'owner',
    call: 'refreshPolicyAccess(agent)',
  },
  await vault.write.refreshPolicyAccess([agent.account.address]),
);

// ---------------------------------------------------------------------------------------------------------------
// Final ACL matrix (ground truth: real user-decryption attempts) and per-party views
// ---------------------------------------------------------------------------------------------------------------

const [, , perTxCapHandle, dailyCapHandle, spentHandle] = await vault.read.policyOf([agent.account.address]);
const receiptHandles = await Promise.all([1n, 2n, 3n].map(async (id) => (await vault.read.receiptOf([id])).amount));
const tracked: { label: string; handle: Hex; contract: Address }[] = [
  { label: 'policy.perTxCap', handle: perTxCapHandle, contract: vault.address },
  { label: 'policy.dailyCap', handle: dailyCapHandle, contract: vault.address },
  { label: 'policy.spentInWindow', handle: spentHandle, contract: vault.address },
  ...receiptHandles.map((handle, i) => ({ label: `receipt#${String(i + 1)}.amount`, handle, contract: vault.address })),
  {
    label: 'token.balanceOf(merchant)',
    handle: await token.read.confidentialBalanceOf([merchant.account.address]),
    contract: token.address,
  },
  {
    label: 'token.balanceOf(vault)',
    handle: await token.read.confidentialBalanceOf([vault.address]),
    contract: token.address,
  },
];

const handles: { label: string; handle: Hex; type: 'euint64'; plaintext: string; acl: Record<AclRole, boolean> }[] = [];
for (const t of tracked) {
  const acl = {} as Record<AclRole, boolean>;
  for (const role of ACL_ROLES) acl[role] = await canDecrypt(t.handle, t.contract, wallets[role]);
  const plaintext = await fhevm.cleartextDb.readUint64({ euint64: t.handle });
  handles.push({ label: t.label, handle: t.handle, type: 'euint64', plaintext: plaintext.toString(), acl });
}

const [r1, r2, r3] = await Promise.all(receiptHandles.map((h) => decrypt(h, vault.address, owner)));
const ownerViewAgentSpent = await decrypt(spentHandle, vault.address, owner);
const agentViewOwnSpent = await decrypt(spentHandle, vault.address, agent);
const merchantBalance = await decrypt(
  await token.read.confidentialBalanceOf([merchant.account.address]),
  token.address,
  merchant,
);
const aclOf = (label: string) => handles.find((h) => h.label === label)?.acl;

const pass =
  r1 === USD(1.25) &&
  r2 === 0n &&
  r3 === USD(5) &&
  ownerViewAgentSpent === USD(6.25) &&
  agentViewOwnSpent === USD(6.25) &&
  merchantBalance === USD(6.25) &&
  aclOf('policy.perTxCap')?.agent === false &&
  aclOf('policy.dailyCap')?.agent === false &&
  handles.every((h) => !h.acl.stranger);

const pay1 = steps.find((s) => s.id === 'pay-1')?.hcu;
const configureHcu = steps.find((s) => s.id === 'configure-agent')?.hcu;
if (!pay1 || !configureHcu) throw new Error('missing HCU measurements');

const trace = {
  schema: 'bastionvault.local-e2e-trace/v1',
  generatedAt: new Date().toISOString(),
  generator: 'scripts/export-sandbox-trace.ts',
  environment: {
    network: 'hardhat (in-process EDR) + local FHEVM mock deployed by @fhevm/hardhat-plugin-v3',
    chainId,
    versions: {
      hardhat: pkgVersion('hardhat'),
      '@fhevm/solidity': pkgVersion('@fhevm/solidity'),
      '@fhevm/hardhat-plugin-v3': pkgVersion('@fhevm/hardhat-plugin-v3'),
      '@fhevm/sdk': pkgVersion('@fhevm/sdk'),
      viem: pkgVersion('viem'),
      solc: config.solidity.profiles.default?.compilers[0]?.version ?? 'unknown',
    },
    disclaimer:
      'Recorded on a local Hardhat FHEVM mock (cleartext coprocessor, chainId 31337). Real FHEVM handle format — not BSC testnet.',
  },
  actors: Object.fromEntries(Object.entries(wallets).map(([role, w]) => [role, getAddress(w.account.address)])),
  contracts: { MockConfidentialUSD: getAddress(token.address), BastionVault: getAddress(vault.address) },
  steps: steps.map((s) => ({
    id: s.id,
    label: s.label,
    from: s.from,
    call: s.call,
    status: s.status,
    txHash: s.txHash,
    block: s.block,
    gasUsed: s.gasUsed,
    revert: s.revert,
    hcu: s.hcu,
    encryptedInputs: s.encryptedInputs,
    resultHandles: s.resultHandles,
    events: s.events,
    outcome: s.outcome,
    invoice: s.invoice,
  })),
  handles,
  hcu: { pay: pay1, configureAgent: configureHcu },
  summary: {
    pass,
    merchantBalance: usd(merchantBalance),
    ownerViewAgentSpent: usd(ownerViewAgentSpent),
    agentViewOwnSpent: usd(agentViewOwnSpent),
  },
};

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(trace, null, 2) + '\n');

console.log('\nACL matrix (true = may user-decrypt):');
for (const h of handles) {
  const cells = ACL_ROLES.map((role) => `${role}=${h.acl[role] ? '✓' : '·'}`).join(' ');
  console.log(`  ${h.label.padEnd(26)} ${cells}  plaintext ${usd(BigInt(h.plaintext))}`);
}
console.log(
  `\nreceipts ${usd(r1)} / ${usd(r2)} / ${usd(r3)} · spend ${usd(ownerViewAgentSpent)} · merchant balance ${usd(merchantBalance)}`,
);
console.log(`pay() HCU ${String(pay1.global)} (depth ${String(pay1.maxDepth)})`);
console.log(`${pass ? 'TRACE PASS' : 'TRACE FAIL'}: wrote ${OUT} (${String(steps.length)} steps)`);
if (!pass) process.exit(1);
