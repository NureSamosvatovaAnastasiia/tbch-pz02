# EscrowPay — ескроу для оплати послуг (сценарій B)

Практичне заняття № 2. Три контракти на Solidity (Hardhat, Sepolia) і вебінтерфейс на MetaMask.

| Контракт | Призначення |
|---|---|
| `EscrowToken` | платіжний токен EPT (ERC-20, OpenZeppelin) з краном `claim()` |
| `UserRegistry` | реєстр користувачів із репутацією; ролі `DEFAULT_ADMIN`, `ARBITER`, `ESCROW` |
| `EscrowDeals` | угоди: депозит → здача → підтвердження / спір → рішення арбітра; пауза; виплати «pull» |

`EscrowDeals` викликає `EscrowToken` через `IERC20`, а `UserRegistry` — через `IUserRegistry`.

## Ролі
- **Замовник** (client) — зареєстрований користувач, вносить депозит, підтверджує роботу, може відкрити спір.
- **Виконавець** (provider) — зареєстрований користувач, здає роботу, може відкрити спір.
- **Арбітр** (`ARBITER_ROLE` у реєстрі) — розподіляє кошти у спорі; не може бути стороною угоди.
- **Адміністратор** (`DEFAULT_ADMIN_ROLE`, `PAUSER_ROLE`) — призначає ролі, ставить контракт на паузу.
- **Контракт угод** (`ESCROW_ROLE` у реєстрі) — єдиний, хто змінює репутацію.

## Діаграма станів угоди
```mermaid
stateDiagram-v2
    [*] --> Funded: createDeal (депозит)
    Funded --> Delivered: markDelivered (до дедлайну)
    Funded --> Refunded: refundExpired (після дедлайну)
    Funded --> Disputed: openDispute
    Delivered --> Released: confirmDelivery / releaseAfterReview
    Delivered --> Disputed: openDispute (у період перевірки)
    Disputed --> Resolved: resolveDispute (арбітр) / resolveByTimeout
    Released --> [*]
    Refunded --> [*]
    Resolved --> [*]
```
Кошти після `Released`, `Refunded`, `Resolved` зараховуються у `pendingWithdrawals`, отримувач забирає їх через `withdraw()`.

## Користувацькі сценарії
1. Користувач реєструється в реєстрі й отримує тестові EPT з крана.
2. Замовник створює угоду: вказує виконавця, суму, строк, опис (CID); токени переходять в ескроу.
3. Виконавець здає роботу до дедлайну (CID результату) → починається період перевірки.
4. Замовник підтверджує виконання → оплата зараховується виконавцю, зростає репутація обох.
5. Замовник мовчить довше за період перевірки → будь-хто розблоковує оплату виконавцю.
6. Виконавець не здав роботу до дедлайну → замовник повертає депозит.
7. Сторона відкриває спір → арбітр розподіляє суму; переможець отримує бонус до репутації, переможений — штраф.
8. Арбітр не відповів за таймаут → спір закривається 50/50 без зміни репутації.
9. Отримувач окремою транзакцією забирає свої кошти (`withdraw`).
10. Адміністратор у разі інциденту ставить контракт на паузу.

## Швидкий старт
```bash
npm install
cp .env.example .env            # заповніть для Sepolia
npx hardhat compile
npx hardhat test                # 56 тестів
npm run coverage                # покриття + перевірка порогу 90 %
npm run gas                     # звіт про газ; у файл: GAS_REPORT_FILE=gas-report.txt
npm run slither                 # потрібен: pip install slither-analyzer solc-select
```

### Локальне розгортання та інтерфейс
```bash
npx hardhat node                # термінал 1
npm run deploy:local            # термінал 2: пише frontend/config.js
npm run serve                   # http://localhost:8080
```
У MetaMask додайте мережу `http://127.0.0.1:8545` (chainId 31337) і імпортуйте 2–3 тестові ключі, які виводить `hardhat node`. Акаунт №0 — адміністратор та арбітр, тому замовником/виконавцем використовуйте акаунти №1 і №2.

### Sepolia
1. Отримайте тестовий ETH у крані Sepolia, ключ API Etherscan та RPC URL (Infura/Alchemy).
2. Заповніть `.env` (ключ лише тестового акаунта).
3. `npm run deploy:sepolia` — розгорне контракти, запише `deployments/sepolia.json`, `frontend/config.js` і верифікує код в Etherscan.
4. Закомітьте оновлений `frontend/config.js` — workflow `pages.yml` опублікує інтерфейс на GitHub Pages.

### Демонстрація від імені двох акаунтів
1. **Акаунт 1 (замовник):** «Підключити MetaMask» → зареєструватися → кран → створити угоду, вказавши адресу акаунта 2.
2. **Акаунт 2 (виконавець):** зареєструватися (до створення угоди!) → «Здати роботу».
3. **Акаунт 1:** «Підтвердити виконання».
4. **Акаунт 2:** «Забрати кошти з ескроу» — перевірте зростання репутації.
5. Для спору: арбітр (акаунт 0) бачить спір у «Панелі арбітра» й виносить рішення.

## Безпека
- Виплати «pull»: жодних розсилок у циклах; цикли є лише у функціях читання з обмеженням `MAX_PAGE_SIZE`.
- `withdraw()`: перевірки → зміна стану → зовнішній виклик + `nonReentrant`.
- `createDeal`: усі перевірки і зміни стану — до `safeTransferFrom`.
- Власні помилки замість рядків, події на кожну зміну стану, NatSpec.
- **Крок 4 (атака):** `contracts/vulnerable/VulnerableEscrow.sol` + `ReentrancyAttacker.sol` + `HookToken.sol`; тести `test/Reentrancy.test.js` показують успішну атаку на вразливу версію та відбиту — на `EscrowDeals`.
- Залежність від `block.timestamp` свідома: строки вимірюються годинами/добами, секундна похибка майнера не впливає на логіку.

## Додаткові завдання
1. **IPFS:** опис, результат і підстава спору зберігаються як 32-байтовий дайджест CID (`bytes32`); інтерфейс перетворює CIDv0 ⇄ `bytes32` і дає посилання на шлюз.
2. **CI/CD (GitHub Actions):** `ci.yml` — тести, покриття (поріг 90 %), звіт про газ, Slither; `pages.yml` — публікація інтерфейсу на GitHub Pages.

## Структура
```
contracts/            EscrowToken, UserRegistry, EscrowDeals, interfaces/, mocks/, vulnerable/
test/                 helpers + 4 набори тестів
scripts/              deploy.js, check-coverage.js
frontend/             index.html, app.js, abi.js, style.css, config.js
.github/workflows/    ci.yml, pages.yml
```
