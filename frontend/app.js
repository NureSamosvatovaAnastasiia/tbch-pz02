/* global ethers */
const cfg = window.APP_CONFIG;
const $ = (id) => document.getElementById(id);
const STATUS = ["—", "Очікує виконання", "Здано, іде перевірка", "Оплачено виконавцю", "Спір", "Спір вирішено", "Кошти повернуто"];
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

let provider, signer, account, token, registry, escrow, iface;
let chainNow = 0, reviewPeriod = 0, arbiterTimeout = 0, isArbiter = false, refreshTimer;


const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const fmt = (v) => Number(ethers.formatUnits(v, 18)).toLocaleString("uk-UA", { maximumFractionDigits: 4 });
const fmtTime = (t) => (Number(t) ? new Date(Number(t) * 1000).toLocaleString("uk-UA") : "—");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const sameAddr = (a, b) => a.toLowerCase() === b.toLowerCase();

function b58decode(s) {
  let n = 0n;
  for (const c of s) { const i = B58.indexOf(c); if (i < 0) throw new Error("Некоректний CID"); n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = "0" + hex;
  const bytes = n === 0n ? [] : hex.match(/../g).map((h) => parseInt(h, 16));
  let zeros = 0; for (const c of s) { if (c === "1") zeros++; else break; }
  return Uint8Array.from([...new Array(zeros).fill(0), ...bytes]);
}
function b58encode(bytes) {
  let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b);
  let s = ""; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = "1" + s; else break; }
  return s;
}
function cidToBytes32(input) {
  const text = (input || "").trim();
  if (!text) throw new Error("Введіть IPFS CID або текст.");
  if (/^Qm[1-9A-HJ-NP-Za-km-z]{44}$/.test(text)) return ethers.hexlify(b58decode(text).slice(2));
  return ethers.sha256(ethers.toUtf8Bytes(text)); // не CID — зберігаємо SHA-256 тексту
}
const bytes32ToCid = (hex) => b58encode(ethers.getBytes("0x1220" + hex.slice(2)));
const cidLink = (hex) => { const c = bytes32ToCid(hex); return `<a href="https://ipfs.io/ipfs/${c}" target="_blank" rel="noopener"><code>${c.slice(0, 10)}…</code></a>`; };


const MSG = {
  NotRegistered: (a) => `Адреса ${short(a[0])} не зареєстрована в реєстрі користувачів.`,
  SelfDeal: () => "Не можна укласти угоду із самим собою.",
  ZeroAmount: () => "Сума має бути більшою за нуль.",
  InvalidDeadline: () => "Строк виконання має бути в майбутньому.",
  DeadlineTooFar: () => "Строк виконання не може перевищувати 365 днів.",
  EmptyCid: () => "Потрібен непорожній CID (опис / результат / підстава).",
  DealNotFound: (a) => `Угоди №${a[0]} не існує.`,
  WrongStatus: (a) => `Ця дія недоступна: угода зараз у стані «${STATUS[Number(a[1])]}».`,
  NotClient: () => "Цю дію може виконати лише замовник.",
  NotProvider: () => "Цю дію може виконати лише виконавець.",
  NotParty: () => "Лише замовник або виконавець можуть відкрити спір.",
  DeadlinePassed: () => "Дедлайн уже минув — здати роботу неможливо.",
  DeadlineNotPassed: () => "Дедлайн ще не минув — повернення коштів поки неможливе.",
  ReviewPeriodNotOver: () => "Період перевірки ще триває.",
  ReviewPeriodOver: () => "Період перевірки закінчився — спір відкрити вже не можна.",
  NotArbiter: () => "Лише арбітр може винести рішення.",
  ArbiterIsParty: () => "Арбітр не може вирішувати спір, у якому бере участь.",
  InvalidSplit: () => "Сума виконавцю більша за депозит угоди.",
  ArbiterTimeoutNotReached: () => "Арбітр ще має час на рішення — таймаут не минув.",
  NothingToWithdraw: () => "На вашому рахунку в ескроу немає коштів для виведення.",
  AlreadyRegistered: () => "Ви вже зареєстровані.",
  EmptyName: () => "Введіть ім'я.",
  NameTooLong: () => "Ім'я задовге (максимум 32 байти).",
  ClaimTooSoon: (a) => `Кран видає токени раз на добу. Наступного разу: ${fmtTime(a[0])}.`,
  EnforcedPause: () => "Контракт призупинено адміністратором.",
  ReentrancyGuardReentrantCall: () => "Повторний вхід заблоковано.",
  AccessControlUnauthorizedAccount: () => "У вас немає потрібної ролі для цієї дії.",
  ERC20InsufficientBalance: () => "Недостатньо токенів EPT на балансі.",
  ERC20InsufficientAllowance: () => "Не вистачає дозволу (approve) на списання токенів.",
  OwnableUnauthorizedAccount: () => "Ця дія доступна лише власнику контракту.",
};
function explainError(e) {
  if (e?.code === "ACTION_REJECTED" || e?.info?.error?.code === 4001) return "Ви скасували дію в MetaMask.";
  let name = e?.revert?.name, args = e?.revert?.args;
  if (!name) {
    const data = e?.data || e?.error?.data || e?.info?.error?.data;
    try { const p = iface.parseError(data); name = p?.name; args = p?.args; } catch { /* не наш формат */ }
  }
  if (name && MSG[name]) return MSG[name](args || []);
  if (name) return `Контракт відхилив транзакцію (${name}).`;
  if (e?.code === "INSUFFICIENT_FUNDS") return "Недостатньо ETH для оплати газу. Отримайте тестовий ETH у крані Sepolia.";
  return e?.shortMessage || e?.reason || e?.message || "Невідома помилка.";
}


