// Gas-free readiness check for the BNB Smart Chain testnet deploy (chain 97). Sends NO transaction.
//   npm run preflight:bsc-testnet
// 1. the Zama FHEVM host contracts have code, plus the three testnet accounts' balances;
// 2. a REAL encryption through Zama's relayer for the vault address the deploy will create;
// 3. the chain-97 InputVerifier/ACL ACCEPT those relayer proofs: `configureAgent` is simulated with eth_call on a
//    state-overridden vault at its predicted address (runtime code from the real constructor, run as a creation
//    eth_call on chain 97), and a proof bound to another user is REJECTED (negative control);
// 4. the owner key signs a legacy decryption permit (EIP-712, off-chain).
// Exit 0 = ready to deploy (owner >= 0.02 tBNB) · 2 = all checks pass but the owner still needs tBNB from the
// faucet · 1 = the Zama stack, the relayer, proof acceptance or signing is broken.
import { artifacts, network } from 'hardhat';
import {
  type Address,
  BaseError,
  RawContractError,
  encodeDeployData,
  encodeFunctionData,
  formatEther,
  formatGwei,
  getContractAddress,
  pad,
  parseEther,
  toHex,
} from 'viem';

import { type LiveFhevm, ZAMA_BSC_TESTNET, createLiveFhevm, decodeHandle } from './lib/zama-live.js';

const MIN_OWNER_BALANCE = parseEther('0.02');
// keccak256(abi.encode(uint256(keccak256("confidential.storage.config")) - 1)) & ~0xff — @fhevm/solidity Impl.sol.
// The vault's constructor (ZamaBscConfig) stores {ACL, FHEVMExecutor, KMSVerifier} there.
const COPROCESSOR_CONFIG_SLOT = 0x9e7b61f58c47dc699ac88507c4f5bb9f121c03808c5676a8078fe583e4649700n;

const connection = await network.create();
const { viem } = connection;
const publicClient = await viem.getPublicClient();
const [owner, agent, merchant] = await viem.getWalletClients();

let broken = false;
function check(ok: boolean, label: string, detail = '') {
  console.log(`${ok ? '✔' : '✘'} ${label}${detail ? `  ${detail}` : ''}`);
  if (!ok) broken = true;
}
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0]?.slice(0, 300) ?? '';
const seconds = (since: number) => `${((Date.now() - since) / 1000).toFixed(1)} s`;

const chainId = await publicClient.getChainId();
check(chainId === ZAMA_BSC_TESTNET.chainId, 'BNB Smart Chain testnet', `chainId ${String(chainId)}`);
if (chainId !== ZAMA_BSC_TESTNET.chainId) {
  console.error('Run with --network bscTestnet.');
  process.exit(1);
}
const [block, gasPrice] = await Promise.all([publicClient.getBlockNumber(), publicClient.getGasPrice()]);
console.log(`  block ${block.toLocaleString('en-US')} · gas price ${formatGwei(gasPrice)} gwei`);

const stack: Record<string, Address> = {
  ACL: ZAMA_BSC_TESTNET.acl,
  FHEVMExecutor: ZAMA_BSC_TESTNET.fhevmExecutor,
  InputVerifier: ZAMA_BSC_TESTNET.inputVerifier,
  KMSVerifier: ZAMA_BSC_TESTNET.kmsVerifier,
};
for (const [name, address] of Object.entries(stack)) {
  const code = await publicClient.getCode({ address });
  const bytes = code ? (code.length - 2) / 2 : 0;
  check(bytes > 0, `Zama ${name} has code`, `${address} (${String(bytes)} bytes)`);
}

const accounts = { owner, agent, merchant };
const balances: Record<string, bigint> = {};
console.log('  testnet accounts (public addresses only):');
for (const [role, wallet] of Object.entries(accounts)) {
  balances[role] = await publicClient.getBalance({ address: wallet.account.address });
  console.log(`    ${role.padEnd(8)} ${wallet.account.address}  ${formatEther(balances[role])} tBNB`);
}

// The deploy sends the token at the owner's next nonce and the vault right after it.
const nonce = await publicClient.getTransactionCount({ address: owner.account.address });
const predictedToken = getContractAddress({ from: owner.account.address, nonce: BigInt(nonce) });
const predictedVault = getContractAddress({ from: owner.account.address, nonce: BigInt(nonce + 1) });

let zama: LiveFhevm | undefined;
let since = Date.now();
try {
  zama = await createLiveFhevm(publicClient);
  check(true, '@fhevm/sdk client ready', `FHEVM protocol ${zama.protocolVersion} · ${seconds(since)}`);
} catch (e) {
  check(false, '@fhevm/sdk client ready', errorText(e));
}

