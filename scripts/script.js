/* ============================================================
   Dagin Bank — липовый банковский терминал
   Касса (ПК) <-> Терминал (телефон) через PeerJS (WebRTC).
   Адрес кассы в сети = "dagin-<код кассы>-<код терминала>".
   Все счета и баланс хранятся на кассе (localStorage ПК),
   терминал только показывает экраны и принимает код (PIN).
   ============================================================ */

const PEER_PREFIX = "dagin-";
const RESULT_SHOW_MS = 5000;      // сколько терминал показывает результат
const RETRY_MS = 3000;            // пауза перед повторным подключением терминала
const MAX_PIN_ATTEMPTS = 3;       // попыток ввода кода до блокировки карты
const DB_KEY = "dagin_db";

const RESULTS = {
    success:    { ok: true,  icon: "✅", text: "Оплата прошла успешно" },
    no_funds:   { ok: false, icon: "❌", text: "Недостаточно средств" },
    card_error: { ok: false, icon: "❌", text: "Ошибка чтения карты" },
    blocked:    { ok: false, icon: "🔒", text: "Карта заблокирована" }
};

const screen = document.getElementById("picking");
const windowEl = document.querySelector(".window");

/* ---------- маленькие помощники для отрисовки ---------- */
function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
}
function button(text, cls, onClick) {
    const b = el("button", "pick " + (cls || ""), text);
    b.addEventListener("click", onClick);
    return b;
}
function input(placeholder, extra) {
    const i = el("input", "input");
    i.type = "text";
    i.placeholder = placeholder;
    if (extra) Object.assign(i, extra);
    return i;
}
function onEnter(node, fn) {
    node.addEventListener("keydown", (e) => { if (e.key === "Enter") fn(); });
}
function show(...nodes) {
    windowEl.classList.remove("wide");
    screen.replaceChildren(...nodes);
}
function showWide(...nodes) {
    windowEl.classList.add("wide");
    screen.replaceChildren(...nodes);
}
function randomCode() {
    return String(Math.floor(1000 + Math.random() * 9000));
}
/* Деньги хранятся в копейках (целые числа), чтобы не было ошибок округления */
function formatMoney(cents) {
    return (cents / 100).toLocaleString("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " ₽";
}
function parseAmount(str) {
    const s = String(str).trim().replace(/\s/g, "").replace(",", ".");
    if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
    const cents = Math.round(parseFloat(s) * 100);
    return cents > 0 && cents <= 999999999 ? cents : null;
}
function formatCard(num) {
    return num.replace(/(\d{4})(?=\d)/g, "$1 ");
}
function maskCard(num) {
    return "•••• " + num.slice(-4);
}
function store(key, value) {
    try { localStorage.setItem(key, value); } catch (e) {}
}
function load(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
}

/* ============================================================
   БАЗА АККАУНТОВ (живёт на кассе)
   db = { admin: {login, password} | null,
          accounts: [{id, name, card, pin, balance, blocked, attempts, history[]}] }
   ============================================================ */
function loadDb() {
    try {
        const d = JSON.parse(load(DB_KEY));
        if (d && Array.isArray(d.accounts)) return d;
    } catch (e) {}
    return { admin: null, accounts: [] };
}
let db = loadDb();
function saveDb() {
    store(DB_KEY, JSON.stringify(db));
}
function findByCard(card) {
    return db.accounts.find((a) => a.card === card);
}
function findById(id) {
    return db.accounts.find((a) => a.id === id);
}
function newCardNumber() {
    let n;
    do {
        n = "4" + Array.from({ length: 15 }, () => Math.floor(Math.random() * 10)).join("");
    } while (findByCard(n));
    return n;
}
function addHistory(acc, type, amount, note) {
    acc.history.unshift({
        time: new Date().toLocaleString("ru-RU"),
        type, amount, note: note || ""
    });
    acc.history = acc.history.slice(0, 50);
}

/* ============================================================
   ВЫБОР УСТРОЙСТВА
   ============================================================ */
function renderPicking() {
    show(
        el("h3", "", "Какое устройство вы используете?"),
        button("💻Касса", "", startKassa),
        el("p"),
        button("📱Терминал", "", startTerminal)
    );
}

/* ============================================================
   КАССА (ПК): соединение
   ============================================================ */
let kassaPeer = null;
let kassaConn = null;         // соединение с терминалом
let kassaCodes = null;        // { kassa, terminal }
let kassaView = "";           // какой экран сейчас открыт
let currentPayment = null;    // { id, amount, method, stage, accId }
let adminLoggedIn = false;

function startKassa() {
    kassaCodes = {
        kassa: load("dagin_kassa_code") || randomCode(),
        terminal: load("dagin_terminal_code") || randomCode()
    };
    openKassaPeer();
}

function openKassaPeer() {
    store("dagin_kassa_code", kassaCodes.kassa);
    store("dagin_terminal_code", kassaCodes.terminal);
    renderKassaHome("Подключение к сети…");

    if (typeof Peer === "undefined") {
        renderKassaHome("Не удалось загрузить PeerJS. Проверьте интернет.");
        return;
    }

    kassaPeer = new Peer(PEER_PREFIX + kassaCodes.kassa + "-" + kassaCodes.terminal);

    kassaPeer.on("open", () => { if (kassaView === "home") renderKassaHome(); });

    kassaPeer.on("error", (err) => {
        if (err.type === "unavailable-id") {
            // такой код уже занят — генерируем новые
            kassaPeer.destroy();
            kassaCodes = { kassa: randomCode(), terminal: randomCode() };
            openKassaPeer();
        } else if (kassaView === "home") {
            renderKassaHome("Ошибка связи: " + err.type);
        }
    });

    kassaPeer.on("connection", (conn) => {
        // новый терминал заменяет старый
        if (kassaConn && kassaConn.open) kassaConn.close();
        kassaConn = conn;

        conn.on("data", onKassaMessage);
        conn.on("open", () => { if (kassaView === "home") renderKassaHome(); });
        conn.on("close", () => {
            if (kassaConn !== conn) return;
            kassaConn = null;
            if (currentPayment && currentPayment.method === "card") {
                currentPayment = null;
                renderKassaHome("Терминал отключился, оплата картой отменена");
            } else if (kassaView === "home") {
                renderKassaHome();
            }
        });
    });
}

function kassaConnected() {
    return !!(kassaConn && kassaConn.open);
}
function kassaSend(msg) {
    if (kassaConnected()) kassaConn.send(msg);
}

/* Сообщения от терминала */
function onKassaMessage(msg) {
    if (!msg) return;
    if (msg.type === "hello") {
        if (kassaView === "home") renderKassaHome();
        return;
    }
    if (msg.type === "pin" && currentPayment && currentPayment.stage === "pin" && msg.id === currentPayment.id) {
        checkPin(String(msg.pin));
    }
}

/* ============================================================
   КАССА: главный экран
   ============================================================ */
function renderKassaHome(statusText) {
    kassaView = "home";
    const codes = el("div", "codes");
    [["Код кассы", kassaCodes.kassa], ["Код терминала", kassaCodes.terminal]].forEach(([label, value]) => {
        const box = el("div", "code-box");
        box.append(el("div", "code-label", label), el("div", "code-value", value));
        codes.append(box);
    });
    const connected = kassaConnected();
    show(
        el("h3", "", "Касса"),
        codes,
        statusText
            ? el("p", "status", statusText)
            : el("p", connected ? "status ok-text" : "status", connected ? "📱 Терминал подключён" : "Ожидание терминала…"),
        button("Принять оплату", "", () => renderKassaAmount()),
        button("Админ-панель", "btn-ghost", openAdmin)
    );
}

/* ============================================================
   КАССА: оплата — сумма и способ
   ============================================================ */
function renderKassaAmount(error, preset) {
    kassaView = "amount";
    const moneyInput = input("Введите сумму", { inputMode: "decimal" });
    moneyInput.style.textAlign = "right";
    if (preset) moneyInput.value = preset;

    const go = (method) => {
        const amount = parseAmount(moneyInput.value);
        if (amount === null) return renderKassaAmount("Введите корректную сумму", moneyInput.value);
        if (method === "card" && !kassaConnected()) {
            return renderKassaAmount("Для оплаты картой подключите терминал", moneyInput.value);
        }
        startPayment(method, amount);
    };
    onEnter(moneyInput, () => go("cash"));

    show(
        el("h3", "", "Оплата"),
        moneyInput,
        error ? el("p", "status err-text", error) : el("p"),
        button("💵 Наличные", "", () => go("cash")),
        button("💳 Карта", "", () => go("card")),
        button("Назад", "btn-ghost", () => renderKassaHome())
    );
    moneyInput.focus();
}

function startPayment(method, amount) {
    currentPayment = { id: Date.now(), amount, method, stage: method, accId: null };
    kassaSend({ type: "pay", id: currentPayment.id, amount, method });
    if (method === "cash") renderKassaCash();
    else renderKassaCardNumber();
}

function cancelPayment() {
    kassaSend({ type: "cancel", id: currentPayment ? currentPayment.id : 0 });
    currentPayment = null;
    renderKassaAmount();
}

function finishPayment(status, extra) {
    const p = currentPayment;
    currentPayment = null;
    kassaSend({ type: "result", id: p.id, status, change: extra && extra.change });
    renderKassaResult(status, p, extra || {});
}

/* ---------- наличные ---------- */
function renderKassaCash() {
    kassaView = "cash";
    const { amount } = currentPayment;
    const receivedInput = input("Получено наличными", { inputMode: "decimal" });
    receivedInput.style.textAlign = "right";
    const info = el("p", "status", "Введите, сколько дал клиент");
    const confirm = button("Подтвердить", "btn-ok", () => {
        const received = parseAmount(receivedInput.value);
        if (received === null || received < amount) return;
        finishPayment("success", { change: received - amount, received });
    });
    confirm.disabled = true;

    const update = () => {
        const received = parseAmount(receivedInput.value);
        if (received === null) {
            info.className = "status";
            info.textContent = receivedInput.value.trim() ? "Введите корректную сумму" : "Введите, сколько дал клиент";
            confirm.disabled = true;
        } else if (received < amount) {
            info.className = "status err-text";
            info.textContent = "Не хватает: " + formatMoney(amount - received);
            confirm.disabled = true;
        } else {
            info.className = "status ok-text";
            info.textContent = "Сдача: " + formatMoney(received - amount);
            confirm.disabled = false;
        }
    };
    receivedInput.addEventListener("input", update);
    onEnter(receivedInput, () => { if (!confirm.disabled) confirm.click(); });

    show(
        el("h3", "", "Наличные"),
        el("div", "amount", formatMoney(amount)),
        el("p"),
        receivedInput,
        info,
        confirm,
        button("Отмена", "btn-ghost", cancelPayment)
    );
    receivedInput.focus();
}

/* ---------- карта ---------- */
function renderKassaCardNumber(error) {
    kassaView = "card";
    const { amount } = currentPayment;
    const cardInput = input("Номер карты", { inputMode: "numeric", maxLength: 19 });
    cardInput.classList.add("long");
    cardInput.addEventListener("input", () => {
        cardInput.value = formatCard(cardInput.value.replace(/\D/g, "").slice(0, 16));
    });

    const check = () => {
        const num = cardInput.value.replace(/\D/g, "");
        if (num.length !== 16) return renderKassaCardNumber("Номер карты — 16 цифр");
        checkCard(num);
    };
    onEnter(cardInput, check);

    show(
        el("h3", "", "Оплата картой"),
        el("div", "amount", formatMoney(amount)),
        el("p"),
        cardInput,
        error ? el("p", "status err-text", error) : el("p"),
        button("Проверить", "", check),
        button("Отмена", "btn-ghost", cancelPayment)
    );
    cardInput.focus();
}

/* Проверка карты и денег — решает сам код */
function checkCard(num) {
    const acc = findByCard(num);
    if (!acc) return finishPayment("card_error");
    if (acc.blocked) return finishPayment("blocked", { card: acc });
    if (acc.balance < currentPayment.amount) return finishPayment("no_funds", { card: acc });

    // деньги есть — просим клиента ввести код на терминале
    currentPayment.stage = "pin";
    currentPayment.accId = acc.id;
    kassaSend({ type: "pin_request", id: currentPayment.id });
    renderKassaWaitPin();
}

function renderKassaWaitPin(note) {
    kassaView = "pin";
    const acc = findById(currentPayment.accId);
    show(
        el("h3", "", "Оплата картой"),
        el("div", "amount", formatMoney(currentPayment.amount)),
        el("p", "status", acc.name + " " + maskCard(acc.card)),
        el("div", "spinner"),
        note ? el("p", "status err-text", note) : el("p", "status", "Ожидание ввода кода на терминале…"),
        button("Отмена", "btn-ghost", cancelPayment)
    );
}

/* Код пришёл с терминала */
function checkPin(pin) {
    const acc = findById(currentPayment.accId);
    if (!acc) return finishPayment("card_error");

    if (pin === acc.pin) {
        if (acc.balance < currentPayment.amount) return finishPayment("no_funds", { card: acc });
        acc.balance -= currentPayment.amount;
        acc.attempts = 0;
        addHistory(acc, "payment", -currentPayment.amount, "Оплата картой");
        saveDb();
        return finishPayment("success", { card: acc });
    }

    acc.attempts = (acc.attempts || 0) + 1;
    if (acc.attempts >= MAX_PIN_ATTEMPTS) {
        acc.blocked = true;
        addHistory(acc, "block", 0, "Заблокирована: неверный код");
        saveDb();
        return finishPayment("blocked", { card: acc });
    }
    saveDb();
    const left = MAX_PIN_ATTEMPTS - acc.attempts;
    kassaSend({ type: "pin_request", id: currentPayment.id, error: "Неверный код", left });
    renderKassaWaitPin("Неверный код. Осталось попыток: " + left);
}

/* ---------- результат ---------- */
function renderKassaResult(status, payment, extra) {
    kassaView = "result";
    const r = RESULTS[status];
    const nodes = [
        el("div", "big-icon", r.icon),
        el("h3", r.ok ? "ok-text" : "err-text", r.text),
        el("div", "amount", formatMoney(payment.amount))
    ];
    if (extra.card) nodes.push(el("p", "status", extra.card.name + " " + maskCard(extra.card.card)));
    if (status === "success" && payment.method === "cash") {
        nodes.push(el("p", "status", "Получено: " + formatMoney(extra.received)));
        nodes.push(el("p", "status ok-text", "Сдача: " + formatMoney(extra.change)));
    }
    nodes.push(button("Новая оплата", "", () => renderKassaAmount()));
    nodes.push(button("В меню", "btn-ghost", () => renderKassaHome()));
    show(...nodes);
}

/* ============================================================
   КАССА: админ-панель
   ============================================================ */
function openAdmin() {
    if (adminLoggedIn) renderAdminList();
    else renderAdminLogin();
}

function renderAdminLogin(error) {
    kassaView = "admin-login";
    const first = !db.admin;
    const loginInput = input("Логин");
    const passInput = input("Пароль");
    passInput.type = "password";
    passInput.style.marginTop = "10px";
    const pass2Input = input("Повторите пароль");
    pass2Input.type = "password";
    pass2Input.style.marginTop = "10px";

    const submit = () => {
        const login = loginInput.value.trim();
        const pass = passInput.value;
        if (first) {
            if (!login || pass.length < 4) return renderAdminLogin("Логин не пустой, пароль от 4 символов");
            if (pass !== pass2Input.value) return renderAdminLogin("Пароли не совпадают");
            db.admin = { login, password: pass };
            saveDb();
        } else if (login !== db.admin.login || pass !== db.admin.password) {
            return renderAdminLogin("Неверный логин или пароль");
        }
        adminLoggedIn = true;
        renderAdminList();
    };
    onEnter(passInput, submit);
    if (first) onEnter(pass2Input, submit);

    show(
        el("h3", "", first ? "Создайте аккаунт админа" : "Вход для админа"),
        loginInput,
        passInput,
        ...(first ? [pass2Input] : []),
        error ? el("p", "status err-text", error) : el("p"),
        button(first ? "Создать" : "Войти", "", submit),
        button("Назад", "btn-ghost", () => renderKassaHome())
    );
    loginInput.focus();
}

function renderAdminList(msg) {
    kassaView = "admin";
    const nodes = [el("h3", "", "Админ-панель · аккаунты")];

    if (db.accounts.length === 0) {
        nodes.push(el("p", "status", "Аккаунтов пока нет"));
    } else {
        const table = el("table", "table");
        const head = el("tr");
        ["Имя", "Карта", "Баланс", "Статус"].forEach((h) => head.append(el("th", "", h)));
        table.append(head);
        db.accounts.forEach((a) => {
            const row = el("tr", "row-click");
            row.append(
                el("td", "", a.name),
                el("td", "", formatCard(a.card)),
                el("td", "", formatMoney(a.balance)),
                el("td", a.blocked ? "err-text" : "ok-text", a.blocked ? "🔒 Блок" : "Активна")
            );
            row.addEventListener("click", () => renderAdminAccount(a.id));
            table.append(row);
        });
        const wrap = el("div", "table-wrap");
        wrap.append(table);
        nodes.push(wrap);
    }
    if (msg) nodes.push(el("p", "status ok-text", msg));

    const bar = el("div", "bar");
    bar.append(
        button("➕ Создать аккаунт", "small", () => renderAdminCreate()),
        button("Назад", "small btn-ghost", () => renderKassaHome()),
        button("Выйти", "small btn-ghost", () => { adminLoggedIn = false; renderKassaHome(); })
    );
    nodes.push(bar);
    showWide(...nodes);
}

function renderAdminCreate(error, prev) {
    kassaView = "admin-create";
    prev = prev || {};
    const nameInput = input("Имя владельца");
    const pinInput = input("Код (4 цифры)", { inputMode: "numeric", maxLength: 4 });
    const balInput = input("Начальный баланс", { inputMode: "decimal" });
    nameInput.value = prev.name || "";
    pinInput.value = prev.pin || String(Math.floor(1000 + Math.random() * 9000));
    balInput.value = prev.bal || "0";
    [pinInput, balInput].forEach((i) => { i.style.marginTop = "10px"; });

    const create = () => {
        const name = nameInput.value.trim();
        const pin = pinInput.value.trim();
        const bal = balInput.value.trim() === "0" ? 0 : parseAmount(balInput.value);
        const keep = { name: nameInput.value, pin: pinInput.value, bal: balInput.value };
        if (!name) return renderAdminCreate("Введите имя", keep);
        if (!/^\d{4}$/.test(pin)) return renderAdminCreate("Код — ровно 4 цифры", keep);
        if (bal === null) return renderAdminCreate("Некорректный баланс", keep);
        const acc = {
            id: Date.now() + Math.floor(Math.random() * 1000),
            name, card: newCardNumber(), pin, balance: bal,
            blocked: false, attempts: 0, history: []
        };
        if (bal > 0) addHistory(acc, "topup", bal, "Начальный баланс");
        db.accounts.push(acc);
        saveDb();
        renderAdminAccount(acc.id, "Аккаунт создан");
    };
    onEnter(balInput, create);

    show(
        el("h3", "", "Новый аккаунт"),
        nameInput, pinInput, balInput,
        error ? el("p", "status err-text", error) : el("p", "hint", "Номер карты создастся автоматически"),
        button("Создать", "", create),
        button("Назад", "btn-ghost", () => renderAdminList())
    );
    nameInput.focus();
}

const HISTORY_TITLES = { payment: "Оплата", topup: "Пополнение", withdraw: "Снятие", block: "Блокировка", unblock: "Разблокировка" };

function renderAdminAccount(id, msg, msgIsError, confirmDelete) {
    kassaView = "admin-account";
    const acc = findById(id);
    if (!acc) return renderAdminList();

    const amountInput = input("Сумма", { inputMode: "decimal" });
    amountInput.style.textAlign = "right";
    amountInput.style.width = "140px";
    const pinInput = input("Новый код", { inputMode: "numeric", maxLength: 4 });
    pinInput.style.width = "140px";

    const change = (sign) => {
        const amount = parseAmount(amountInput.value);
        if (amount === null) return renderAdminAccount(id, "Введите корректную сумму", true);
        if (sign < 0 && amount > acc.balance) return renderAdminAccount(id, "На счёте недостаточно средств", true);
        acc.balance += sign * amount;
        addHistory(acc, sign > 0 ? "topup" : "withdraw", sign * amount, "Админ");
        saveDb();
        renderAdminAccount(id, sign > 0 ? "Баланс пополнен" : "Деньги сняты");
    };
    const setPin = () => {
        if (!/^\d{4}$/.test(pinInput.value.trim())) return renderAdminAccount(id, "Код — ровно 4 цифры", true);
        acc.pin = pinInput.value.trim();
        acc.attempts = 0;
        saveDb();
        renderAdminAccount(id, "Код изменён");
    };
    const toggleBlock = () => {
        acc.blocked = !acc.blocked;
        acc.attempts = 0;
        addHistory(acc, acc.blocked ? "block" : "unblock", 0, "Админ");
        saveDb();
        renderAdminAccount(id, acc.blocked ? "Карта заблокирована" : "Карта разблокирована");
    };

    const info = el("div", "info");
    [["Владелец", acc.name], ["Карта", formatCard(acc.card)], ["Код", acc.pin],
     ["Баланс", formatMoney(acc.balance)], ["Статус", acc.blocked ? "🔒 Заблокирована" : "Активна"]
    ].forEach(([k, v]) => {
        const line = el("div", "info-line");
        line.append(el("span", "info-key", k), el("span", "info-val", v));
        info.append(line);
    });

    const moneyBar = el("div", "bar");
    moneyBar.append(amountInput, button("Пополнить", "small", () => change(1)), button("Снять", "small btn-warn", () => change(-1)));
    const pinBar = el("div", "bar");
    pinBar.append(pinInput, button("Сменить код", "small", setPin));

    const hist = el("div", "table-wrap short");
    if (acc.history.length) {
        const t = el("table", "table");
        acc.history.slice(0, 10).forEach((h) => {
            const row = el("tr");
            row.append(
                el("td", "", h.time),
                el("td", "", HISTORY_TITLES[h.type] || h.type),
                el("td", h.amount < 0 ? "err-text" : "ok-text", h.amount ? formatMoney(h.amount) : "")
            );
            t.append(row);
        });
        hist.append(t);
    } else {
        hist.append(el("p", "hint", "Операций пока нет"));
    }

    const bottom = el("div", "bar");
    bottom.append(
        button(acc.blocked ? "Разблокировать" : "Заблокировать", "small btn-ghost", toggleBlock),
        confirmDelete
            ? button("Точно удалить?", "small btn-err", () => {
                db.accounts = db.accounts.filter((a) => a.id !== id);
                saveDb();
                renderAdminList("Аккаунт удалён");
            })
            : button("Удалить", "small btn-err", () => renderAdminAccount(id, "", false, true)),
        button("К списку", "small btn-ghost", () => renderAdminList())
    );

    showWide(
        el("h3", "", "Аккаунт"),
        info,
        moneyBar,
        pinBar,
        msg ? el("p", msgIsError ? "status err-text" : "status ok-text", msg) : el("p"),
        hist,
        bottom
    );
}

/* ============================================================
   ТЕРМИНАЛ (телефон)
   ============================================================ */
let termPeer = null;
let termConn = null;
let termTarget = null;        // id кассы
let termRetryTimer = null;
let termResultTimer = null;
let termConnected = false;
let termPaymentId = null;
let termAmount = 0;

function startTerminal() {
    renderTerminalConnect();
}

/* Экран терминала: ввод кодов подключения */
function renderTerminalConnect(error) {
    const kassaInput = input("Код кассы", { inputMode: "numeric", maxLength: 4 });
    const termInput = input("Код терминала", { inputMode: "numeric", maxLength: 4 });
    kassaInput.value = load("dagin_t_kassa") || "";
    termInput.value = load("dagin_t_terminal") || "";
    termInput.style.marginTop = "10px";

    const connect = () => {
        const k = kassaInput.value.trim();
        const t = termInput.value.trim();
        if (!/^\d{4}$/.test(k) || !/^\d{4}$/.test(t)) {
            renderTerminalConnect("Коды состоят из 4 цифр");
            return;
        }
        store("dagin_t_kassa", k);
        store("dagin_t_terminal", t);
        termTarget = PEER_PREFIX + k + "-" + t;
        connectTerminal();
    };
    onEnter(termInput, connect);

    show(
        el("h3", "", "Подключение к кассе"),
        kassaInput,
        termInput,
        error ? el("p", "status err-text", error) : el("p"),
        button("Подключиться", "", connect)
    );
}

function connectTerminal() {
    clearTimeout(termRetryTimer);
    termConnected = false;
    show(
        el("div", "spinner"),
        el("p", "status", "Подключение к кассе…"),
        button("Отмена", "btn-ghost", disconnectTerminal)
    );

    if (typeof Peer === "undefined") {
        renderTerminalConnect("Не удалось загрузить PeerJS. Проверьте интернет.");
        return;
    }

    if (termPeer) termPeer.destroy();
    termPeer = new Peer();

    termPeer.on("open", () => {
        termConn = termPeer.connect(termTarget, { reliable: true });

        termConn.on("open", () => {
            termConnected = true;
            termConn.send({ type: "hello" });
            renderTerminalIdle();
        });
        termConn.on("data", onTerminalMessage);
        termConn.on("close", () => {
            if (termConnected) {
                termConnected = false;
                scheduleReconnect("Связь с кассой потеряна");
            }
        });
    });

    termPeer.on("error", (err) => {
        if (err.type === "peer-unavailable") {
            renderTerminalConnect("Касса с такими кодами не найдена");
        } else {
            scheduleReconnect("Ошибка связи");
        }
    });
}

function scheduleReconnect(message) {
    clearTimeout(termResultTimer);
    show(
        el("div", "spinner"),
        el("p", "status err-text", message),
        el("p", "status", "Переподключение…"),
        button("Отмена", "btn-ghost", disconnectTerminal)
    );
    termRetryTimer = setTimeout(connectTerminal, RETRY_MS);
}

function disconnectTerminal() {
    clearTimeout(termRetryTimer);
    clearTimeout(termResultTimer);
    termConnected = false;
    if (termPeer) { termPeer.destroy(); termPeer = null; }
    renderTerminalConnect();
}

/* Сообщения от кассы */
function onTerminalMessage(msg) {
    if (!msg) return;
    clearTimeout(termResultTimer);

    if (msg.type === "pay") {
        termPaymentId = msg.id;
        termAmount = msg.amount;
        renderTerminalPay(msg.amount, msg.method);
    } else if (msg.type === "pin_request" && msg.id === termPaymentId) {
        renderTerminalPin(msg.error, msg.left);
    } else if (msg.type === "result" && msg.id === termPaymentId && RESULTS[msg.status]) {
        renderTerminalResult(msg.status, msg.change);
        termResultTimer = setTimeout(renderTerminalIdle, RESULT_SHOW_MS);
    } else if (msg.type === "cancel") {
        termPaymentId = null;
        renderTerminalIdle();
    }
}

/* Экран терминала: ожидание оплаты */
function renderTerminalIdle() {
    show(
        el("div", "big-icon", "💳"),
        el("h3", "", "Терминал готов"),
        el("p", "status ok-text", "Подключён к кассе"),
        el("p", "hint", "Ожидание оплаты…"),
        button("Отключиться", "btn-ghost", disconnectTerminal)
    );
}

/* Экран терминала: оплата начата */
function renderTerminalPay(amount, method) {
    show(
        el("h3", "", "К оплате"),
        el("div", "amount", formatMoney(amount)),
        el("div", "spinner"),
        el("p", "status", method === "cash" ? "Оплата наличными…" : "Приложите карту…")
    );
}

/* Экран терминала: ввод кода карты */
function renderTerminalPin(error, left) {
    const pinInput = input("Код", { inputMode: "numeric", maxLength: 4 });
    pinInput.type = "password";
    pinInput.style.textAlign = "center";
    pinInput.style.letterSpacing = "8px";
    pinInput.autocomplete = "off";

    const send = () => {
        const pin = pinInput.value.trim();
        if (!/^\d{4}$/.test(pin)) {
            pinInput.style.boxShadow = "#ff3b5c 0 0 15px";
            return;
        }
        show(
            el("h3", "", "К оплате"),
            el("div", "amount", formatMoney(termAmount)),
            el("div", "spinner"),
            el("p", "status", "Проверка кода…")
        );
        if (termConn && termConn.open) termConn.send({ type: "pin", id: termPaymentId, pin });
    };
    onEnter(pinInput, send);

    show(
        el("h3", "", "Введите код карты"),
        el("div", "amount", formatMoney(termAmount)),
        el("p"),
        pinInput,
        error
            ? el("p", "status err-text", error + (left ? ". Осталось попыток: " + left : ""))
            : el("p", "hint", "4 цифры"),
        button("Подтвердить", "", send)
    );
    pinInput.focus();
}

/* Экран терминала: результат */
function renderTerminalResult(status, change) {
    const r = RESULTS[status];
    const nodes = [
        el("div", "big-icon", r.icon),
        el("h3", r.ok ? "ok-text" : "err-text", r.text)
    ];
    if (r.ok && change > 0) nodes.push(el("p", "status", "Сдача: " + formatMoney(change)));
    show(...nodes);
}

/* ============================================================
   СТАРТ
   ============================================================ */
renderPicking();