function txRow(label) {
  const box = $("txLog");
  if (box.classList.contains("muted")) { box.textContent = ""; box.classList.remove("muted"); }
  const el = document.createElement("div");
  el.className = "tx pending";
  el.innerHTML = `<b>${esc(label)}</b>: <span class="st">очікує підпису в MetaMask…</span>`;
  box.prepend(el);
  return el;
}
const setTx = (el, cls, html) => { el.className = `tx ${cls}`; el.querySelector(".st").innerHTML = html; };
const txLink = (h) => (cfg.explorer ? ` <a href="${cfg.explorer}/tx/${h}" target="_blank" rel="noopener">${short(h)}</a>` : ` <code>${short(h)}</code>`);

async function sendTx(label, fn) {
  const el = txRow(label);
  try {
    const tx = await fn();
    setTx(el, "pending", `очікує підтвердження…${txLink(tx.hash)}`);
    await tx.wait();
    setTx(el, "ok", `підтверджено ${txLink(tx.hash)}`);
    await refreshAll();
    return true;
  } catch (e) {
    setTx(el, "err", `помилка — ${esc(explainError(e))}`);
    return false;
  }
}
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { const el = txRow("Дія"); setTx(el, "err", `помилка — ${esc(explainError(e))}`); } };


async function ensureNetwork() {
  const want = "0x" + cfg.chainId.toString(16);
  const have = await window.ethereum.request({ method: "eth_chainId" });
  if (have.toLowerCase() === want) return true;
  try {
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: want }] });
  } catch (e) {
    if (e.code !== 4902) throw e;
    await window.ethereum.request({ method: "wallet_addEthereumChain", params: [{
      chainId: want, chainName: cfg.chainName, rpcUrls: [cfg.rpcUrl],
      nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, blockExplorerUrls: cfg.explorer ? [cfg.explorer] : [],
    }] });
  }
  return (await window.ethereum.request({ method: "eth_chainId" })).toLowerCase() === want;
}

async function checkNetworkUI() {
  const have = await window.ethereum.request({ method: "eth_chainId" });
  const ok = parseInt(have, 16) === cfg.chainId;
  $("netWarn").classList.toggle("hidden", ok);
  $("netWant").textContent = `${cfg.chainName} (chainId ${cfg.chainId})`;
  $("netBadge").textContent = ok ? cfg.chainName : `❌ chainId ${parseInt(have, 16)}`;
  return ok;
}

