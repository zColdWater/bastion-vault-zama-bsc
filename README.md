# BastionVault — confidential spend policies for AI agents

**Zama Protocol (FHEVM) on BNB Smart Chain testnet** · BNB Privacy Hackathon — _Zama: Confidential Onchain Finance_

**▶ Web console: https://zcoldwater.github.io/bastion-vault-zama-bsc/** — Owner / Agent / Merchant views. It opens in an
honestly labelled **Interactive FHEVM Sandbox (Pre-Testnet Deploy)** and switches to **BSC Testnet Live** mode (MetaMask /
Rabby / OKX on chain 97, real Zama encryption + user decryption) as soon as `deployments/bscTestnet.json` is published.

AI agents now pay for things on their own, like per-call API fees (x402), data and compute. Teams give each agent a budget. On a public chain, those budgets leak:

- per-payment caps, daily limits, spend velocity and vendor-level payment amounts expose strategy, pricing deals and runway to competitors;
- a **public** cap tells an attacker who hijacks or prompt-injects an agent exactly how much it can drain before anything trips.

**BastionVault** keeps the whole policy encrypted. A treasury owner funds the vault with an ERC-7984 confidential stablecoin and gives each agent an **encrypted per-payment cap** and an **encrypted rolling 24h budget**. Agents pay allowlisted merchants with **encrypted amounts**. The vault checks the policy with fully homomorphic encryption, so it never decrypts anything to make the decision.

## What stays encrypted, and who can decrypt it

| Data                                         | On-chain form        | Owner | Agent | Merchant | Auditor (optional) | Public |
| -------------------------------------------- | -------------------- | :---: | :---: | :------: | :----------------: | :----: |
| Per-payment cap                              | `euint64`            |  ✅   |  ❌   |    ❌    |         ✅         |   ❌   |
| 24h budget                                   | `euint64`            |  ✅   |  ❌   |    ❌    |         ✅         |   ❌   |
| Spent in current window                      | `euint64`            |  ✅   |  ✅   |    ❌    |         ✅         |   ❌   |
| Payment amount (receipt)                     | `euint64`            |  ✅   |  ✅   | ✅ (own) |         ✅         |   ❌   |
| Payment succeeded or was rejected            | encrypted (amount 0) |  ✅   |  ✅   | ✅ (own) |         ✅         |   ❌   |
| Agent / merchant addresses, time, invoice id | plaintext            |  ✅   |  ✅   |    ✅    |         ✅         |   ✅   |

Three design choices make the confidentiality hold up:

1. **Caps are hidden even from the agent.** A compromised agent cannot learn the exact limit it could drain up to. It can only see its own spend.
2. **Rejections never revert.** A payment that breaks policy, or that the vault cannot fund, settles an **encrypted 0** (`FHE.select`). If it reverted, every observer would learn the hidden policy outcome. Merchants simply see 0 on their receipt.
3. **Selective disclosure.** An optional auditor (an accountant or compliance officer) can be granted decryption rights to policies and receipts, so the books stay private but can still be audited.

## How a payment is decided (all under FHE)

```solidity
euint64 newSpent = FHE.add(spent, amount);
ebool ok = FHE.and(FHE.le(amount, perTxCap),                       // per-payment cap
           FHE.and(FHE.le(newSpent, dailyCap),                     // rolling 24h budget
                   FHE.ge(newSpent, spent)));                      // no uint64 wrap-around
euint64 approved = FHE.select(ok, amount, FHE.asEuint64(0));       // fail closed, silently
euint64 settled  = token.confidentialTransfer(merchant, approved); // ERC-7984; 0 if vault underfunded
spentInWindow    = FHE.add(spent, settled);                        // only settled value counts
```

- **x402-style invoice binding:** every payment carries a public `invoiceId`, for example a hash of an x402 `PaymentRequirements` plus a nonce. A non-zero id can only be used once, which stops replays. A merchant's server looks up `receiptIdOfInvoice(invoiceId)` and user-decrypts the receipt amount to check the price before it serves the request.
- **Budget windows** are 24h, aligned to UTC days. Reconfiguring an active agent keeps its spend, so lowering a cap can never reset a budget.
- **FHE cost:** one `pay()` uses **1,407,096 HCU** in total, with a **max depth of 785,000** (measured in the test suite). That is well within the per-transaction HCU limit.

