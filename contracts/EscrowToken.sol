// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title Платіжний токен EscrowPay (EPT)
/// @notice Стандартний ERC-20. Для тестової мережі будь-хто може раз на добу
///         отримати 1000 EPT через `claim()`; власник може карбувати токени.
contract EscrowToken is ERC20, Ownable {
    /// @notice Скільки токенів видає `claim()`.
    uint256 public constant CLAIM_AMOUNT = 1000 ether;
    /// @notice Пауза між двома викликами `claim()` одним акаунтом.
    uint256 public constant CLAIM_COOLDOWN = 1 days;

    /// @notice Час останнього `claim()` для кожного акаунта.
    mapping(address => uint256) public lastClaim;

    /// @notice Занадто рання спроба отримати токени.
    error ClaimTooSoon(uint256 availableAt);

    /// @notice Користувач отримав токени з крана.
    event Claimed(address indexed account, uint256 amount);

    constructor(address initialOwner) ERC20("EscrowPay Token", "EPT") Ownable(initialOwner) {}

    /// @notice Отримати CLAIM_AMOUNT токенів (не частіше ніж раз на CLAIM_COOLDOWN).
    function claim() external {
        uint256 last = lastClaim[msg.sender];
        if (last != 0 && block.timestamp < last + CLAIM_COOLDOWN) {
            revert ClaimTooSoon(last + CLAIM_COOLDOWN);
        }
        lastClaim[msg.sender] = block.timestamp;
        _mint(msg.sender, CLAIM_AMOUNT);
        emit Claimed(msg.sender, CLAIM_AMOUNT);
    }

    /// @notice Карбування токенів власником.
    /// @param to Отримувач.
    /// @param amount Кількість (в найменших одиницях).
    function mint(address to, uint256 amount) external onlyOwner {
        _mint(to, amount);
    }
}