async function connect() {
  if (!window.ethereum) throw new Error("MetaMask не знайдено. Встановіть розширення з metamask.io.");
  if (/^0x0{40}$/.test(cfg.escrow)) throw new Error("Контракти ще не розгорнуто: запустіть scripts/deploy.js.");
  await window.ethereum.request({ method: "eth_requestAccounts" });
  if (!(await ensureNetwork())) { await checkNetworkUI(); return; }
  await checkNetworkUI();

  provider = new ethers.BrowserProvider(window.ethereum);
  signer = await provider.getSigner();
  account = await signer.getAddress();
  token = new ethers.Contract(cfg.token, window.ABIS.token, signer);
  registry = new ethers.Contract(cfg.registry, window.ABIS.registry, signer);
  escrow = new ethers.Contract(cfg.escrow, window.ABIS.escrow, signer);
  iface = escrow.interface;
  [reviewPeriod, arbiterTimeout] = (await Promise.all([escrow.reviewPeriod(), escrow.arbiterTimeout()])).map(Number);

  $("accBadge").textContent = short(account);
  $("accBadge").classList.remove("hidden");
  $("btnConnect").classList.add("hidden");
  $("app").classList.remove("hidden");

  
  provider.on({ address: cfg.escrow }, (log) => {
    try {
      const ev = escrow.interface.parseLog(log);
      if (ev) { logEvent(ev, log); scheduleRefresh(); }
    } catch { /* чужа подія */ }
  });
  provider.on({ address: cfg.registry }, () => scheduleRefresh());
  await refreshAll();
}


const scheduleRefresh = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => refreshAll().catch(console.error), 400); };

async function refreshAll() {
  chainNow = (await provider.getBlock("latest")).timestamp;
  const pauserRole = await escrow.PAUSER_ROLE();
  const [bal, pending, reg, arb, pauser, paused] = await Promise.all([
    token.balanceOf(account), escrow.pendingWithdrawals(account), registry.isRegistered(account),
    registry.isArbiter(account), escrow.hasRole(pauserRole, account), escrow.paused(),
  ]);
  isArbiter = arb;
  $("balance").textContent = fmt(bal);
  $("pending").textContent = fmt(pending);
  $("btnWithdraw").disabled = pending === 0n;
  $("pausedBanner").classList.toggle("hidden", !paused);
  $("roleBadges").innerHTML = (arb ? '<span class="badge">арбітр</span> ' : "") + (pauser ? '<span class="badge">адмін</span>' : "");
  $("arbiterCard").classList.toggle("hidden", !arb);
  $("adminCard").classList.toggle("hidden", !pauser);
  $("btnPause").disabled = paused; $("btnUnpause").disabled = !paused;
  $("createCard").classList.toggle("hidden", !reg);

  if (reg) {
    const p = await registry.getProfile(account);
    $("registerBox").classList.add("hidden");
    $("profileBox").innerHTML = `<p><b>${esc(p.name)}</b> <span class="badge">репутація: ${p.score}</span></p>
      <p class="muted">Завершених угод: ${p.completedDeals} · виграно спорів: ${p.disputesWon} · програно: ${p.disputesLost}</p>`;
  } else {
    $("registerBox").classList.remove("hidden");
    $("profileBox").innerHTML = '<p class="muted">Ви ще не зареєстровані. Без реєстрації не можна брати участь в угодах.</p>';
  }
  await Promise.all([renderDeals(reg), renderDisputes(), renderUsers()]);
}

async function renderDeals(registered) {
  if (!registered) { $("deals").textContent = "Зареєструйтеся, щоб бачити угоди."; return; }
  const [cc, pc] = (await Promise.all([escrow.clientDealCount(account), escrow.providerDealCount(account)])).map(Number);
  const [asClient, asProvider] = await Promise.all([
    escrow.getClientDeals(account, Math.max(0, cc - 20), 20),
    escrow.getProviderDeals(account, Math.max(0, pc - 20), 20),
  ]);
  const all = [...asClient, ...asProvider].sort((a, b) => Number(b.id - a.id));
  $("deals").innerHTML = all.length ? all.map((dv) => dealCard(dv)).join("") : "У вас ще немає угод.";
}

