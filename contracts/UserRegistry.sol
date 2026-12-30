// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IUserRegistry} from "./interfaces/IUserRegistry.sol";

/// @title Реєстр користувачів з репутацією
/// @notice Ролі: DEFAULT_ADMIN_ROLE (призначає ролі), ARBITER_ROLE (арбітри спорів),
///         ESCROW_ROLE (лише контракт угод може змінювати репутацію).
///         Звичайний користувач (замовник/виконавець) — це зареєстрований акаунт без ролей.
contract UserRegistry is AccessControl, IUserRegistry {
    bytes32 public constant ARBITER_ROLE = keccak256("ARBITER_ROLE");
    bytes32 public constant ESCROW_ROLE = keccak256("ESCROW_ROLE");

    uint256 public constant MAX_PAGE_SIZE = 50;
    uint256 public constant MAX_NAME_LENGTH = 32;

    int64 public constant PROVIDER_COMPLETED_BONUS = 10;
    int64 public constant CLIENT_COMPLETED_BONUS = 5;
    int64 public constant DISPUTE_WIN_BONUS = 5;
    int64 public constant DISPUTE_LOSS_PENALTY = -15;

    /// @dev Поля впорядковано так, щоб усі числові влізли в один слот сховища.
    struct Profile {
        bool registered;
        uint40 registeredAt;
        uint32 completedDeals;
        uint32 disputesWon;
        uint32 disputesLost;
        int64 score;
        string name;
    }

    struct UserView {
        address user;
        Profile profile;
    }

    mapping(address => Profile) private _profiles;
    address[] private _users;

    error AlreadyRegistered(address user);
    error NotRegistered(address user);
    error EmptyName();
    error NameTooLong(uint256 length);

    event UserRegistered(address indexed user, string name);
    event ReputationChanged(address indexed user, int64 delta, int64 newScore);

    constructor(address admin) {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    /// @notice Реєстрація викликача в системі.
    /// @param name Відображуване ім'я (1–32 байти).
    function register(string calldata name) external {
        Profile storage p = _profiles[msg.sender];
        if (p.registered) revert AlreadyRegistered(msg.sender);
        uint256 len = bytes(name).length;
        if (len == 0) revert EmptyName();
        if (len > MAX_NAME_LENGTH) revert NameTooLong(len);

        p.registered = true;
        p.registeredAt = uint40(block.timestamp);
        p.name = name;
        _users.push(msg.sender);
        emit UserRegistered(msg.sender, name);
    }

    /// @inheritdoc IUserRegistry
    function isRegistered(address user) external view override returns (bool) {
        return _profiles[user].registered;
    }

    /// @inheritdoc IUserRegistry
    function isArbiter(address account) external view override returns (bool) {
        return hasRole(ARBITER_ROLE, account);
    }

    /// @inheritdoc IUserRegistry
    function recordCompleted(address client, address provider) external override onlyRole(ESCROW_ROLE) {
        _profiles[client].completedDeals += 1;
        _profiles[provider].completedDeals += 1;
        _changeScore(client, CLIENT_COMPLETED_BONUS);
        _changeScore(provider, PROVIDER_COMPLETED_BONUS);
    }

    /// @inheritdoc IUserRegistry
    function recordDispute(address client, address provider, address winner)
        external
        override
        onlyRole(ESCROW_ROLE)
    {
        if (winner == address(0)) return; // нічия — репутація не змінюється
        address loser = winner == client ? provider : client;
        _profiles[winner].disputesWon += 1;
        _profiles[loser].disputesLost += 1;
        _changeScore(winner, DISPUTE_WIN_BONUS);
        _changeScore(loser, DISPUTE_LOSS_PENALTY);
    }

    /// @notice Профіль зареєстрованого користувача.
    function getProfile(address user) external view returns (Profile memory) {
        Profile memory p = _profiles[user];
        if (!p.registered) revert NotRegistered(user);
        return p;
    }

    /// @notice Кількість зареєстрованих користувачів.
    function userCount() external view returns (uint256) {
        return _users.length;
    }

    /// @notice Сторінка зі списку користувачів (читання частинами).
    /// @param offset Індекс першого запису.
    /// @param limit Максимум записів (не більше MAX_PAGE_SIZE).
    function getUsersPage(uint256 offset, uint256 limit) external view returns (UserView[] memory page) {
        uint256 total = _users.length;
        if (limit > MAX_PAGE_SIZE) limit = MAX_PAGE_SIZE;
        if (offset >= total) return new UserView[](0);
        uint256 end = offset + limit;
        if (end > total) end = total;

        page = new UserView[](end - offset);
        for (uint256 i = offset; i < end; ++i) {
            address u = _users[i];
            page[i - offset] = UserView({user: u, profile: _profiles[u]});
        }
    }

    function _changeScore(address user, int64 delta) private {
        int64 newScore = _profiles[user].score + delta;
        _profiles[user].score = newScore;
        emit ReputationChanged(user, delta, newScore);
    }
}