## Web console (GitHub Pages)

**https://zcoldwater.github.io/bastion-vault-zama-bsc/** — a static, zero-backend console in `web/` (Vite + React +
TypeScript, `viem`, Zama's `@fhevm/sdk` 0.14.9). It builds to `docs/`, which GitHub Pages serves from `main`.

| Owner                                         | Agent                                         | Merchant                                           |
| --------------------------------------------- | --------------------------------------------- | -------------------------------------------------- |
| ![Owner view](media/console-owner.jpg)        | ![Agent view](media/console-agent.jpg)        | ![Merchant view](media/console-merchant.jpg)       |
| Encrypt + set caps, allowlist, pause, ACL map | Encrypted pay, FHE policy graph, own receipts | x402 invoice check (serve / 402), decrypt receipts |

![Evidence tab: live Zama stack on chain 97, real browser encryption, recorded local run, test suites](media/console-evidence.jpg)

**Walkthrough (sandbox, about 2 minutes):**

1. **Owner:** encrypt a policy (per-payment cap + 24h budget) → `configureAgent`. The ACL inspector shows that the caps are
   decryptable by the owner (and an auditor), **not by the agent**. Click any handle to decode it (type, chain, input vs computed).
2. **Agent:** pay 1.25 (inside the policy), then 7.50 (over the hidden cap). Both transactions **succeed**: the second one
   settles an **encrypted 0**. The policy-check panel replays every `FHE.add / le / ge / and / select` step plus the ERC-7984
   settlement. Switch the lens (public / agent / merchant / owner) to see who can decrypt each step; for the intermediate
   ebools the answer is nobody. HCU per payment: 1,407,096, the same as the Hardhat measurement.
3. **Merchant:** look up the invoice and user-decrypt the receipt → **SERVE** (1.25) or **402** (0.00, and the reason stays
   private). Merchant B, which is not allowlisted, sees nothing.
4. **Evidence:** a live check of Zama's contracts on chain 97 (versions, KMS 7-of-13, coprocessors 3-of-5), a **real
   client-side encryption through Zama's testnet relayer** (no wallet, no gas), the recorded local end-to-end run and the
   test suites.

**Two modes, labelled honestly:**

|                | Interactive FHEVM Sandbox (default before the deploy)                                                                             | BSC Testnet Live (default once `deployments/bscTestnet.json` names a vault)                                     |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Contract logic | In-browser model of `BastionVault.sol` + the token: same checks, custom errors, FHE op graph, ACL grants, HCU, rollback on revert | The deployed contract on chain 97 (simulated first, so reverts show their error name before you sign)           |
| Ciphertexts    | Handle-shaped ids tagged **SIM**, not encrypted                                                                                   | Real handles tagged **LIVE**: TFHE + ZK proof in the browser, coprocessor-signed via `relayer.testnet.zama.org` |
| ACL            | Sandbox ACL                                                                                                                       | `ACL.isAllowed` read from Zama's ACL contract (no gas)                                                          |
| Decryption     | ACL check + plaintext lookup                                                                                                      | EIP-712 permit signed in your wallet → relayer → KMS threshold re-encryption → decrypted in the browser         |
| Transactions   | `sim` ids (never shown as chain hashes)                                                                                           | Real tx hashes + BscScan links; the FHE graph is decoded from FHEVMExecutor events in the receipt               |
| Wallet         | Pick a role (owner, agent, merchant, stranger…)                                                                                   | EIP-6963 discovery (MetaMask, Rabby, OKX…), switch/add chain 97, sends from **your** address                    |

The sandbox is held to the contracts by tests. `web/src/lib/sandbox/engine.test.ts` replays all 15 Solidity scenarios with the
same assertions, and `trace-parity.test.ts` replays the **recorded local run of the real contracts**
(`npm run trace:export` → `web/src/data/local-e2e-trace.json`). It requires the same reverts, the same HCU on every FHE
transaction, and the same plaintexts and decryptability matrix for every handle.