async function renderDisputes() {
  if (!isArbiter) return;
  const total = Number(await escrow.dealCount());
  const page = await escrow.getDealsPage(Math.max(0, total - 50), 50);
  const open = page.filter((dv) => Number(dv.deal.status) === 4);
  $("disputes").innerHTML = open.length ? open.map((dv) => dealCard(dv)).join("") : "Відкритих спорів немає.";
}

async function renderUsers() {
  const page = await registry.getUsersPage(0, 50);
  $("users").innerHTML = `<table><tr><th>Ім'я</th><th>Адреса</th><th>Репутація</th><th>Угод</th><th>Виграно / програно</th></tr>${
    page.map((u) => `<tr><td>${esc(u.profile.name)}</td><td><code>${u.user}</code></td><td>${u.profile.score}</td><td>${u.profile.completedDeals}</td><td>${u.profile.disputesWon} / ${u.profile.disputesLost}</td></tr>`).join("")
  }</table>`;
}

function actionsFor(d, id) {
  const isClient = sameAddr(d.client, account), isProv = sameAddr(d.provider, account);
  const st = Number(d.status), deadline = Number(d.deliveryDeadline), reviewEnd = Number(d.deliveredAt) + reviewPeriod;
  const acts = [];
  if (st === 1) {
    if (isProv && chainNow <= deadline) acts.push(["deliver", "Здати роботу", "cid"]);
    if (isClient && chainNow > deadline) acts.push(["refund", "Повернути кошти"]);
  }
  if (st === 2) {
    if (isClient) acts.push(["confirm", "Підтвердити виконання"]);
    if (chainNow > reviewEnd) acts.push(["release", "Розблокувати оплату"]);
  }
  if ((isClient || isProv) && (st === 1 || (st === 2 && chainNow <= reviewEnd))) acts.push(["dispute", "Відкрити спір", "cid"]);
  if (st === 4) {
    if (chainNow > Number(d.disputeOpenedAt) + arbiterTimeout) acts.push(["timeout", "Закрити за таймаутом (50/50)"]);
    if (isArbiter && !isClient && !isProv) acts.push(["resolve", "Винести рішення", "split"]);
  }
  return acts;
}

function dealCard(dv) {
  const d = dv.deal, id = dv.id.toString();
  const role = sameAddr(d.client, account) ? "ви — замовник" : sameAddr(d.provider, account) ? "ви — виконавець" : "арбітраж";
  const acts = actionsFor(d, id);
  const needCid = acts.some((a) => a[2] === "cid"), needSplit = acts.some((a) => a[2] === "split");
  return `<div class="deal">
    <div class="head"><b>Угода №${id}</b><span><span class="badge">${STATUS[Number(d.status)]}</span> <span class="badge">${role}</span></span></div>
    <div class="muted">Замовник: <code>${d.client}</code><br>Виконавець: <code>${d.provider}</code></div>
    <div>Сума: <b>${fmt(d.amount)} EPT</b> · Дедлайн: ${fmtTime(d.deliveryDeadline)}${Number(d.deliveredAt) ? ` · Здано: ${fmtTime(d.deliveredAt)}` : ""}</div>
    <div class="muted">Опис: ${cidLink(d.descriptionCid)}${d.deliveryCid !== ethers.ZeroHash ? ` · Результат: ${cidLink(d.deliveryCid)}` : ""}</div>
    ${acts.length ? `<div class="acts">
      ${needCid ? `<input id="cid-${id}" placeholder="IPFS CID або текст (результат / підстава спору)">` : ""}
      ${needSplit ? `<input id="split-${id}" type="number" min="0" step="any" placeholder="Скільки EPT отримає виконавець (з ${fmt(d.amount)})">` : ""}
      ${acts.map((a) => `<button data-act="${a[0]}" data-id="${id}" data-amount="${d.amount}">${a[1]}</button>`).join("")}
    </div>` : ""}
  </div>`;
}


