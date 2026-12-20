// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {euint64} from "@fhevm/solidity/lib/FHE.sol";

/// @title IERC7984Minimal
/// @notice The subset of the ERC-7984 confidential fungible token interface that BastionVault uses.
/// @dev Selectors match OpenZeppelin Confidential Contracts' ERC7984, so the vault can hold any
///      ERC-7984 token (e.g. Zama's cUSDCMock / cUSDT on BNB Smart Chain).
///      For `confidentialTransfer(address,euint64)` the caller must be allowed on `amount` in the ACL,
///      and the token must be allowed (at least transiently) to compute on it.
interface IERC7984Minimal {
    /// @notice Transfers an encrypted amount from the caller to `to`.
    /// @return transferred The encrypted amount actually moved (0 when the caller's balance is too low).
    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred);

    /// @notice Returns the encrypted balance handle of `account`.
    function confidentialBalanceOf(address account) external view returns (euint64);
}