**What is live today, before the deploy:** the Zama stack check and real client-side encryption for chain 97, in the
Evidence tab. Transactions, on-chain ACL reads and user decryption go live once a vault is deployed. Until then, Live mode
says "no vault bound" and shows no made-up data.

**Verify the console locally:**

```bash
npm run web:install   # npm ci in web/
npm run web:verify    # typecheck → 22 sandbox parity tests → production build (docs/) → 11 Playwright smoke tests
```

The smoke tests run against the built `docs/` served under `/bastion-vault-zama-bsc/`, the same base path GitHub Pages
uses, in headless Chrome. They drive all three roles, check Live-mode auto-wiring from a deployment file, run a real
chain-97 encryption, load the browser decryption client (TKMS WASM + transport key pair), check every link, and fail on
any console error, page error or same-origin HTTP error.

## Contracts

| Contract                                   | Purpose                                                                                                        |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `contracts/BastionVault.sol`               | Encrypted policies, FHE policy check, ERC-7984 settlement, encrypted receipts, auditor ACL. `ZamaBscConfig`.   |
| `contracts/interfaces/IERC7984Minimal.sol` | The ERC-7984 subset the vault calls. Its selectors match OpenZeppelin `ERC7984`, so cUSDT / cUSDCMock plug in. |
| `contracts/mocks/MockConfidentialUSD.sol`  | Minimal ERC-7984-style 6-decimal test token (owner-mint). **Demo/test only.**                                  |

## Quickstart (local, mock FHE: no keys, no funds)

Requires Node ≥ 22.23.4.

```bash
npm ci
npm test            # 15 tests against the local mock FHEVM
npm run test:coverage  # 100% line + statement coverage
npm run demo:local  # end-to-end: deploy → encrypted policy → 2 agent payments → per-party decryption
```

## Tests (15 passing · 100% line and statement coverage)

