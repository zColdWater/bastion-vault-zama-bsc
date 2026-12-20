// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

import {IERC7984Minimal} from "./interfaces/IERC7984Minimal.sol";

/// @title BastionVault — confidential spend policies for AI agents (Zama FHEVM on BNB Smart Chain)
/// @notice A treasury owner funds the vault with an ERC-7984 confidential stablecoin and gives each AI
///         agent an encrypted spending policy: a per-payment cap and a rolling 24h budget. Agents pay
///         allowlisted merchants (e.g. x402-style pay-per-call APIs) with encrypted amounts. The policy
///         check runs under fully homomorphic encryption, so caps, budgets, spend and payment amounts are
///         never revealed on-chain.
///
///         Confidentiality model (who can decrypt what):
///         - Owner:    every policy (caps, spend) and every receipt.
///         - Agent:    its own spend in the current window and its own receipts — NOT its caps, so a
///                     hijacked / prompt-injected agent cannot learn the exact limit it could drain to.
///         - Merchant: only the receipts paid to it (to verify an invoice before serving a request).
///         - Auditor:  optional selective-disclosure role (accountant / compliance): policies and receipts.
///         - Public:   only that agent A attempted a payment to merchant M at time T for invoice I.
///
///         A payment that violates the policy, or that the vault cannot fund, does NOT revert: it settles
///         an encrypted 0. Reverting would leak the hidden policy outcome to every observer.
contract BastionVault is ZamaBscConfig {
    struct Policy {
        bool active;
        uint64 windowStart; // public: start of the current 24h budget window (unix seconds)
        euint64 perTxCap; // encrypted: max amount per payment
        euint64 dailyCap; // encrypted: max total settled per window
        euint64 spentInWindow; // encrypted: total settled in the current window
    }

    struct Receipt {
        address agent;
        address merchant;
        bytes32 invoiceId; // public request/invoice reference (e.g. hash of an x402 payment requirement)
        uint64 timestamp;
        euint64 amount; // encrypted: amount actually settled (0 when rejected or unfunded)
    }

    /// @notice Length of a budget window.
    uint64 public constant WINDOW = 1 days;

    /// @notice The ERC-7984 confidential token the vault pays with.
    IERC7984Minimal public immutable token;
    /// @notice The treasury owner who configures agents and merchants.
    address public immutable owner;
    /// @notice Optional selective-disclosure role; address(0) when unset.
    address public auditor;

    /// @notice Whether `merchant` may be paid by agents.
    mapping(address merchant => bool allowed) public isMerchant;
    /// @notice 1-based receipt id for an invoice id (0 = invoice never used).
    mapping(bytes32 invoiceId => uint256 receiptId) public receiptIdOfInvoice;

    mapping(address agent => Policy) private _policies;
    Receipt[] private _receipts;

    event AgentConfigured(address indexed agent);
    event AgentRevoked(address indexed agent);
    event MerchantSet(address indexed merchant, bool allowed);
    event AuditorSet(address indexed auditor);
    event PaymentAttempted(
        uint256 indexed receiptId,
        address indexed agent,
        address indexed merchant,
        bytes32 invoiceId
    );
    event Withdrawal(address indexed to);

    error NotOwner();
    error ZeroAddress();
    error NotActiveAgent(address caller);
    error MerchantNotAllowed(address merchant);
    error InvoiceAlreadyUsed(bytes32 invoiceId);
    error UnknownReceipt(uint256 receiptId);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(IERC7984Minimal token_, address owner_) {
        if (address(token_) == address(0) || owner_ == address(0)) revert ZeroAddress();
        token = token_;
        owner = owner_;
    }

    // ---------------------------------------------------------------------------------------------
    // Owner configuration
    // ---------------------------------------------------------------------------------------------

    /// @notice Creates or updates an agent's encrypted policy. Spend in the current window is kept when
    ///         an active agent is reconfigured, so lowering a cap cannot be used to reset a budget.
    /// @param agent The agent's address (an EOA or smart account controlled by the AI agent runtime).
    /// @param perTxCap Encrypted max amount per payment (token base units).
    /// @param perTxProof Input proof for `perTxCap`.
    /// @param dailyCap Encrypted max total per 24h window (token base units).
    /// @param dailyProof Input proof for `dailyCap`.
    function configureAgent(
        address agent,
        externalEuint64 perTxCap,
        bytes calldata perTxProof,
        externalEuint64 dailyCap,
        bytes calldata dailyProof
    ) external onlyOwner {
        if (agent == address(0)) revert ZeroAddress();
        Policy storage p = _policies[agent];

        p.perTxCap = FHE.fromExternal(perTxCap, perTxProof);
        p.dailyCap = FHE.fromExternal(dailyCap, dailyProof);
        if (!p.active) {
            p.active = true;
            p.windowStart = currentWindowStart();
            p.spentInWindow = FHE.asEuint64(0);
        }

        _grantPolicyAccess(agent, p);
        emit AgentConfigured(agent);
    }

    /// @notice Disables an agent. Its encrypted state is kept for audit; re-enable with configureAgent.
    function revokeAgent(address agent) external onlyOwner {
        _policies[agent].active = false;
        emit AgentRevoked(agent);
    }

    /// @notice Adds or removes a merchant from the payee allowlist.
    function setMerchant(address merchant, bool allowed) external onlyOwner {
        if (merchant == address(0)) revert ZeroAddress();
        isMerchant[merchant] = allowed;
        emit MerchantSet(merchant, allowed);
    }

    /// @notice Sets (or clears with address(0)) the selective-disclosure auditor. Access to existing
    ///         policies/receipts is granted with refreshPolicyAccess / grantReceiptAccess.
    function setAuditor(address auditor_) external onlyOwner {
        auditor = auditor_;
        emit AuditorSet(auditor_);
    }

    /// @notice Re-grants ACL permissions on an agent's current policy handles (e.g. after a new auditor).
    function refreshPolicyAccess(address agent) external onlyOwner {
        _grantPolicyAccess(agent, _policies[agent]);
    }

    /// @notice Grants the current auditor access to an existing receipt amount.
    function grantReceiptAccess(uint256 receiptId) external onlyOwner {
        Receipt storage r = _receipt(receiptId);
        if (auditor != address(0)) FHE.allow(r.amount, auditor);
    }

    /// @notice Moves an encrypted amount of vault funds to `to` (treasury rebalancing / exit).
    function withdraw(address to, externalEuint64 encryptedAmount, bytes calldata inputProof) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        FHE.allowTransient(amount, address(token));
        token.confidentialTransfer(to, amount);
        emit Withdrawal(to);
    }

    // ---------------------------------------------------------------------------------------------
    // Agent payments
    // ---------------------------------------------------------------------------------------------

    /// @notice Pays `merchant` an encrypted amount if — and only if — it fits the caller's encrypted policy.
    /// @dev Settles min-semantics without branching: approved = ok ? amount : 0, computed under FHE.
    ///      The settled amount is whatever the token actually moved (0 if the vault is underfunded),
    ///      and only that is counted against the budget.
    /// @param merchant Allowlisted payee.
    /// @param invoiceId Public request reference; non-zero ids are single-use (replay protection).
    /// @param encryptedAmount Encrypted amount (token base units), bound to this vault and the agent.
    /// @param inputProof Input proof for `encryptedAmount`.
    /// @return receiptId 1-based receipt id.
    function pay(
        address merchant,
        bytes32 invoiceId,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (uint256 receiptId) {
        Policy storage p = _policies[msg.sender];
        if (!p.active) revert NotActiveAgent(msg.sender);
        if (!isMerchant[merchant]) revert MerchantNotAllowed(merchant);
        if (invoiceId != bytes32(0) && receiptIdOfInvoice[invoiceId] != 0) revert InvoiceAlreadyUsed(invoiceId);

        _rollWindow(p);
        euint64 approved = _approvedAmount(p, FHE.fromExternal(encryptedAmount, inputProof));

        FHE.allowTransient(approved, address(token));
        euint64 settled = token.confidentialTransfer(merchant, approved);

        euint64 updatedSpent = FHE.add(p.spentInWindow, settled);
        p.spentInWindow = updatedSpent;
        _allowPolicyHandle(updatedSpent, msg.sender, true);

        receiptId = _recordReceipt(merchant, invoiceId, settled);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    /// @notice Start of the 24h window that contains the current block.
    function currentWindowStart() public view returns (uint64) {
        return (uint64(block.timestamp) / WINDOW) * WINDOW;
    }

    /// @notice Returns an agent's policy: public flags plus encrypted handles (decryptable per the ACL).
    function policyOf(
        address agent
    )
        external
        view
        returns (bool active, uint64 windowStart, euint64 perTxCap, euint64 dailyCap, euint64 spentInWindow)
    {
        Policy storage p = _policies[agent];
        return (p.active, p.windowStart, p.perTxCap, p.dailyCap, p.spentInWindow);
    }

    /// @notice Number of payment receipts.
    function receiptCount() external view returns (uint256) {
        return _receipts.length;
    }

    /// @notice Returns a receipt by 1-based id; `amount` is an encrypted handle.
    function receiptOf(uint256 receiptId) external view returns (Receipt memory) {
        return _receipt(receiptId);
    }

    // ---------------------------------------------------------------------------------------------
    // Internals
    // ---------------------------------------------------------------------------------------------

    /// @dev approved = (amount <= perTxCap && spent + amount <= dailyCap && no wrap-around) ? amount : 0
    function _approvedAmount(Policy storage p, euint64 amount) private returns (euint64) {
        euint64 spent = p.spentInWindow;
        euint64 newSpent = FHE.add(spent, amount);
        ebool withinTxCap = FHE.le(amount, p.perTxCap);
        ebool withinDailyCap = FHE.le(newSpent, p.dailyCap);
        ebool noOverflow = FHE.ge(newSpent, spent); // guards uint64 wrap-around of the running total
        ebool ok = FHE.and(withinTxCap, FHE.and(withinDailyCap, noOverflow));
        return FHE.select(ok, amount, FHE.asEuint64(0));
    }

    function _recordReceipt(address merchant, bytes32 invoiceId, euint64 settled) private returns (uint256 receiptId) {
        FHE.allowThis(settled);
        FHE.allow(settled, owner);
        FHE.allow(settled, msg.sender);
        FHE.allow(settled, merchant);
        if (auditor != address(0)) FHE.allow(settled, auditor);

        _receipts.push(
            Receipt({
                agent: msg.sender,
                merchant: merchant,
                invoiceId: invoiceId,
                timestamp: uint64(block.timestamp),
                amount: settled
            })
        );
        receiptId = _receipts.length;
        if (invoiceId != bytes32(0)) receiptIdOfInvoice[invoiceId] = receiptId;

        emit PaymentAttempted(receiptId, msg.sender, merchant, invoiceId);
    }

    function _rollWindow(Policy storage p) private {
        uint64 windowStart = currentWindowStart();
        if (windowStart > p.windowStart) {
            p.windowStart = windowStart;
            p.spentInWindow = FHE.asEuint64(0);
        }
    }

    function _grantPolicyAccess(address agent, Policy storage p) private {
        _allowPolicyHandle(p.perTxCap, agent, false);
        _allowPolicyHandle(p.dailyCap, agent, false);
        _allowPolicyHandle(p.spentInWindow, agent, true);
    }

    /// @dev Caps are visible to owner/auditor only; spend is also visible to the agent itself.
    function _allowPolicyHandle(euint64 handle, address agent, bool agentMayDecrypt) private {
        if (!FHE.isInitialized(handle)) return;
        FHE.allowThis(handle);
        FHE.allow(handle, owner);
        if (agentMayDecrypt) FHE.allow(handle, agent);
        if (auditor != address(0)) FHE.allow(handle, auditor);
    }

    function _receipt(uint256 receiptId) private view returns (Receipt storage) {
        if (receiptId == 0 || receiptId > _receipts.length) revert UnknownReceipt(receiptId);
        return _receipts[receiptId - 1];
    }
}
