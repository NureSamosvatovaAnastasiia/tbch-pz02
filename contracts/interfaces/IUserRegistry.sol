// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title Інтерфейс реєстру користувачів
/// @notice Через нього контракт угод читає статус користувачів і оновлює репутацію.
interface IUserRegistry {
    /// @notice Чи зареєстрований користувач.
    function isRegistered(address user) external view returns (bool);

    /// @notice Чи має акаунт роль арбітра.
    function isArbiter(address account) external view returns (bool);

    /// @notice Фіксує успішно завершену угоду (лише контракт угод).
    function recordCompleted(address client, address provider) external;

    /// @notice Фіксує результат спору (лише контракт угод).
    /// @param winner Переможець спору; address(0) означає «нічия» (репутація не змінюється).
    function recordDispute(address client, address provider, address winner) external;
}