Plus 22 sandbox parity tests and 11 browser smoke tests for the web console. See [Web console](#web-console-github-pages).

- Caps are stored encrypted. The owner can decrypt them; the agent can decrypt only its own spend. Any other access is refused by the ACL with `not authorized to decrypt`.
- A payment inside both caps settles, and only payer, payee and owner can read the receipt.
- A payment over the per-payment cap settles **0 without reverting**.
- The rolling budget holds across several payments, including the exact-cap edge case.
- The budget resets in the next 24h window (time travel).
- An underfunded vault settles 0 and **does not consume budget**.
- Unknown or revoked agents, merchants not on the allowlist, and replayed invoices all revert. Invoice id 0 opts out of replay protection.
- Every admin and treasury function is owner-only.
- Reconfiguring an agent cannot reset its spend.
- Auditor selective disclosure works for both past and new records.
- The owner can withdraw an encrypted amount.
- Zero-address guards, unknown receipts and no-op access refreshes all behave correctly.
- The mock token mints owner-only, moves 0 on an over-balance transfer, and refuses foreign handles.
- A payment stays within the HCU budget.

## Deploy on BNB Smart Chain testnet (chain 97)

```bash
npm run keys:bsc-testnet       # creates .env.bsc-testnet (git-ignored, chmod 600): owner/agent/merchant TESTNET keys; prints addresses only
# fund the OWNER address with ~0.05 tBNB from the BNB Chain testnet faucet (CAPTCHA, human step)
npm run preflight:bsc-testnet  # gas-free: Zama contracts have code, real relayer encryption, permit signing, balances
                               # exit 0 = ready · exit 2 = stack OK but the owner needs tBNB · exit 1 = stack/relayer problem
```

**After the faucet, one command deploys and wires the live console:**

```bash
npm run deploy:bsc-testnet && git add deployments/bscTestnet.json docs/deployments/bscTestnet.json && git commit -m "deploy: BastionVault on BSC testnet" && git push
```

- `deploy:bsc-testnet` deploys the token and vault, mints, allowlists, sets an encrypted 5 / 20 policy, makes two agent
  payments (1.25 settles; 7.50 settles an encrypted 0) and has each party user-decrypt its own view through Zama's
  relayer and KMS.
- It writes `deployments/bscTestnet.json` (addresses, tx hashes, BscScan links, decrypted views, `pass`) and an identical
  `docs/deployments/bscTestnet.json`.
- The console fetches that file at runtime, so the push alone switches the site to **BSC Testnet Live** with the deployed
  vault bound. No rebuild is needed; GitHub Pages republishes in about a minute.
- On chain 97 the script encrypts and decrypts with `@fhevm/sdk` directly, because `@fhevm/hardhat-plugin-v3` 0.14.1
  serves development networks only. The SDK checks the FHE public key and CRS against Zama's `KMSGeneration` contract on
  Sepolia.
- Addresses are written as soon as the contracts exist (`status: contracts-deployed`). A re-run reuses them, so a failed
  later step never costs a second deployment.
- Cost: the same transactions used about 9.2M gas in the recorded local run, about 0.001 tBNB at the current 0.1 gwei, plus 0.006 tBNB sent to the agent for its gas. 0.05 tBNB covers several runs.

The Zama FHEVM stack used on BSC testnet comes from `@fhevm/solidity@0.14.9` `ZamaBscConfig` and matches docs.zama.org:

| Contract      | Address                                      |
| ------------- | -------------------------------------------- |
| ACL           | `0x9Adac873Ae2f737AF011f0778305Cff0B220ac36` |
| FHEVMExecutor | `0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08` |
| InputVerifier | `0xDd378841F0125656b97818d9d371e1027Df4c424` |
| KMSVerifier   | `0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB` |
| Relayer       | `https://relayer.testnet.zama.org`           |

## CI

The GitHub Actions workflows (lint, compile, type-check, tests and coverage on Node 22.x/24.x, plus a `web-console` job: build, sandbox parity tests and Playwright smoke tests) live in `ci/workflows/`. To enable them, move the files to `.github/workflows/`. Pushing workflow files needs a token with the `workflow` scope. The console does not depend on Actions: GitHub Pages serves the committed `docs/` folder directly from `main`.

## Limitations and threat model (honest list)

- **Public metadata:** agent and merchant addresses, timestamps, invoice ids and the fact that a payment was _attempted_ are visible. Amounts, outcomes, caps and budgets are not.
- **A merchant learns its own outcome:** it sees whether it got paid, which is inherent to getting paid. It cannot see caps, other merchants' receipts or the agent's budget.
- **ACL grants are permanent:** an auditor who has been granted access to a handle keeps it. New policy handles are produced on every update, and a new auditor only gets what the owner grants.
- **Treasury balance is not directly decryptable by a person:** with an ERC-7984 token the vault contract itself holds the funds, so its balance handle is allowed to the token and the vault only. The owner reconstructs treasury flows from receipts, which it can always decrypt. A production vault would add an owner-only `allow` on the balance handle.
- **Owner is immutable** in this version. The production path is an `Ownable2Step` multisig treasury.
- `MockConfidentialUSD` exists for tests and demos. On mainnet the vault points at a real ERC-7984 token such as cUSDT.

## Path to mainnet

Zama targets BNB Chain mainnet for Q1 2027. Steps:

1. Point the vault at cUSDT (ERC-7984) instead of the mock.
2. Use a multisig owner with two-step ownership.
3. Give agents ERC-4337 smart accounts or session keys.
4. Add an x402 facilitator adapter that turns a `402 Payment Required` response into `pay(merchant, hash(requirements), enc(amount))`.
5. ~~Add a web console that uses the Zama SDK for user decryption.~~ Done: [the console](https://zcoldwater.github.io/bastion-vault-zama-bsc/). Next is a hosted x402 merchant middleware that calls the same decrypt-check before serving a request.

## License and attribution

Built on [zama-ai/fhevm-hardhat-template](https://github.com/zama-ai/fhevm-hardhat-template) (BSD-3-Clause-Clear, see `LICENSE`). The BastionVault contracts are MIT (SPDX headers).