if (zama) {
  since = Date.now();
  try {
    const perTx = await zama.encryptU64(5_000_000n, predictedVault, owner.account.address);
    const h = decodeHandle(perTx.handle);
    check(
      h.chainId === ZAMA_BSC_TESTNET.chainId && h.typeName === 'euint64',
      'relayer encryption self-test (euint64 5.00, real ZK proof + coprocessor input verification)',
      `· ${seconds(since)}\n    for vault ${predictedVault} (predicted: owner nonce ${String(nonce + 1)})` +
        `\n    handle ${perTx.handle}` +
        `\n    decoded: chainId ${String(h.chainId)} · type ${h.typeName} · index ${String(h.index)} · version ${String(h.version)} · inputProof ${String((perTx.inputProof.length - 2) / 2)} bytes`,
    );

    // Proof acceptance on chain 97, without deploying: eth_call configureAgent against a vault whose code and
    // coprocessor-config storage are overridden at the predicted address. Everything else is live chain-97 state.
    since = Date.now();
    const daily = await zama.encryptU64(20_000_000n, predictedVault, owner.account.address);
    const { abi, bytecode } = await artifacts.readArtifact('BastionVault');
    const creation = await publicClient.call({
      account: owner.account.address,
      data: encodeDeployData({ abi, bytecode, args: [predictedToken, owner.account.address] }),
    });
    if (!creation.data) throw new Error('constructor eth_call returned no runtime code');
    const slot = (offset: bigint) => toHex(COPROCESSOR_CONFIG_SLOT + offset, { size: 32 });
    const vaultOverride = {
      address: predictedVault,
      code: creation.data,
      stateDiff: [
        { slot: slot(0n), value: pad(ZAMA_BSC_TESTNET.acl, { size: 32 }) },
        { slot: slot(1n), value: pad(ZAMA_BSC_TESTNET.fhevmExecutor, { size: 32 }) },
        { slot: slot(2n), value: pad(ZAMA_BSC_TESTNET.kmsVerifier, { size: 32 }) },
      ],
    };
    const configureCall = (a: typeof perTx, b: typeof perTx) =>
      encodeFunctionData({
        abi,
        functionName: 'configureAgent',
        args: [agent.account.address, a.handle, a.inputProof, b.handle, b.inputProof],
      });

    await publicClient.call({
      account: owner.account.address,
      to: predictedVault,
      data: configureCall(perTx, daily),
      stateOverride: [vaultOverride],
    });
    check(
      true,
      'chain-97 InputVerifier + ACL accept the relayer proofs',
      `eth_call configureAgent(agent, enc 5.00, enc 20.00) on a state-overridden vault · ${seconds(since)} · nothing sent`,
    );

    // Negative control: an input bound to the agent (not the caller) must be rejected by the real InputVerifier.
    // Only an execution revert counts; a transport error must not pass for a rejection.
    const foreign = await zama.encryptU64(5_000_000n, predictedVault, agent.account.address);
    let revertData: string | undefined;
    try {
      await publicClient.call({
        account: owner.account.address,
        to: predictedVault,
        data: configureCall(foreign, daily),
        stateOverride: [vaultOverride],
      });
    } catch (e) {
      const raw = e instanceof BaseError ? e.walk((x) => x instanceof RawContractError) : undefined;
      if (raw instanceof RawContractError) revertData = typeof raw.data === 'string' ? raw.data : '0x';
      else if (/revert/i.test(errorText(e))) revertData = '0x';
      else throw e;
    }
    check(
      revertData !== undefined,
      'negative control: a proof bound to another user is rejected on chain 97',
      revertData ? `execution reverted${revertData.length >= 10 ? ` (selector ${revertData.slice(0, 10)})` : ''}` : '',
    );
  } catch (e) {
    check(false, 'relayer encryption + chain-97 proof acceptance', errorText(e));
  }

  try {
    const session = await zama.openDecryptSession(owner, owner.account.address, [predictedVault]);
    check(
      session.permit.signerAddress.toLowerCase() === owner.account.address.toLowerCase(),
      'owner key signs a legacy (V1) decryption permit',
      `EIP-712, off-chain; signature recovered by @fhevm/sdk to ${session.permit.signerAddress}; nothing was sent`,
    );
  } catch (e) {
    check(false, 'owner key signs a legacy (V1) decryption permit', errorText(e));
  }
}

if (broken) {
  console.error('\nPREFLIGHT FAIL: fix the ✘ items above before deploying.');
  process.exit(1);
}
if ((balances.owner ?? 0n) < MIN_OWNER_BALANCE) {
  console.log(
    `\nPREFLIGHT OK, NOT FUNDED: the Zama stack, relayer, proof acceptance and signing work. Send >= 0.02 tBNB ` +
      `(0.05 recommended) to the owner ${owner.account.address} from https://www.bnbchain.org/en/testnet-faucet, ` +
      'then run: npm run deploy:bsc-testnet',
  );
  process.exit(2);
}
console.log('\nPREFLIGHT READY: run npm run deploy:bsc-testnet');
process.exit(0);
