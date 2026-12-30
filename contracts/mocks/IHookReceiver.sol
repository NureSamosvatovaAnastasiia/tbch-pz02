// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev Хук «токен отримано», як у ERC-777/ERC-1363: саме він робить повторний вхід можливим.
interface IHookReceiver {
    function onTokensReceived(address from, uint256 amount) external;
}
