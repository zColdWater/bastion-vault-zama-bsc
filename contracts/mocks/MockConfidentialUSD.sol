// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title MockConfidentialUSD
/// @notice Minimal ERC-7984-style confidential stablecoin (6 decimals) used by the local test-suite
///         and as a self-deployable demo token on BSC testnet when no faucet token is available.
/// @dev NOT a production token: minting is owner-only and plaintext (test/demo convenience).
///      Transfers follow the ERC-7984 pattern: an insufficient balance moves 0 instead of reverting,
///      so success/failure never leaks through a revert.
contract MockConfidentialUSD is ZamaBscConfig {
    string public constant name = "Mock Confidential USD";
    string public constant symbol = "cUSDm";
    uint8 public constant decimals = 6;

    address public immutable owner;
    mapping(address account => euint64) private _balances;

    event ConfidentialTransfer(address indexed from, address indexed to);

    error NotOwner();
    error UnauthorizedUseOfEncryptedAmount(euint64 amount, address user);

    constructor() {
        owner = msg.sender;
    }

    /// @notice Mints a plaintext amount to `to` (test/demo only).
    function mint(address to, uint64 amount) external {
        if (msg.sender != owner) revert NotOwner();
        euint64 newBalance = FHE.add(_balances[to], FHE.asEuint64(amount));
        _balances[to] = newBalance;
        FHE.allowThis(newBalance);
        FHE.allow(newBalance, to);
        emit ConfidentialTransfer(address(0), to);
    }

    /// @notice ERC-7984: transfer an encrypted amount supplied as an external input.
    function confidentialTransfer(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64) {
        return _transfer(msg.sender, to, FHE.fromExternal(encryptedAmount, inputProof));
    }

    /// @notice ERC-7984: transfer an encrypted amount the caller already holds an ACL permission on.
    function confidentialTransfer(address to, euint64 amount) external returns (euint64) {
        if (!FHE.isAllowed(amount, msg.sender)) revert UnauthorizedUseOfEncryptedAmount(amount, msg.sender);
        return _transfer(msg.sender, to, amount);
    }

    function confidentialBalanceOf(address account) external view returns (euint64) {
        return _balances[account];
    }

    function _transfer(address from, address to, euint64 amount) private returns (euint64 transferred) {
        euint64 fromBalance = _balances[from];
        ebool enough = FHE.le(amount, fromBalance);
        transferred = FHE.select(enough, amount, FHE.asEuint64(0));

        euint64 newFrom = FHE.sub(fromBalance, transferred);
        euint64 newTo = FHE.add(_balances[to], transferred);
        _balances[from] = newFrom;
        _balances[to] = newTo;

        FHE.allowThis(newFrom);
        FHE.allow(newFrom, from);
        FHE.allowThis(newTo);
        FHE.allow(newTo, to);

        // `from` is always msg.sender here, so the caller (e.g. the vault) can use the result.
        FHE.allowThis(transferred);
        FHE.allow(transferred, from);
        FHE.allow(transferred, to);

        emit ConfidentialTransfer(from, to);
    }
}
