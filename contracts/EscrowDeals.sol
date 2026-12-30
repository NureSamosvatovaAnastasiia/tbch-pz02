// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IUserRegistry} from "./interfaces/IUserRegistry.sol";

/// @title Ескроу для оплати послуг
/// @notice Замовник вносить оплату в токенах ERC-20, виконавець здає роботу, замовник
///         підтверджує (або автоматично через період перевірки). У разі конфлікту спір
///         вирішує арбітр, а якщо арбітр мовчить — діє розподіл навпіл за таймаутом.
/// @dev Усі виплати — «pull»: кошти зараховуються в `pendingWithdrawals`, власник сам
///      забирає їх через `withdraw()`. Цикли по необмежених масивах відсутні.
///      Файли (опис, результат, підстава спору) зберігаються в IPFS; у контракті лежить
///      лише 32-байтовий дайджест sha2-256 з CIDv0 (multihash без префікса 0x1220).
///
///      Діаграма станів:
///      Funded ─► Delivered ─► Released
///        │  │        │
///        │  │        └─► Disputed ─► Resolved
///        │  └──────────► Disputed
///        └─► Refunded (дедлайн минув без здачі)
contract EscrowDeals is AccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ───────────── Ролі та константи ─────────────
    /// @notice Роль, що може ставити контракт на паузу (адміністративна: DEFAULT_ADMIN_ROLE).
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    /// @notice Максимальний розмір сторінки у функціях читання.
    uint256 public constant MAX_PAGE_SIZE = 50;
    /// @notice Максимальний строк виконання угоди від моменту створення.
    uint64 public constant MAX_DURATION = 365 days;

    // ───────────── Типи даних ─────────────
    enum Status {
        None, // угоди не існує
        Funded, // кошти внесено, виконавець працює
        Delivered, // роботу здано, іде період перевірки
        Released, // оплату зараховано виконавцю
        Disputed, // відкрито спір
        Resolved, // спір вирішено
        Refunded // кошти повернуто замовнику
    }

    /// @dev Порядок полів підібрано для щільного пакування: 5 слотів замість 9.
    struct Deal {
        address client; // слот 1: 20 байт
        uint64 deliveryDeadline; //        8 байт
        Status status; //                  1 байт
        address provider; // слот 2: 20 байт
        uint64 deliveredAt; //             8 байт
        uint128 amount; // слот 3: 16 байт
        uint64 disputeOpenedAt; //         8 байт
        bytes32 descriptionCid; // слот 4
        bytes32 deliveryCid; // слот 5
    }

    struct DealView {
        uint256 id;
        Deal deal;
    }

    // ───────────── Стан ─────────────
    IERC20 public immutable token;
    IUserRegistry public immutable registry;
    /// @notice Скільки замовник може перевіряти роботу після здачі (секунди).
    uint64 public immutable reviewPeriod;
    /// @notice Через скільки після відкриття спору його можна закрити без арбітра (секунди).
    uint64 public immutable arbiterTimeout;

    uint256 public dealCount;
    mapping(uint256 => Deal) private _deals;
    mapping(address => uint256[]) private _clientDeals;
    mapping(address => uint256[]) private _providerDeals;
    /// @notice Кошти, які власник може забрати через `withdraw()`.
    mapping(address => uint256) public pendingWithdrawals;

    // ───────────── Помилки ─────────────
    error ZeroAddress();
    error InvalidParameters();
    error NotRegistered(address user);
    error SelfDeal();
    error ZeroAmount();
    error InvalidDeadline();
    error DeadlineTooFar();
    error EmptyCid();
    error DealNotFound(uint256 id);
    error WrongStatus(uint256 id, Status current);
    error NotClient();
    error NotProvider();
    error NotParty();
    error DeadlinePassed();
    error DeadlineNotPassed();
    error ReviewPeriodNotOver();
    error ReviewPeriodOver();
    error NotArbiter();
    error ArbiterIsParty();
    error InvalidSplit();
    error ArbiterTimeoutNotReached();
    error NothingToWithdraw();

    // ───────────── Події ─────────────
    event DealCreated(
        uint256 indexed id,
        address indexed client,
        address indexed provider,
        uint256 amount,
        uint64 deliveryDeadline,
        bytes32 descriptionCid
    );
    event DealDelivered(uint256 indexed id, bytes32 deliveryCid);
    event DealReleased(uint256 indexed id, address indexed provider, uint256 amount);
    event DealRefunded(uint256 indexed id, address indexed client, uint256 amount);
    event DisputeOpened(uint256 indexed id, address indexed opener, bytes32 reasonCid);
    event DisputeResolved(uint256 indexed id, address indexed resolver, uint256 providerAmount, uint256 clientAmount);
    event Withdrawn(address indexed account, uint256 amount);

    /// @param token_ Платіжний токен ERC-20.
    /// @param registry_ Реєстр користувачів (цей контракт має отримати в ньому ESCROW_ROLE).
    /// @param admin Адміністратор (DEFAULT_ADMIN_ROLE і PAUSER_ROLE).
    /// @param reviewPeriod_ Період перевірки роботи замовником, секунди.
    /// @param arbiterTimeout_ Таймаут арбітра, секунди.
    constructor(IERC20 token_, IUserRegistry registry_, address admin, uint64 reviewPeriod_, uint64 arbiterTimeout_) {
        if (address(token_) == address(0) || address(registry_) == address(0) || admin == address(0)) {
            revert ZeroAddress();
        }
        if (reviewPeriod_ == 0 || arbiterTimeout_ == 0) revert InvalidParameters();
        token = token_;
        registry = registry_;
        reviewPeriod = reviewPeriod_;
        arbiterTimeout = arbiterTimeout_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
    }

    // ───────────── Основний сценарій ─────────────

    /// @notice Створити угоду й внести оплату. Потрібен попередній `approve` токена.
    /// @param provider Виконавець (має бути зареєстрований).
    /// @param amount Сума оплати.
    /// @param deliveryDeadline Крайній момент здачі роботи (unix-час).
    /// @param descriptionCid Дайджест CID опису завдання в IPFS.
    /// @return id Ідентифікатор угоди.
    function createDeal(address provider, uint128 amount, uint64 deliveryDeadline, bytes32 descriptionCid)
        external
        whenNotPaused
        nonReentrant
        returns (uint256 id)
    {
        if (!registry.isRegistered(msg.sender)) revert NotRegistered(msg.sender);
        if (!registry.isRegistered(provider)) revert NotRegistered(provider);
        if (provider == msg.sender) revert SelfDeal();
        if (amount == 0) revert ZeroAmount();
        if (deliveryDeadline <= block.timestamp) revert InvalidDeadline();
        if (deliveryDeadline > block.timestamp + MAX_DURATION) revert DeadlineTooFar();
        if (descriptionCid == bytes32(0)) revert EmptyCid();

        id = ++dealCount;
        Deal storage d = _deals[id];
        d.client = msg.sender;
        d.provider = provider;
        d.amount = amount;
        d.deliveryDeadline = deliveryDeadline;
        d.descriptionCid = descriptionCid;
        d.status = Status.Funded;
        _clientDeals[msg.sender].push(id);
        _providerDeals[provider].push(id);

        emit DealCreated(id, msg.sender, provider, amount, deliveryDeadline, descriptionCid);

        // Взаємодія з зовнішнім контрактом — в останню чергу.
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @notice Виконавець здає роботу не пізніше дедлайну.
    /// @param id Ідентифікатор угоди.
    /// @param deliveryCid Дайджест CID результату в IPFS.
    function markDelivered(uint256 id, bytes32 deliveryCid) external whenNotPaused {
        Deal storage d = _requireStatus(id, Status.Funded);
        if (msg.sender != d.provider) revert NotProvider();
        if (block.timestamp > d.deliveryDeadline) revert DeadlinePassed();
        if (deliveryCid == bytes32(0)) revert EmptyCid();

        d.status = Status.Delivered;
        d.deliveredAt = uint64(block.timestamp);
        d.deliveryCid = deliveryCid;
        emit DealDelivered(id, deliveryCid);
    }

    /// @notice Замовник підтверджує виконання — оплата зараховується виконавцю.
    function confirmDelivery(uint256 id) external whenNotPaused {
        Deal storage d = _requireStatus(id, Status.Delivered);
        if (msg.sender != d.client) revert NotClient();
        _release(id, d);
    }

    /// @notice Якщо замовник мовчить довше за період перевірки, будь-хто може зарахувати оплату виконавцю.
    function releaseAfterReview(uint256 id) external whenNotPaused {
        Deal storage d = _requireStatus(id, Status.Delivered);
        if (block.timestamp <= uint256(d.deliveredAt) + reviewPeriod) revert ReviewPeriodNotOver();
        _release(id, d);
    }

    /// @notice Замовник повертає кошти, якщо виконавець не здав роботу до дедлайну.
    function refundExpired(uint256 id) external whenNotPaused {
        Deal storage d = _requireStatus(id, Status.Funded);
        if (msg.sender != d.client) revert NotClient();
        if (block.timestamp <= d.deliveryDeadline) revert DeadlineNotPassed();

        uint256 amount = d.amount;
        d.status = Status.Refunded;
        pendingWithdrawals[msg.sender] += amount;
        emit DealRefunded(id, msg.sender, amount);
    }

    // ───────────── Спори ─────────────

    /// @notice Сторона угоди відкриває спір: під час роботи або в період перевірки.
    /// @param id Ідентифікатор угоди.
    /// @param reasonCid Дайджест CID з обґрунтуванням (зберігається лише в події).
    function openDispute(uint256 id, bytes32 reasonCid) external whenNotPaused {
        Deal storage d = _deals[id];
        Status s = d.status;
        if (s == Status.None) revert DealNotFound(id);
        if (msg.sender != d.client && msg.sender != d.provider) revert NotParty();
        if (s == Status.Delivered) {
            if (block.timestamp > uint256(d.deliveredAt) + reviewPeriod) revert ReviewPeriodOver();
        } else if (s != Status.Funded) {
            revert WrongStatus(id, s);
        }
        if (reasonCid == bytes32(0)) revert EmptyCid();

        d.status = Status.Disputed;
        d.disputeOpenedAt = uint64(block.timestamp);
        emit DisputeOpened(id, msg.sender, reasonCid);
    }

    /// @notice Арбітр розподіляє кошти між сторонами.
    /// @param id Ідентифікатор угоди.
    /// @param providerAmount Скільки отримує виконавець; решта повертається замовнику.
    function resolveDispute(uint256 id, uint128 providerAmount) external whenNotPaused {
        if (!registry.isArbiter(msg.sender)) revert NotArbiter();
        Deal storage d = _requireStatus(id, Status.Disputed);
        if (msg.sender == d.client || msg.sender == d.provider) revert ArbiterIsParty();
        if (providerAmount > d.amount) revert InvalidSplit();
        _settle(id, d, providerAmount, msg.sender);
    }

    /// @notice Якщо арбітр не відповів за `arbiterTimeout`, будь-хто може закрити спір 50/50.
    function resolveByTimeout(uint256 id) external whenNotPaused {
        Deal storage d = _requireStatus(id, Status.Disputed);
        if (block.timestamp <= uint256(d.disputeOpenedAt) + arbiterTimeout) revert ArbiterTimeoutNotReached();
        _settle(id, d, d.amount / 2, address(0));
    }

    // ───────────── Виплати ─────────────

    /// @notice Забрати всі зараховані кошти окремою транзакцією.
    function withdraw() external whenNotPaused nonReentrant {
        uint256 amount = pendingWithdrawals[msg.sender];
        if (amount == 0) revert NothingToWithdraw();
        pendingWithdrawals[msg.sender] = 0; // спочатку зміна стану
        emit Withdrawn(msg.sender, amount);
        token.safeTransfer(msg.sender, amount); // і лише потім зовнішній виклик
    }

    // ───────────── Аварійна зупинка ─────────────

    /// @notice Призупинити всі функції, що змінюють стан.
    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    /// @notice Відновити роботу.
    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    // ───────────── Читання (частинами) ─────────────

    /// @notice Дані однієї угоди.
    function getDeal(uint256 id) external view returns (Deal memory) {
        Deal memory d = _deals[id];
        if (d.status == Status.None) revert DealNotFound(id);
        return d;
    }

    function clientDealCount(address user) external view returns (uint256) {
        return _clientDeals[user].length;
    }

    function providerDealCount(address user) external view returns (uint256) {
        return _providerDeals[user].length;
    }

    /// @notice Сторінка угод, де `user` — замовник.
    function getClientDeals(address user, uint256 offset, uint256 limit) external view returns (DealView[] memory) {
        return _page(_clientDeals[user], offset, limit);
    }

    /// @notice Сторінка угод, де `user` — виконавець.
    function getProviderDeals(address user, uint256 offset, uint256 limit) external view returns (DealView[] memory) {
        return _page(_providerDeals[user], offset, limit);
    }

    /// @notice Сторінка всіх угод (offset рахується з 0; перша угода має id = 1).
    function getDealsPage(uint256 offset, uint256 limit) external view returns (DealView[] memory page) {
        uint256 total = dealCount;
        if (limit > MAX_PAGE_SIZE) limit = MAX_PAGE_SIZE;
        if (offset >= total) return new DealView[](0);
        uint256 end = offset + limit;
        if (end > total) end = total;

        page = new DealView[](end - offset);
        for (uint256 i = offset; i < end; ++i) {
            uint256 id = i + 1;
            page[i - offset] = DealView({id: id, deal: _deals[id]});
        }
    }

    // ───────────── Внутрішні функції ─────────────

    function _requireStatus(uint256 id, Status expected) private view returns (Deal storage d) {
        d = _deals[id];
        Status current = d.status;
        if (current == Status.None) revert DealNotFound(id);
        if (current != expected) revert WrongStatus(id, current);
    }

    function _release(uint256 id, Deal storage d) private {
        address client = d.client;
        address provider = d.provider;
        uint256 amount = d.amount;

        d.status = Status.Released;
        pendingWithdrawals[provider] += amount;
        emit DealReleased(id, provider, amount);

        registry.recordCompleted(client, provider);
    }

    function _settle(uint256 id, Deal storage d, uint128 providerAmount, address resolver) private {
        uint128 clientAmount = d.amount - providerAmount;
        address client = d.client;
        address provider = d.provider;

        d.status = Status.Resolved;
        if (providerAmount > 0) pendingWithdrawals[provider] += providerAmount;
        if (clientAmount > 0) pendingWithdrawals[client] += clientAmount;

        // Репутація змінюється лише за рішенням арбітра; таймаут і рівний розподіл — нічия.
        address winner;
        if (resolver != address(0)) {
            if (providerAmount > clientAmount) winner = provider;
            else if (clientAmount > providerAmount) winner = client;
        }

        emit DisputeResolved(id, resolver, providerAmount, clientAmount);
        registry.recordDispute(client, provider, winner);
    }

    function _page(uint256[] storage ids, uint256 offset, uint256 limit) private view returns (DealView[] memory page) {
        uint256 total = ids.length;
        if (limit > MAX_PAGE_SIZE) limit = MAX_PAGE_SIZE;
        if (offset >= total) return new DealView[](0);
        uint256 end = offset + limit;
        if (end > total) end = total;

        page = new DealView[](end - offset);
        for (uint256 i = offset; i < end; ++i) {
            uint256 id = ids[i];
            page[i - offset] = DealView({id: id, deal: _deals[id]});
        }
    }
}
