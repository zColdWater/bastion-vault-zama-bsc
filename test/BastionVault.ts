import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { type Address, type Hex, keccak256, toHex, zeroAddress, zeroHash } from 'viem';

void describe('BastionVault — confidential AI-agent spend policies', async function () {
  const connection = await network.create();
  const { fhevm, viem } = connection;
  const [owner, agent, merchant, merchant2, auditor, stranger] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();
  const testClient = await viem.getTestClient();

  type Wallet = typeof owner;

  const USD = (n: number) => BigInt(Math.round(n * 1_000_000)); // 6-decimals token base units
  const invoice = (label: string): Hex => keccak256(toHex(label));
  const ACL_DENIED = /not authorized to decrypt/;

  async function deploy(vaultFunding = USD(1_000)) {
    const token = await viem.deployContract('MockConfidentialUSD');
    const vault = await viem.deployContract('BastionVault', [token.address, owner.account.address]);
    if (vaultFunding > 0n) await token.write.mint([vault.address, vaultFunding]);
    await vault.write.setMerchant([merchant.account.address, true]);
    return { token, vault };
  }

  async function enc64(value: bigint, contractAddress: Address, user: Wallet) {
    return fhevm.helpers.encryptUint64({ value, contractAddress, userAddress: user.account.address });
  }

  async function dec64(handle: Hex, contractAddress: Address, user: Wallet) {
    if (BigInt(handle) === 0n) return 0n;
    return fhevm.helpers.decryptUint64({ euint64: handle, contractAddress, userAddress: user.account.address });
  }

  async function configure(vaultAddress: Address, agentAddress: Address, perTx: bigint, daily: bigint) {
    const vault = await viem.getContractAt('BastionVault', vaultAddress);
    const a = await enc64(perTx, vaultAddress, owner);
    const b = await enc64(daily, vaultAddress, owner);
    const hash = await vault.write.configureAgent([
      agentAddress,
      a.externalEuint64,
      a.inputProof,
      b.externalEuint64,
      b.inputProof,
    ]);
    await publicClient.waitForTransactionReceipt({ hash });
  }

  async function pay(vaultAddress: Address, from: Wallet, to: Address, invoiceId: Hex, amount: bigint) {
    const vault = await viem.getContractAt('BastionVault', vaultAddress);
    const e = await enc64(amount, vaultAddress, from);
    const hash = await vault.write.pay([to, invoiceId, e.externalEuint64, e.inputProof], { account: from.account });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success', 'policy outcome must never surface as a revert');
    return hash;
  }

  async function spentOf(vaultAddress: Address, agentAddress: Address, viewer: Wallet) {
    const vault = await viem.getContractAt('BastionVault', vaultAddress);
    const [, , , , spent] = await vault.read.policyOf([agentAddress]);
    return dec64(spent, vaultAddress, viewer);
  }

  async function receiptAmount(vaultAddress: Address, receiptId: bigint, viewer: Wallet) {
    const vault = await viem.getContractAt('BastionVault', vaultAddress);
    const r = await vault.read.receiptOf([receiptId]);
    return dec64(r.amount, vaultAddress, viewer);
  }

  async function balanceOf(tokenAddress: Address, account: Wallet) {
    const token = await viem.getContractAt('MockConfidentialUSD', tokenAddress);
    return dec64(await token.read.confidentialBalanceOf([account.account.address]), tokenAddress, account);
  }

  void it('deploys with an immutable owner, the payment token and no receipts', async function () {
    const { token, vault } = await deploy();
    assert.equal((await vault.read.owner()).toLowerCase(), owner.account.address.toLowerCase());
    assert.equal((await vault.read.token()).toLowerCase(), token.address.toLowerCase());
    assert.equal(await vault.read.receiptCount(), 0n);
    assert.equal(await vault.read.isMerchant([merchant.account.address]), true);
    assert.equal(await vault.read.isMerchant([merchant2.account.address]), false);
  });

  void it('stores encrypted caps: owner can decrypt them, the agent can only see its own spend', async function () {
    const { vault } = await deploy();
    await configure(vault.address, agent.account.address, USD(5), USD(20));

    const [active, windowStart, perTxCap, dailyCap, spent] = await vault.read.policyOf([agent.account.address]);
    assert.equal(active, true);
    assert.equal(windowStart, await vault.read.currentWindowStart());
    assert.notEqual(perTxCap, zeroHash);

    assert.equal(await dec64(perTxCap, vault.address, owner), USD(5));
    assert.equal(await dec64(dailyCap, vault.address, owner), USD(20));
    assert.equal(await dec64(spent, vault.address, agent), 0n);

    // A hijacked agent must not learn the limit it could drain up to.
    await assert.rejects(dec64(perTxCap, vault.address, agent), ACL_DENIED);
    await assert.rejects(dec64(dailyCap, vault.address, agent), ACL_DENIED);
    // Nobody else can read anything.
    await assert.rejects(dec64(spent, vault.address, stranger), ACL_DENIED);
  });

  void it('settles a payment that fits both caps and issues a receipt only payer, payee and owner can read', async function () {
    const { token, vault } = await deploy();
    await configure(vault.address, agent.account.address, USD(5), USD(20));

    await pay(vault.address, agent, merchant.account.address, invoice('x402:/v1/scan#1'), USD(1.25));

    assert.equal(await vault.read.receiptCount(), 1n);
    const r = await vault.read.receiptOf([1n]);
    assert.equal(r.agent.toLowerCase(), agent.account.address.toLowerCase());
    assert.equal(r.merchant.toLowerCase(), merchant.account.address.toLowerCase());
    assert.equal(r.invoiceId, invoice('x402:/v1/scan#1'));
    assert.equal(await vault.read.receiptIdOfInvoice([invoice('x402:/v1/scan#1')]), 1n);

    assert.equal(await receiptAmount(vault.address, 1n, merchant), USD(1.25));
    assert.equal(await receiptAmount(vault.address, 1n, agent), USD(1.25));
    assert.equal(await receiptAmount(vault.address, 1n, owner), USD(1.25));
    await assert.rejects(receiptAmount(vault.address, 1n, stranger), ACL_DENIED);

    assert.equal(await balanceOf(token.address, merchant), USD(1.25));
    assert.equal(await spentOf(vault.address, agent.account.address, agent), USD(1.25));
  });

  void it('settles an encrypted 0 (without reverting) when a payment exceeds the per-payment cap', async function () {
    const { token, vault } = await deploy();
    await configure(vault.address, agent.account.address, USD(5), USD(20));

    await pay(vault.address, agent, merchant.account.address, invoice('too-big'), USD(5.01));

    assert.equal(await receiptAmount(vault.address, 1n, owner), 0n);
    assert.equal(await balanceOf(token.address, merchant), 0n);
    assert.equal(await spentOf(vault.address, agent.account.address, owner), 0n);
  });

  void it('enforces the rolling 24h budget across several payments', async function () {
    const { token, vault } = await deploy();
    await configure(vault.address, agent.account.address, USD(5), USD(12));

    await pay(vault.address, agent, merchant.account.address, invoice('d1'), USD(5)); // spent 5
    await pay(vault.address, agent, merchant.account.address, invoice('d2'), USD(5)); // spent 10
    await pay(vault.address, agent, merchant.account.address, invoice('d3'), USD(4)); // 14 > 12 -> 0
    await pay(vault.address, agent, merchant.account.address, invoice('d4'), USD(2)); // 12 == cap -> ok

    assert.equal(await receiptAmount(vault.address, 3n, owner), 0n);
    assert.equal(await receiptAmount(vault.address, 4n, owner), USD(2));
    assert.equal(await spentOf(vault.address, agent.account.address, owner), USD(12));
    assert.equal(await balanceOf(token.address, merchant), USD(12));
  });

  void it('resets the budget in the next 24h window', async function () {
    const { token, vault } = await deploy();
    await configure(vault.address, agent.account.address, USD(5), USD(5));

    await pay(vault.address, agent, merchant.account.address, invoice('w1'), USD(5));
    await pay(vault.address, agent, merchant.account.address, invoice('w1-over'), USD(1));
    assert.equal(await receiptAmount(vault.address, 2n, owner), 0n);

    const [, windowBefore] = await vault.read.policyOf([agent.account.address]);
    await testClient.increaseTime({ seconds: 86_400 });
    await testClient.mine({ blocks: 1 });

    await pay(vault.address, agent, merchant.account.address, invoice('w2'), USD(3));
    const [, windowAfter] = await vault.read.policyOf([agent.account.address]);

    assert.ok(windowAfter > windowBefore);
    assert.equal(await receiptAmount(vault.address, 3n, owner), USD(3));
    assert.equal(await spentOf(vault.address, agent.account.address, owner), USD(3));
    assert.equal(await balanceOf(token.address, merchant), USD(8));
  });

  void it('settles 0 and does not consume budget when the vault itself is underfunded', async function () {
    const { token, vault } = await deploy(USD(2));
    await configure(vault.address, agent.account.address, USD(5), USD(20));

    await pay(vault.address, agent, merchant.account.address, invoice('u1'), USD(3)); // vault has only 2

    assert.equal(await receiptAmount(vault.address, 1n, owner), 0n);
    assert.equal(await spentOf(vault.address, agent.account.address, owner), 0n);
    assert.equal(await balanceOf(token.address, merchant), 0n);

    await pay(vault.address, agent, merchant.account.address, invoice('u2'), USD(2)); // exactly funded
    assert.equal(await receiptAmount(vault.address, 2n, owner), USD(2));
    assert.equal(await spentOf(vault.address, agent.account.address, owner), USD(2));
  });

  void it('rejects unknown or revoked agents, non-allowlisted merchants and replayed invoices', async function () {
    const { vault } = await deploy();
    await configure(vault.address, agent.account.address, USD(5), USD(20));

    const e = await enc64(USD(1), vault.address, stranger);
    await assert.rejects(
      vault.write.pay([merchant.account.address, invoice('s'), e.externalEuint64, e.inputProof], {
        account: stranger.account,
      }),
      /NotActiveAgent/,
    );

    const e2 = await enc64(USD(1), vault.address, agent);
    await assert.rejects(
      vault.write.pay([merchant2.account.address, invoice('m2'), e2.externalEuint64, e2.inputProof], {
        account: agent.account,
      }),
      /MerchantNotAllowed/,
    );

    await pay(vault.address, agent, merchant.account.address, invoice('once'), USD(1));
    const e3 = await enc64(USD(1), vault.address, agent);
    await assert.rejects(
      vault.write.pay([merchant.account.address, invoice('once'), e3.externalEuint64, e3.inputProof], {
        account: agent.account,
      }),
      /InvoiceAlreadyUsed/,
    );

    // invoiceId 0 opts out of replay protection (plain transfers).
    await pay(vault.address, agent, merchant.account.address, zeroHash, USD(1));
    await pay(vault.address, agent, merchant.account.address, zeroHash, USD(1));

    await vault.write.revokeAgent([agent.account.address]);
    const e4 = await enc64(USD(1), vault.address, agent);
    await assert.rejects(
      vault.write.pay([merchant.account.address, invoice('after-revoke'), e4.externalEuint64, e4.inputProof], {
        account: agent.account,
      }),
      /NotActiveAgent/,
    );
  });

  void it('restricts every configuration and treasury function to the owner', async function () {
    const { vault } = await deploy();
    const a = await enc64(USD(1), vault.address, stranger);
    const asStranger = { account: stranger.account };

    await assert.rejects(
      vault.write.configureAgent(
        [stranger.account.address, a.externalEuint64, a.inputProof, a.externalEuint64, a.inputProof],
        asStranger,
      ),
      /NotOwner/,
    );
    await assert.rejects(vault.write.setMerchant([stranger.account.address, true], asStranger), /NotOwner/);
    await assert.rejects(vault.write.setAuditor([stranger.account.address], asStranger), /NotOwner/);
    await assert.rejects(vault.write.revokeAgent([agent.account.address], asStranger), /NotOwner/);
    await assert.rejects(
      vault.write.withdraw([stranger.account.address, a.externalEuint64, a.inputProof], asStranger),
      /NotOwner/,
    );
  });

  void it('keeps spend when an active agent is reconfigured (lowering a cap cannot reset a budget)', async function () {
    const { vault } = await deploy();
    await configure(vault.address, agent.account.address, USD(5), USD(10));
    await pay(vault.address, agent, merchant.account.address, invoice('r1'), USD(4));

    await configure(vault.address, agent.account.address, USD(5), USD(6)); // tighten budget
    await pay(vault.address, agent, merchant.account.address, invoice('r2'), USD(3)); // 7 > 6 -> 0
    await pay(vault.address, agent, merchant.account.address, invoice('r3'), USD(2)); // 6 -> ok

    assert.equal(await receiptAmount(vault.address, 2n, owner), 0n);
    assert.equal(await receiptAmount(vault.address, 3n, owner), USD(2));
    assert.equal(await spentOf(vault.address, agent.account.address, agent), USD(6));
  });

  void it('gives an auditor selective disclosure of policies and receipts', async function () {
    const { vault } = await deploy();
    await configure(vault.address, agent.account.address, USD(5), USD(20));
    await pay(vault.address, agent, merchant.account.address, invoice('pre-audit'), USD(1));

    await vault.write.setAuditor([auditor.account.address]);
    await assert.rejects(receiptAmount(vault.address, 1n, auditor), ACL_DENIED); // not yet granted

    await vault.write.grantReceiptAccess([1n]);
    await vault.write.refreshPolicyAccess([agent.account.address]);
    assert.equal(await receiptAmount(vault.address, 1n, auditor), USD(1));
    const [, , perTxCap] = await vault.read.policyOf([agent.account.address]);
    assert.equal(await dec64(perTxCap, vault.address, auditor), USD(5));

    // New receipts are disclosed to the auditor automatically.
    await pay(vault.address, agent, merchant.account.address, invoice('post-audit'), USD(2));
    assert.equal(await receiptAmount(vault.address, 2n, auditor), USD(2));
  });

  void it('lets the owner withdraw an encrypted amount of treasury funds', async function () {
    const { token, vault } = await deploy(USD(100));
    const w = await enc64(USD(40), vault.address, owner);
    const hash = await vault.write.withdraw([owner.account.address, w.externalEuint64, w.inputProof]);
    await publicClient.waitForTransactionReceipt({ hash });
    assert.equal(await balanceOf(token.address, owner), USD(40));
  });

  void it('guards zero addresses, unknown receipts and no-op access refreshes', async function () {
    const { token, vault } = await deploy();
    await assert.rejects(viem.deployContract('BastionVault', [zeroAddress, owner.account.address]), /ZeroAddress/);
    await assert.rejects(viem.deployContract('BastionVault', [token.address, zeroAddress]), /ZeroAddress/);

    const a = await enc64(USD(1), vault.address, owner);
    await assert.rejects(
      vault.write.configureAgent([zeroAddress, a.externalEuint64, a.inputProof, a.externalEuint64, a.inputProof]),
      /ZeroAddress/,
    );
    await assert.rejects(vault.write.setMerchant([zeroAddress, true]), /ZeroAddress/);
    await assert.rejects(vault.write.withdraw([zeroAddress, a.externalEuint64, a.inputProof]), /ZeroAddress/);

    await assert.rejects(vault.read.receiptOf([0n]), /UnknownReceipt/);
    await assert.rejects(vault.read.receiptOf([1n]), /UnknownReceipt/);
    await assert.rejects(vault.write.grantReceiptAccess([7n]), /UnknownReceipt/);

    // Refreshing a never-configured agent is a harmless no-op (no handles to grant).
    const hash = await vault.write.refreshPolicyAccess([stranger.account.address]);
    assert.equal((await publicClient.waitForTransactionReceipt({ hash })).status, 'success');
  });

  void it('mock token: owner-only mint, direct encrypted transfer, and no use of foreign handles', async function () {
    const token = await viem.deployContract('MockConfidentialUSD');
    await assert.rejects(
      token.write.mint([stranger.account.address, USD(1)], { account: stranger.account }),
      /NotOwner/,
    );

    await token.write.mint([owner.account.address, USD(10)]);
    const e = await enc64(USD(4), token.address, owner);
    await token.write.confidentialTransfer([merchant.account.address, e.externalEuint64, e.inputProof]);
    assert.equal(await balanceOf(token.address, merchant), USD(4));
    assert.equal(await balanceOf(token.address, owner), USD(6));

    // Over-balance transfer moves 0 instead of reverting (ERC-7984 semantics).
    const big = await enc64(USD(100), token.address, owner);
    await token.write.confidentialTransfer([merchant.account.address, big.externalEuint64, big.inputProof]);
    assert.equal(await balanceOf(token.address, merchant), USD(4));

    // A stranger cannot spend using a handle it has no ACL permission on.
    const merchantBalanceHandle = await token.read.confidentialBalanceOf([merchant.account.address]);
    await assert.rejects(
      token.write.confidentialTransfer([stranger.account.address, merchantBalanceHandle], {
        account: stranger.account,
      }),
      /UnauthorizedUseOfEncryptedAmount/,
    );
  });

  void it('keeps a payment within the FHE complexity (HCU) budget', async function () {
    const { vault } = await deploy();
    await configure(vault.address, agent.account.address, USD(5), USD(20));
    const hash = await pay(vault.address, agent, merchant.account.address, invoice('hcu'), USD(1));
    const { globalHCU, maxHCUDepth } = await fhevm.computeTransactionHCU(hash);
    console.log(`      pay(): globalHCU=${String(globalHCU)} maxHCUDepth=${String(maxHCUDepth)}`);
    assert.ok(globalHCU > 0);
    assert.ok(globalHCU < 20_000_000, 'pay() must stay well under the per-transaction HCU limit');
  });
});