const EVENT_TEXT = {
  DealCreated: (a) => `створено угоду №${a.id} на ${fmt(a.amount)} EPT`,
  DealDelivered: (a) => `угоду №${a.id}: роботу здано`,
  DealReleased: (a) => `угоду №${a.id}: оплату зараховано виконавцю (${fmt(a.amount)} EPT)`,
  DealRefunded: (a) => `угоду №${a.id}: кошти повернено замовнику`,
  DisputeOpened: (a) => `угоду №${a.id}: відкрито спір`,
  DisputeResolved: (a) => `угоду №${a.id}: спір вирішено (виконавцю ${fmt(a.providerAmount)}, замовнику ${fmt(a.clientAmount)})`,
  Withdrawn: (a) => `${short(a.account)} забрав ${fmt(a.amount)} EPT`,
  Paused: () => "контракт призупинено",
  Unpaused: () => "роботу контракту відновлено",
};
function logEvent(ev, log) {
  const box = $("eventLog");
  if (box.classList.contains("muted")) { box.textContent = ""; box.classList.remove("muted"); }
  const el = document.createElement("div");
  el.className = "tx";
  el.textContent = `блок ${log.blockNumber}: ${(EVENT_TEXT[ev.name] || (() => ev.name))(ev.args)}`;
  box.prepend(el);
}


const ACTIONS = {
  deliver: (id) => sendTx(`Здача роботи №${id}`, () => escrow.markDelivered(id, cidToBytes32($(`cid-${id}`).value))),
  confirm: (id) => sendTx(`Підтвердження №${id}`, () => escrow.confirmDelivery(id)),
  release: (id) => sendTx(`Розблокування оплати №${id}`, () => escrow.releaseAfterReview(id)),
  refund: (id) => sendTx(`Повернення коштів №${id}`, () => escrow.refundExpired(id)),
  dispute: (id) => sendTx(`Спір №${id}`, () => escrow.openDispute(id, cidToBytes32($(`cid-${id}`).value))),
  timeout: (id) => sendTx(`Закриття спору №${id} за таймаутом`, () => escrow.resolveByTimeout(id)),
  resolve: (id, amountAttr) => {
    const v = $(`split-${id}`).value;
    if (v === "") throw new Error("Вкажіть, скільки EPT отримає виконавець.");
    return sendTx(`Рішення арбітра №${id}`, () => escrow.resolveDispute(id, ethers.parseUnits(v, 18)));
  },
};

document.addEventListener("click", guard(async (e) => {
  const btn = e.target.closest("button[data-act]");
  if (btn) await ACTIONS[btn.dataset.act](btn.dataset.id, btn.dataset.amount);
}));

$("btnConnect").onclick = guard(connect);
$("btnSwitch").onclick = guard(async () => { await ensureNetwork(); location.reload(); });
$("btnClaim").onclick = guard(() => sendTx("Отримання EPT з крана", () => token.claim()));
$("btnWithdraw").onclick = guard(() => sendTx("Виведення коштів", () => escrow.withdraw()));
$("btnRegister").onclick = guard(() => sendTx("Реєстрація", () => registry.register($("regName").value.trim())));
$("btnPause").onclick = guard(() => sendTx("Пауза", () => escrow.pause()));
$("btnUnpause").onclick = guard(() => sendTx("Зняття паузи", () => escrow.unpause()));

$("btnCreate").onclick = guard(async () => {
  const providerAddr = $("cProvider").value.trim();
  if (!ethers.isAddress(providerAddr)) throw new Error("Некоректна адреса виконавця.");
  const amount = ethers.parseUnits($("cAmount").value || "0", 18);
  const minutes = Number($("cMinutes").value);
  if (!(minutes > 0)) throw new Error("Вкажіть строк виконання в хвилинах.");
  const cid = cidToBytes32($("cDesc").value);
  const deadline = chainNow + Math.round(minutes * 60);

  if ((await token.allowance(account, cfg.escrow)) < amount) {
    if (!(await sendTx("Дозвіл на списання EPT (approve)", () => token.approve(cfg.escrow, amount)))) return;
  }
  await sendTx("Створення угоди", () => escrow.createDeal(providerAddr, amount, deadline, cid));
});


if (window.ethereum) {
  window.ethereum.on?.("chainChanged", () => location.reload());
  window.ethereum.on?.("accountsChanged", () => location.reload());
  window.ethereum.request({ method: "eth_accounts" }).then(async (accs) => {
    if (accs.length && (await checkNetworkUI())) await guard(connect)();
  }).catch(() => {});
}
