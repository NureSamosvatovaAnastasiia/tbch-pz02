// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title  НАВМИСНО ВРАЗЛИВИЙ КОНТРАКТ 
/// @notice Копія логіки виплат з EscrowDeals.withdraw() із двома помилками:
///         1) немає ReentrancyGuard;
///         2) порушено порядок «перевірки → зміна стану → зовнішні виклики».
contract VulnerableEscrow {
    IERC20 public immutable token;
    mapping(address => uint256) public pendingWithdrawals;

    constructor(IERC20 token_) {
        token = token_;
    }

    /// @dev Спрощена заміна нарахування виплат: вносить токени й зараховує їх на баланс викликача.
    function deposit(uint256 amount) external {
        token.transferFrom(msg.sender, address(this), amount);
        pendingWithdrawals[msg.sender] += amount;
    }

    function withdraw() external {
        uint256 amount = pendingWithdrawals[msg.sender];
        require(amount > 0, "nothing to withdraw");

        // ВРАЗЛИВІСТЬ: зовнішній виклик ДО обнулення балансу.
        token.transfer(msg.sender, amount);
        pendingWithdrawals[msg.sender] = 0;
    }
}
