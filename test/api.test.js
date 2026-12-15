'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const { Service } = require('../src/service');
const { createApi } = require('../src/api');

// Підроблена Нова Пошта: словник номер → документ; усе інше — «Номер не знайдено».
const NP_DOCS = {
  20451520852070: { StatusCode: '9', Status: 'Відправлення отримано', DateCreated: '01-09-2026 10:54:36', RecipientDateTime: '03.09.2026 11:40:39', RedeliverySum: '278', CargoDescriptionString: 'щітка' },
  20451535524936: { StatusCode: '102', Status: 'Відмова від отримання', DateCreated: '14-09-2026 14:36:11', UndeliveryReasonsSubtypeDescription: 'Одержувач не з\'явився до відділення' },
  20451521500117: { StatusCode: '7', Status: 'Прибув на відділення', DateCreated: '01-11-2026 11:12:06' },
};
async function fakeNpFetch(url, init) {
  if (!url.includes('novaposhta')) {
    // маркетплейси: лише Prom з одним замовленням на ТТН 20451520852070
    const j = (b) => ({ status: 200, ok: true, text: async () => JSON.stringify(b), json: async () => b });
    if (url.includes('my.prom.ua')) return j({ orders: new URL(url).searchParams.get('last_id') ? [] : [{ id: 777, date_created: '2026-08-30T10:00:00+00:00', status: 'delivered', status_name: 'Виконано', price: '300 грн', delivery_provider_data: { declaration_number: '20451520852070' }, products: [{ name: 'щітка з Prom' }] }] });
    return j({ success: true, content: { orders: [], _meta: { pageCount: 1 } }, items: [] });
  }
  const body = JSON.parse(init.body);
  const data = body.methodProperties.Documents.map((d) => Object.assign({ Number: d.DocumentNumber, StatusCode: '3', Status: 'Номер не знайдено' }, NP_DOCS[d.DocumentNumber] || {}));
  return { ok: true, json: async () => ({ success: true, data, errors: [] }) };
}

async function setup(token) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salary-api-'));
  const store = new Store(dir);
  const service = new Service(store, { fetch: fakeNpFetch });
  store.data.settings.api.token = token || '';
  const api = createApi(service, { version: '0.0.0-test' });
  const st = await api.apply({ enabled: true, host: '127.0.0.1', port: 0 });
  assert.ok(st.running, st.error);
  const base = st.url;
  const call = async (method, p, body, headers) => {
    const res = await fetch(base + p, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}), body: body == null ? undefined : JSON.stringify(body) });
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, body: ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()), headers: res.headers };
  };
  return { api, service, store, base, call, cleanup: async () => { await api.stop(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('API: health, працівники, замовлення, зарплата, експорт', async () => {
  const t = await setup();
  try {
    let r = await t.call('GET', '/api/health');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.employees, 6);

    r = await t.call('POST', '/api/employees', { name: 'Тест', ratePercent: 10 });
    assert.strictEqual(r.status, 201);
    const testId = r.body.id;

    r = await t.call('POST', '/api/orders', [
      { employee: 'Настя', number: 'A1', amount: 1000, status: 'ok', date: '2026-11-03', channel: 'Rozetka' },
      { employee: 'настя', number: 'A2', amount: 500, status: 'refused', date: '2026-11-04' },
      { employeeId: testId, number: 'B1', amount: 200, status: 'ok', date: '2026-11-05' },
    ]);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual({ added: r.body.added, updated: r.body.updated }, { added: 3, updated: 0 });

    // повторний пакет із тим самим номером оновлює статус, а не дублює
    r = await t.call('POST', '/api/orders', { employee: 'Настя', number: 'A2', amount: 500, status: 'ok' });
    assert.deepStrictEqual({ added: r.body.added, updated: r.body.updated }, { added: 0, updated: 1 });

    r = await t.call('GET', '/api/orders?employee=Настя&period=2026-11');
    assert.strictEqual(r.body.length, 2);
    r = await t.call('GET', '/api/orders?status=ok&q=b1');
    assert.strictEqual(r.body.length, 1);
    // кирилиця в адресі, закодована (fetch кодує сам; у curl — -G --data-urlencode)
    r = await t.call('GET', '/api/orders?employee=' + encodeURIComponent('настя') + '&period=2026-11');
    assert.strictEqual(r.body.length, 2);

    r = await t.call('GET', '/api/salary?period=2026-11'); // типовий набір — auto, а записи з API потрапляють у manual
    assert.deepStrictEqual({ source: r.body.source, salary: r.body.totals.salary }, { source: 'auto', salary: 0 });
    r = await t.call('GET', '/api/salary?period=2026-11&source=manual');
    const nastya = r.body.rows.find((x) => x.name === 'Настя');
    assert.strictEqual(nastya.salary, 75); // (1000 + 500) × 5 %
    assert.strictEqual(r.body.rows.find((x) => x.name === 'Тест').salary, 20); // 200 × 10 %
    assert.strictEqual(r.body.totals.salary, 95);
    r = await t.call('GET', '/api/salary?period=11-2026');
    assert.strictEqual(r.status, 400);

    r = await t.call('GET', '/api/export?format=xlsx&period=2026-11');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.readUInt32LE(0), 0x04034b50);
    assert.ok(r.headers.get('content-disposition').includes('attachment'));
    r = await t.call('GET', '/api/export?format=csv');
    assert.ok(r.body.toString('utf8').includes('Настя'));

    r = await t.call('DELETE', `/api/orders/${t.service.data.orders[0].id}`);
    assert.strictEqual(r.body.deleted, 1);
    r = await t.call('DELETE', `/api/employees/${testId}`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(t.service.data.orders.some((o) => o.employeeId === testId), false);

    r = await t.call('GET', '/api/docs');
    assert.strictEqual(r.status, 200);
    assert.ok(r.headers.get('content-type').includes('text/markdown'));
    assert.ok(r.body.toString('utf8').includes('## Маршрути'));
    assert.ok(r.body.toString('utf8').includes(t.base)); // адреса з запиту підставляється у приклади
    r = await t.call('GET', '/api/docs?download=1');
    assert.ok(r.headers.get('content-disposition').includes('attachment'));

    r = await t.call('POST', '/api/orders', { employee: 'Невідомий', number: 'X', amount: 1 });
    assert.strictEqual(r.status, 400);
    r = await t.call('GET', '/api/nope');
    assert.strictEqual(r.status, 404);
  } finally { await t.cleanup(); }
});

test('API: замовлення руками, резервна копія, ставка', async () => {
  const t = await setup();
  try {
    let r = await t.call('POST', '/api/orders', [
      { employee: 'Товкес', product: 'чохол', number: '20451522420002', amount: 199, channel: 'Rozetka', status: 'ok', date: '2026-11-05' },
      { employee: 'Товкес', product: 'компас', number: '20451522420003', amount: 300, channel: 'Пром 1', status: 'refused', date: '2026-11-05' },
    ]);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual({ added: r.body.added, updated: r.body.updated }, { added: 2, updated: 0 });
    r = await t.call('GET', '/api/import');
    assert.strictEqual(r.status, 404); // імпорту аркуша більше немає

    r = await t.call('PUT', '/api/settings', { ratePercent: 7.5 });
    assert.strictEqual(r.body.ratePercent, 7.5);
    r = await t.call('PUT', '/api/settings', { salarySource: 'manual' });
    assert.strictEqual(r.body.salarySource, 'manual');
    r = await t.call('GET', '/api/salary');
    assert.strictEqual(r.body.rows.find((x) => x.name === 'Товкес').salary, 14.93); // 199 × 7,5 %

    r = await t.call('GET', '/api/data');
    const backup = r.body;
    assert.strictEqual(backup.orders.length, 2);
    backup.orders.push({ employeeId: backup.employees[0].id, number: 'Z', amount: 10, status: 'ok', date: '2026-10-01' });
    backup.settings.accounts = [{ kind: 'prom', name: 'Пром 1', token: 'p' }, { kind: 'bad', token: 'x' }];
    backup.settings.api = { port: 1 }; // налаштування API з копії не переносяться
    r = await t.call('PUT', '/api/data', backup);
    assert.deepStrictEqual(r.body, { employees: 6, orders: 3 });
    assert.deepStrictEqual(t.service.data.settings.accounts, [{ kind: 'prom', name: 'Пром 1', token: 'p', employeeId: null }]);
    assert.strictEqual(t.service.data.settings.api.port, 8765);
    r = await t.call('PUT', '/api/data', { foo: 1 });
    assert.strictEqual(r.status, 400);
  } finally { await t.cleanup(); }
});

test('API: Нова Пошта — додати за ТТН, оновити, подивитися', async () => {
  const t = await setup();
  try {
    // без кабінетів — лише Нова Пошта без ключа
    let r = await t.call('GET', '/api/track?numbers=20451520852070,PRM-1');
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual({ status: r.body.results[0].status, amount: r.body.results[0].amount, date: r.body.results[0].date }, { status: 'ok', amount: 278, date: '2026-09-01' });
    assert.deepStrictEqual({ number: r.body.results[1].number, found: r.body.results[1].found, status: r.body.results[1].status }, { number: 'PRM-1', found: false, status: 'nodata' });

    // з кабінетом Prom — сума, дата, канал і товар з маркетплейсу (пріоритет над НП)
    r = await t.call('PUT', '/api/settings', { accounts: [{ kind: 'prom', name: 'Пром 1', token: 'p' }, { kind: 'prom', name: 'Пром 1', token: 'p2' }, { kind: 'bad', name: 'x', token: 'y' }] });
    assert.deepStrictEqual(r.body.accounts.map((a) => a.name), ['Пром 1', 'Пром 1 (2)']);
    r = await t.call('POST', '/api/track', { employee: 'Настя', numbers: '20451520852070 20451535524936, 20451521500117 20459999999999' });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual({ added: r.body.added, updated: r.body.updated, notFound: r.body.notFound, noAmount: r.body.noAmount, errors: r.body.errors },
      { added: 4, updated: 0, notFound: ['20459999999999'], noAmount: ['20451535524936', '20451521500117'], errors: [] }); // не знайдений теж додано — як «Немає даних»
    assert.strictEqual(t.service.data.orders.find((o) => o.number === '20459999999999').status, 'nodata');
    const o = t.service.data.orders.find((x) => x.number === '20451520852070');
    assert.deepStrictEqual({ status: o.status, amount: o.amount, date: o.date, product: o.product, channel: o.channel, np: o.track.np.status, mp: o.track.mp.channel },
      { status: 'ok', amount: 300, date: '2026-08-30', product: 'щітка з Prom', channel: 'Пром 1', np: 'Відправлення отримано', mp: 'Пром 1' });
    assert.strictEqual(t.service.data.orders.find((x) => x.number === '20451535524936').status, 'refused');
    r = await t.call('GET', '/api/salary?period=2026-08&source=manual');
    assert.strictEqual(r.body.rows.find((x) => x.name === 'Настя').salary, 15); // 300 × 5 %

    // повторне додавання не дублює
    r = await t.call('POST', '/api/track', { employee: 'Настя', numbers: ['20451520852070'] });
    assert.deepStrictEqual({ added: r.body.added, updated: r.body.updated }, { added: 0, updated: 0 });
    assert.strictEqual(t.service.data.orders.length, 4);

    // замовлення «в дорозі» отримали → refresh змінює статус; дата змінюється лише з withDate
    const inTransit = t.service.data.orders.find((x) => x.number === '20451521500117');
    inTransit.date = '2026-11-05';
    NP_DOCS[20451521500117].StatusCode = '9';
    r = await t.call('POST', '/api/track/refresh', { status: 'checking' });
    assert.deepStrictEqual({ checked: r.body.checked, updated: r.body.updated }, { checked: 1, updated: 1 });
    // отримано, але суми ніде немає (передплата на НП) — не «Виконано» з 0, а «Немає даних»: впишіть суму
    assert.strictEqual(r.body.changes[0].to.status, 'nodata');
    assert.match(require('../src/lib').statusDetail(inTransit.track, inTransit), /впишіть суму/);
    assert.strictEqual(inTransit.date, '2026-11-05');
    r = await t.call('POST', '/api/track/refresh', { ids: [inTransit.id], withDate: true });
    assert.strictEqual(inTransit.date, '2026-11-01');

    // ручна правка через форму (upsert) зберігає блок track
    r = await t.call('POST', '/api/orders', [Object.assign({}, o, { amount: 350 })]);
    assert.strictEqual(t.service.data.orders.find((x) => x.id === o.id).track.np.code, '9');

    // імпорт ключів зі скрипта й перевірка кабінетів
    r = await t.call('POST', '/api/settings/accounts/import', { script: "const ROZETKA_ACCOUNTS = [\n  { name: 'Rozetka', token: 'rz' }\n];" });
    assert.deepStrictEqual({ parsed: r.body.parsed, added: r.body.added }, { parsed: 1, added: 1 });
    r = await t.call('POST', '/api/settings/accounts/import', { script: 'nothing' });
    assert.strictEqual(r.status, 400);
    r = await t.call('GET', '/api/settings/accounts/test');
    assert.strictEqual(r.body.length, 3);
    assert.ok(r.body.every((x) => x.ok), JSON.stringify(r.body));
    r = await t.call('POST', '/api/track', { employee: 'Хтось', numbers: ['20451520852070'] });
    assert.strictEqual(r.status, 400);
    // без працівника: кабінети спільні (без employeeId) власника не визначають → відомий номер лишається в того,
    // у кого він уже є в наборі, а новий не додається й повертається в noEmployee
    r = await t.call('POST', '/api/track', { numbers: ['20451520852070', '20459999999998'] });
    assert.deepStrictEqual({ added: r.body.added, updated: r.body.updated, noEmployee: r.body.noEmployee }, { added: 0, updated: 1, noEmployee: ['20459999999998'] }); // updated: сума 350 з форми знову 300 з Prom
    assert.strictEqual(t.service.data.orders.length, 4);
  } finally { await t.cleanup(); }
});

test('API: вставка з таблиці, відправлення з кабінетів, кабінети працівника', async () => {
  const t = await setup();
  try {
    // кабінет Prom належить Насті: знайдене ним замовлення — її, навіть якщо працівника не вказано
    let r = await t.call('PUT', '/api/settings', { accounts: [{ kind: 'prom', name: 'Пром Насті', token: 'p', employeeId: t.service.resolveEmployee('Настя').id }] });
    assert.strictEqual(r.body.accounts[0].employeeId, t.service.resolveEmployee('Настя').id);

    // ім’я в рядку має перевагу над кабінетом; кожен рядок — свій запис (і без номера, і дубль ТТН);
    // рядок працівника, якого немає в застосунку, — теж запис, позначений неправильним
    r = await t.call('POST', '/api/import/paste', { text: 'щітка\t20451520852070\tНастя\nкомпас\t20451520852070\tТовкес\nбез номера\t\tНастя\nщось\t20451535524936\tНевідомий\n' });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual({ total: r.body.total, counted: r.body.counted, added: r.body.added, duplicates: r.body.duplicates, invalid: r.body.invalid.map((u) => [u.row, u.reason, u.number]) },
      { total: 4, counted: 4, added: 4, duplicates: 1, invalid: [[4, 'працівника «Невідомий» немає в застосунку', '20451535524936']] });
    const bad = t.service.data.orders.find((o) => o.invalid);
    assert.deepStrictEqual({ employeeId: bad.employeeId, status: bad.status, detail: require('../src/lib').statusDetail(bad.track, bad) },
      { employeeId: null, status: 'refused', detail: 'Неправильний рядок: працівника «Невідомий» немає в застосунку' }); // статус НП є, але в зарплату не йде
    const nastya = t.service.data.orders.find((o) => o.employeeId === t.service.resolveEmployee('Настя').id);
    const tovkes = t.service.data.orders.find((o) => o.employeeId === t.service.resolveEmployee('Товкес').id);
    assert.deepStrictEqual({ product: nastya.product, amount: nastya.amount, channel: nastya.channel, date: nastya.date }, { product: 'щітка', amount: 300, channel: 'Пром Насті', date: '2026-08-30' });
    // пошук усіма ключами; той самий ТТН удруге — окремий запис-дубль, сума врахована один раз
    assert.deepStrictEqual({ product: tovkes.product, amount: tovkes.amount, channel: tovkes.channel, date: tovkes.date, dup: tovkes.dup }, { product: 'компас', amount: 0, channel: 'Пром Насті', date: '2026-08-30', dup: nastya.id });
    const noNumber = t.service.data.orders.find((o) => o.product === 'без номера');
    assert.deepStrictEqual({ status: noNumber.status, number: noNumber.number, detail: require('../src/lib').statusDetail(noNumber.track, noNumber) }, { status: 'nodata', number: '', detail: 'Немає ТТН чи номера замовлення' });
    // порядок колонок неважливий
    r = await t.call('POST', '/api/import/paste', { text: 'Настя\t20451521500117\tпончо' });
    assert.strictEqual(r.body.added, 1);
    // без імені й без параметра: працівника дає кабінет (Prom Насті); № замовлення кабінету = те саме замовлення, не дубль
    r = await t.call('POST', '/api/import/paste', { text: 'лампа\t20451520852070' });
    assert.deepStrictEqual({ total: r.body.total, counted: r.body.counted, added: r.body.added, updated: r.body.updated, invalid: r.body.invalid }, { total: 1, counted: 1, added: 0, updated: 1, invalid: [] }); // updated: запис отримав місяць вкладки
    r = await t.call('POST', '/api/track', { numbers: ['777'] });
    assert.deepStrictEqual({ added: r.body.added, updated: r.body.updated, id: r.body.orders[0].id }, { added: 0, updated: 0, id: nastya.id });
    assert.strictEqual(t.service.data.orders.filter((o) => o.employeeId === nastya.employeeId).length, 3); // щітка, без номера, пончо
    // лише дві колонки (товар і ТТН) — працівник з параметра; ім’я в рядку має перевагу; код посилки всередині клітинки з товаром
    r = await t.call('POST', '/api/import/paste', { text: 'шпалери\t20451521500117\nщітка\t20451520852070\tТовкес\nчохли на велик (XJ3277) 3шт RMP-1037574\t', employee: 'Настя' });
    assert.deepStrictEqual({ total: r.body.total, added: r.body.added, invalid: r.body.invalid.length }, { total: 3, added: 1, invalid: 0 }); // нове — лише RMP
    const rmp = t.service.data.orders.find((o) => o.number === 'RMP-1037574');
    assert.deepStrictEqual({ product: rmp.product, employeeId: rmp.employeeId, status: rmp.status }, { product: 'чохли на велик (XJ3277) 3шт', employeeId: t.service.resolveEmployee('Настя').id, status: 'nodata' });

    // вставлені рядки — набір manual; відправлення з кабінетів — набір auto, набори не змішуються
    assert.strictEqual(nastya.source, 'manual');
    nastya.number = '20451520852070 723-1'; // номер із доважком, як у таблиці
    r = await t.call('GET', '/api/shipments?employee=Настя&period=2026-08');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.items.length, 1);
    const it = r.body.items[0];
    assert.deepStrictEqual({ number: it.number, channel: it.channel, amount: it.amount, status: it.status, inBase: it.inBase }, { number: '20451520852070', channel: 'Пром Насті', amount: 300, status: 'ok', inBase: null });
    r = await t.call('GET', '/api/shipments?employee=Товкес&period=2026-08');
    assert.strictEqual(r.body.items.length, 0);
    r = await t.call('GET', '/api/shipments?period=2026-13');
    assert.strictEqual(r.status, 400);
    r = await t.call('POST', '/api/shipments/add', { employee: 'Настя', period: '2026-08' });
    assert.deepStrictEqual({ collected: r.body.collected, added: r.body.added, updated: r.body.updated }, { collected: 1, added: 1, updated: 0 });
    const autoOne = t.service.data.orders.find((o) => o.source === 'auto');
    assert.deepStrictEqual({ number: autoOne.number, orderId: autoOne.orderId, kind: autoOne.kind, separate: autoOne.id !== nastya.id && nastya.source === 'manual' }, { number: '20451520852070', orderId: '777', kind: 'prom', separate: true });
    r = await t.call('GET', '/api/orders?source=auto');
    assert.strictEqual(r.body.length, 1);
    // список набору файлом
    r = await t.call('GET', '/api/orders?source=manual&format=csv');
    assert.ok(r.headers.get('content-disposition').includes('attachment') && r.body.toString('utf8').includes('Дата,Працівник,Товар,ТТН,№ замовлення'));
    r = await t.call('GET', '/api/orders?source=auto&format=xlsx');
    assert.strictEqual(r.body.readUInt32LE(0), 0x04034b50);
    // рядок таблиці Товкеса з ТТН, який є лише в кабінеті Насті: суму й товар дає авто-набір
    tovkes.number = '20451520852070'; tovkes.amount = 0; tovkes.product = ''; tovkes.dup = 0; // не дубль: інакше сума 0
    t.service.applyTracking(tovkes, { status: 'ok', amount: null, channel: '', product: '', date: '', note: 'Нова Пошта: Відправлення отримано', np: { status: 'Відправлення отримано', code: '9' } });
    assert.deepStrictEqual({ amount: tovkes.amount, product: tovkes.product, channel: tovkes.channel, note: /сума з авто-набору/.test(tovkes.track.note) }, { amount: 300, product: 'щітка з Prom', channel: 'Пром Насті', note: true });

    // замовлення без ТТН: номер порожній, є лише № замовлення; коли ТТН з'явиться — те саме замовлення, не дубль
    let a = t.service.addShipments([{ employeeId: nastya.employeeId, number: '', orderId: '555', kind: 'rozetka', channel: 'Rozetka', product: 'ліхтар', amount: 100, date: '2026-08-02', status: 'checking' }]);
    assert.deepStrictEqual(a, { added: 1, updated: 0 });
    const noTtn = t.service.data.orders.find((o) => o.orderId === '555');
    assert.deepStrictEqual({ number: noTtn.number, kind: noTtn.kind, status: noTtn.status }, { number: '', kind: 'rozetka', status: 'checking' });
    a = t.service.addShipments([{ employeeId: nastya.employeeId, number: '20451521500999', orderId: '555', kind: 'rozetka', channel: 'Rozetka', product: 'ліхтар', amount: 100, date: '2026-08-02', status: 'ok' }]);
    assert.deepStrictEqual(a, { added: 0, updated: 1 });
    assert.deepStrictEqual({ number: noTtn.number, status: noTtn.status, count: t.service.data.orders.filter((o) => o.orderId === '555').length }, { number: '20451521500999', status: 'ok', count: 1 });
    r = await t.call('GET', '/api/orders?q=555');
    assert.strictEqual(r.body.length, 1); // пошук і за № замовлення
    // стара база: «prom-123» → порожній ТТН + № замовлення; запис без ТТН, що дублює запис із ТТН, прибирається
    t.service.data.orders.push({ id: 9001, employeeId: nastya.employeeId, number: 'prom-123', amount: 1, status: 'cancelled', date: '2026-08-03', channel: '' },
      { id: 9002, employeeId: nastya.employeeId, number: 'rozetka-555', amount: 1, status: 'checking', date: '2026-08-03', channel: '' });
    assert.strictEqual(t.service.migrateNumbers(), 1);
    const old = t.service.data.orders.find((o) => o.id === 9001);
    assert.deepStrictEqual({ number: old.number, orderId: old.orderId, kind: old.kind, dup: t.service.data.orders.some((o) => o.id === 9002) }, { number: '', orderId: '123', kind: 'prom', dup: false });

    // автоматичне оновлення: поточний і попередній місяць (у підробці Prom замовлення серпневе → нічого нового), статус у налаштуваннях
    r = await t.call('PUT', '/api/settings', { auto: { enabled: false, hours: 5 } });
    assert.deepStrictEqual({ enabled: r.body.auto.enabled, hours: r.body.auto.hours }, { enabled: false, hours: 6 });
    r = await t.call('POST', '/api/sync');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.months.length, 2);
    assert.deepStrictEqual({ added: r.body.added, errors: r.body.errors }, { added: 0, errors: [] });
    assert.match(t.service.data.settings.auto.lastResult, /зібрано 0/);

    // імпорт ключів зі скрипта для працівника; той самий ключ у другого → спільний
    r = await t.call('POST', '/api/settings/accounts/import', { script: "const ROZETKA_ACCOUNTS = [\n  { name: 'Rozetka', token: 'rz' }\n];\nconst PROM_ACCOUNTS = [\n  { name: 'Пром 1', token: 'pa' },\n  { name: 'Пром 2', token: 'pb' }\n];", employee: 'Настя' });
    assert.strictEqual(r.body.accounts.find((a) => a.kind === 'rozetka').employeeId, t.service.resolveEmployee('Настя').id);
    assert.deepStrictEqual(r.body.accounts.filter((a) => a.employeeId).map((a) => a.name), ['Пром Насті', 'Prom.ua Настя 1', 'Prom.ua Настя 2', 'Rozetka Настя']);
    // перейменування кабінету перейменовує канал у замовленнях
    const accs = r.body.accounts.map((a) => (a.name === 'Пром Насті' ? Object.assign({}, a, { name: 'Пром Анастасія' }) : a));
    r = await t.call('PUT', '/api/settings', { accounts: accs });
    assert.strictEqual(t.service.data.orders.find((o) => o.id === nastya.id).channel, 'Пром Анастасія');
    r = await t.call('POST', '/api/settings/accounts/import', { script: "const ROZETKA_ACCOUNTS = [\n  { name: 'Rozetka', token: 'rz' }\n];", employee: 'Товкес' });
    assert.strictEqual(r.body.added, 0);
    assert.strictEqual(r.body.accounts.find((a) => a.kind === 'rozetka').employeeId, null);
  } finally { await t.cleanup(); }
});

test('API: ключ доступу', async () => {
  const t = await setup('secret-1');
  try {
    let r = await t.call('GET', '/api/health');
    assert.strictEqual(r.status, 401);
    r = await t.call('GET', '/api/health', null, { Authorization: 'Bearer secret-1' });
    assert.strictEqual(r.status, 200);
    r = await t.call('GET', '/api/health', null, { 'X-Api-Key': 'secret-1' });
    assert.strictEqual(r.status, 200);
    r = await t.call('GET', '/api/health?key=secret-1');
    assert.strictEqual(r.status, 200);
    r = await t.call('GET', '/api/health?key=wrong');
    assert.strictEqual(r.status, 401);
  } finally { await t.cleanup(); }
});

test('API: зайнятий порт дає зрозумілу помилку, apply вимикає', async () => {
  const t = await setup();
  try {
    const t2 = await (async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'salary-api2-'));
      const api = createApi(new Service(new Store(dir)), { version: 'x' });
      const st = await api.apply({ enabled: true, host: '127.0.0.1', port: Number(t.base.split(':').pop()) });
      return { st, api, dir };
    })();
    assert.strictEqual(t2.st.running, false);
    assert.match(t2.st.error, /зайнятий/);
    const off = await t.api.apply({ enabled: false });
    assert.strictEqual(off.running, false);
    fs.rmSync(t2.dir, { recursive: true, force: true });
  } finally { await t.cleanup(); }
});

test('API: вставка з таблиці — звірка рядків, багаторядкові клітинки, номери 723-… і «цифри + слово»', async () => {
  const t = await setup();
  try {
    const text = 'аптечка\t"Ужгород\nНова пошта\nВідділення 1\n0500000000"\tТовкес\n' // адреса замість ТТН: телефон усередині — не номер
      + 'ніж\t723-5328470\tТовкес\n\t\t\n' // порожній рядок виділення займає номер рядка, але не рахується
      + 'чохол\t 201224462030  розетка\tНастя \n'
      + '"лупа\n2шт"\t20451535524936\tНастя\n'
      + 'ніж ще раз\t723-5328470\tТовкес\n' // повтор номера — теж окремий запис
      + 'мультитул \r\t20451521500117\tНастя\n' // самотній \r усередині клітинки рядка не рве
      + 'грибний ніж\t\tТовкес\n';
    let r = await t.call('POST', '/api/import/paste', { text });
    assert.strictEqual(r.status, 200);
    // рядків у буфері 7 → записів 7: без номера й дубль теж
    assert.deepStrictEqual({ total: r.body.total, counted: r.body.counted, added: r.body.added, duplicates: r.body.duplicates, invalid: r.body.invalid },
      { total: 7, counted: 7, added: 7, duplicates: 1, invalid: [] });
    assert.deepStrictEqual(r.body.rows.map((x) => [x.row, x.dupOf]), [[1, 0], [2, 0], [4, 0], [5, 0], [6, 2], [7, 0], [8, 0]]);
    const all = (n) => t.service.data.orders.filter((o) => o.number === n);
    const byNumber = (n) => all(n)[0];
    assert.deepStrictEqual([byNumber('201224462030').product, byNumber('20451535524936').product, byNumber('20451521500117').product], ['чохол', 'лупа 2шт', 'мультитул']);
    assert.deepStrictEqual(all('723-5328470').map((o) => [o.product, o.dup ? 'дубль' : '']), [['ніж', ''], ['ніж ще раз', 'дубль']]);
    assert.deepStrictEqual(all('').map((o) => [o.product, o.status]), [['аптечка', 'nodata'], ['грибний ніж', 'nodata']]); // адреса з телефоном замість ТТН — не номер
    assert.strictEqual(byNumber('0500000000'), undefined);
    assert.strictEqual(t.service.data.orders.length, 7);
    // повторна вставка того самого діапазону: нічого не подвоюється, усі 7 — «без змін»
    r = await t.call('POST', '/api/import/paste', { text });
    assert.deepStrictEqual({ total: r.body.total, counted: r.body.counted, added: r.body.added, existing: r.body.updated + r.body.unchanged, invalid: r.body.invalid.length }, { total: 7, counted: 7, added: 0, existing: 7, invalid: 0 });
    assert.strictEqual(t.service.data.orders.length, 7);
    // рядок без імені, якого немає ні в базі, ні в кабінетах працівників — запис, позначений неправильним
    r = await t.call('POST', '/api/import/paste', { text: 'щось\t20459999999997' });
    assert.deepStrictEqual({ total: r.body.total, counted: r.body.counted, invalid: r.body.invalid.map((x) => x.reason) }, { total: 1, counted: 1, invalid: ['не визначено працівника: імені в рядку немає, а кабінети працівників замовлення не знайшли'] });
    assert.strictEqual(t.service.data.orders.length, 8);
    r = await t.call('POST', '/api/import/paste', { text: 'щось\t20459999999997' }); // повтор — той самий неправильний запис
    assert.deepStrictEqual({ added: r.body.added, total: t.service.data.orders.length }, { added: 0, total: 8 });
  } finally { await t.cleanup(); }
});

test('API: вставка html-таблиці з буфера — попередній перегляд без запису, потім «Порахувати»', async () => {
  const t = await setup();
  try {
    const fx = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
    const html = fx('sheets-clipboard.html'), text = fx('sheets-clipboard.tsv');
    // перегляд: нічого не записано; рядок з адресою замість ТТН — один рядок, запишеться як «Немає даних»
    let r = await t.call('POST', '/api/import/paste', { html, text: 'це ігнорується, бо є таблиця', preview: true });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual({ total: r.body.total, counted: r.body.counted, new: r.body.new, invalid: r.body.invalid }, { total: 4, counted: 4, new: 4, invalid: [] });
    assert.deepStrictEqual(r.body.rows.map((x) => [x.row, x.number, x.employee, x.amount, x.state, x.status]),
      [[1, '20451520852070', 'Товкес', null, 'new', ''], [2, '20451535524936', 'Товкес', null, 'new', ''], [3, '', 'Товкес', null, 'new', 'nodata'], [4, '20451521500117', 'Настя', null, 'new', '']]);
    assert.ok(r.body.rows[2].cells[1].includes('\n') && r.body.rows[2].cells[1].includes('0500000000')); // клітинка показується як у таблиці
    assert.strictEqual(t.service.data.orders.length, 0);
    // text/plain того самого буфера дає ту саму звірку
    const viaText = await t.call('POST', '/api/import/paste', { text, preview: true });
    assert.deepStrictEqual(viaText.body.rows.map((x) => [x.row, x.number, x.state]), r.body.rows.map((x) => [x.row, x.number, x.state]));
    // «Порахувати»: запис і результат кожного рядка
    r = await t.call('POST', '/api/import/paste', { html });
    assert.deepStrictEqual({ total: r.body.total, counted: r.body.counted, added: r.body.added, invalid: r.body.invalid.length }, { total: 4, counted: 4, added: 4, invalid: 0 });
    assert.deepStrictEqual(r.body.rows.map((x) => [x.row, x.state, x.amount, x.status]), [[1, 'added', 278, 'ok'], [2, 'added', 0, 'refused'], [3, 'added', 0, 'nodata'], [4, 'added', 0, t.service.data.orders.find((o) => o.number === '20451521500117').status]]);
    assert.strictEqual(t.service.data.orders.length, 4);
    // перегляд після запису: сума й статус уже відомі з бази
    r = await t.call('POST', '/api/import/paste', { html, preview: true });
    assert.deepStrictEqual([r.body.rows[0].amount, r.body.rows[0].status, r.body.rows[0].state, r.body.existing], [278, 'ok', 'existing', 4]);
    // готові рядки клітинок; рядок без імені бере працівника з того, що програма вже знає
    r = await t.call('POST', '/api/import/paste', { rows: [['щітка', 20451520852070], ['', ''], ['без номера']], preview: true });
    assert.deepStrictEqual(r.body.rows.map((x) => [x.row, x.employee, x.state, x.reason]), [[1, 'Товкес', 'existing', ''], [3, '', 'new', 'немає ні номера, ні працівника']]);
    // той самий номер у рядку з іменем і в рядку без імені — два рядки, другий позначено дублем
    r = await t.call('POST', '/api/import/paste', { rows: [['щітка', '20451520852070', 'Товкес'], ['щітка', '20451520852070']], preview: true });
    assert.deepStrictEqual({ counted: r.body.counted, duplicates: r.body.duplicates, dupOf: r.body.rows.map((x) => x.dupOf) }, { counted: 2, duplicates: 1, dupOf: [0, 1] });
    r = await t.call('POST', '/api/import/paste', { html: '<p>не таблиця</p>', text: '', preview: true });
    assert.strictEqual(r.status, 400);
  } finally { await t.cleanup(); }
});

test('findExisting з індексом дає те саме, що й перебір бази', async () => {
  const t = await setup();
  try {
    const [a, b] = t.service.data.employees;
    const mk = (employeeId, number, source) => t.service.data.orders.push(t.service.normalizeOrder({ id: t.service.store.nextId(), employeeId, number, source, amount: 1, status: 'ok', date: '2026-11-01' }));
    mk(a.id, '20451520852070', 'auto'); mk(b.id, '20451520852070', 'manual'); mk(a.id, '20451520852070 723-1', 'manual');
    mk(b.id, 'RMP-251639361 723-5205316', 'auto'); mk(a.id, 'RMP-251639361', 'manual'); mk(b.id, '723-5328470', 'manual');
    mk(a.id, '201224462030 розетка', 'auto'); mk(b.id, 'prm-700000001', 'auto'); mk(a.id, 'PRM-700000001', 'auto');
    const index = t.service.orderIndex();
    const numbers = ['20451520852070', '20451520852070 723-1', 'RMP-251639361', 'RMP-251639361 723-5205316', 'rmp 251639361', '723-5328470', '201224462030', '201224462030 розетка', 'PRM-700000001', 'немає такого', ''];
    for (const n of numbers) for (const emp of [null, a.id, b.id]) for (const source of [undefined, 'auto', 'manual']) {
      const plain = t.service.findExisting(emp, n, { source }), fast = t.service.findExisting(emp, n, { source, index });
      assert.strictEqual(fast && fast.id, plain && plain.id, `номер «${n}», працівник ${emp}, набір ${source}`);
    }
  } finally { await t.cleanup(); }
});

test('автооновлення: перевіряє «Перевіряється» і «Немає даних» через невідправлену накладну НП (код 1)', async () => {
  const t = await setup();
  try {
    const d = new Date();
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
    const emp = t.service.data.employees[0].id;
    const np = (code) => ({ checked: date, note: '', problem: '', np: { status: '', code, reason: '', received: '' }, mp: null, rd: null });
    t.service.data.orders.push(
      { id: 9001, employeeId: emp, number: '20451520852070', source: 'auto', amount: 278, status: 'nodata', date, channel: '', product: '', track: np('1') }, // посилку відправили й отримали
      { id: 9002, employeeId: emp, number: '20451535524936', source: 'auto', amount: 100, status: 'nodata', date, channel: '', product: '', track: np('3') }, // звичайне «немає даних» — не чіпається
    );
    const r = await t.service.autoSync();
    assert.strictEqual(r.checked, 1);
    const byId = (id) => t.service.data.orders.find((o) => o.id === id).status;
    assert.deepStrictEqual([byId(9001), byId(9002)], ['ok', 'nodata']);
  } finally { await t.cleanup(); }
});

test('статуси: старі «Перевіряється» з кодом НП 1 → «Немає даних»; в експорті видно «В дорозі» / «В обробці»', async () => {
  const t = await setup();
  try {
    const emp = t.service.data.employees[0].id;
    const tr = (np, mp) => ({ checked: '2026-11-18', note: '', problem: '', np, mp, rd: null });
    t.service.data.orders.push(
      { id: 9101, employeeId: emp, number: '20451575823680', source: 'auto', amount: 699, status: 'checking', date: '2026-11-01', channel: '', product: 'а', orderId: '', kind: '', track: tr({ status: 'Створено', code: '1', reason: '', received: '' }, null) },
      { id: 9102, employeeId: emp, number: '20451521500117', source: 'auto', amount: 100, status: 'checking', date: '2026-11-02', channel: '', product: 'б', orderId: '', kind: '', track: tr({ status: 'Прибув на відділення', code: '7', reason: '', received: '' }, null) },
      { id: 9103, employeeId: emp, number: '', source: 'auto', amount: 200, status: 'checking', date: '2026-11-03', channel: 'Prom', product: 'в', orderId: '5', kind: 'prom', track: tr(null, { kind: 'prom', channel: 'Prom', orderId: '5', status: 'Принят' }) },
    );
    t.service.migrateNumbers();
    assert.strictEqual(t.service.data.orders.find((o) => o.id === 9101).status, 'nodata');
    const csv = t.service.exportOrdersBuffer('csv', { source: 'auto', period: '2026-11' }).buffer.toString('utf8');
    assert.match(csv, /,б,.*,В дорозі,/);
    assert.match(csv, /,в,.*,В обробці,/);
  } finally { await t.cleanup(); }
});

test('без ТТН і без № замовлення «Перевіряється» не буває: «Немає даних» з приміткою', async () => {
  const t = await setup();
  try {
    const emp = t.service.data.employees[0].id;
    t.service.data.orders.push({ id: 9201, employeeId: emp, number: '', orderId: '', kind: '', source: 'auto', amount: 50, status: 'checking', date: '2026-11-05', channel: '', product: 'г', track: null });
    t.service.migrateNumbers();
    assert.strictEqual(t.service.data.orders.find((o) => o.id === 9201).status, 'nodata');
    const r = await t.call('POST', '/api/orders', { employee: emp, product: 'д', amount: 10, date: '2026-11-06' });
    assert.strictEqual(r.status, 200);
    const added = t.service.data.orders.find((o) => o.product === 'д');
    assert.strictEqual(added.status, 'nodata');
    const csv = t.service.exportOrdersBuffer('csv', { source: 'manual', period: '2026-11' }).buffer.toString('utf8');
    assert.match(csv, /,д,.*,Немає даних,Немає ТТН чи номера замовлення/);
    // з № замовлення є що перевіряти — лишається «Перевіряється»
    assert.strictEqual(t.service.normalizeOrder({ employeeId: emp, orderId: '555', kind: 'prom' }).status, 'checking');
  } finally { await t.cleanup(); }
});

test('вставка вкладки таблиці (живий формат колонок A–G): кожен рядок — запис у місяці вкладки, повтор не подвоює', async () => {
  const t = await setup();
  try {
    const lib = require('../src/lib');
    // колонки як у вкладці: №, дата пакування (лише на першому рядку дня), товар, ТТН, відповідальний, запаковано, примітка
    const rows = [
      ['1', '30.10', ' гачок (XJ6120) 3 набори ', '20451520852070', 'Настя ', 'Запаковано ', 'купити'],
      ['3', '', 'лупа', '20451535524936', 'Настя ', 'Запаковано ', ''], // «3» — номер рядка, не id працівника
      ['4', '', 'мило', '', 'Товкес', 'Не підписано', 'відправити ще один'],
      ['5', '01.11', 'ніж', '20451521500117', 'Товкес', 'Запаковано', ''], // останній день вкладки жовтня — уже листопад
      ['7', '', 'ліхтар', '20451599999999', 'Петренко', 'Запаковано', ''], // працівника немає в застосунку
      ['137', '', '', '', '', '', ''], // лише номер рядка
    ];
    const oct = lib.sheetDate('30.10').slice(0, 7);
    let r = await t.call('POST', '/api/import/paste', { rows, preview: true });
    // кожен рядок буде записано; неправильні — з позначкою
    assert.deepStrictEqual({ total: r.body.total, counted: r.body.counted, month: r.body.month, invalid: r.body.invalid.map((x) => [x.row, x.reason]) },
      { total: 6, counted: 6, month: oct, invalid: [[5, 'працівника «Петренко» немає в застосунку'], [6, 'немає ні номера, ні працівника']] });
    assert.deepStrictEqual(r.body.rows.slice(0, 4).map((x) => x.employee), ['Настя', 'Настя', 'Товкес', 'Товкес']);
    assert.strictEqual(t.service.data.orders.length, 0);

    r = await t.call('POST', '/api/import/paste', { rows });
    assert.deepStrictEqual({ counted: r.body.counted, added: r.body.added }, { counted: 6, added: 6 });
    assert.strictEqual(t.service.listOrders({ source: 'manual', period: oct }).length, 6); // у місяці вкладки — усі 6 рядків
    const manual = () => t.service.listOrders({ source: 'manual', period: oct }).filter((o) => !o.invalid);
    assert.deepStrictEqual(manual().map((o) => [o.product, o.month]), [['гачок (XJ6120) 3 набори', oct], ['лупа', oct], ['мило', oct], ['ніж', oct]]);
    const soap = t.service.data.orders.find((o) => o.product === 'мило');
    assert.deepStrictEqual({ status: soap.status, date: soap.date }, { status: 'nodata', date: lib.sheetDate('30.10') }); // дата пакування з рядка вище

    // повторна вставка, навіть з іншою позначкою «запаковано»: нічого не подвоюється
    rows[2][5] = 'Запаковано';
    r = await t.call('POST', '/api/import/paste', { rows });
    assert.deepStrictEqual({ counted: r.body.counted, added: r.body.added }, { counted: 6, added: 0 });
    assert.strictEqual(t.service.data.orders.length, 6);
    // місяць вкладки можна вибрати; правка запису у формі його не скидає
    r = await t.call('POST', '/api/import/paste', { rows, month: '2026-09' });
    assert.deepStrictEqual({ updated: r.body.updated, month: r.body.month }, { updated: 6, month: '2026-09' });
    t.service.upsertOrder({ id: soap.id, employeeId: soap.employeeId, product: 'мило рідке', number: '', date: soap.date, source: 'manual', amount: 0, status: 'nodata' });
    assert.strictEqual(t.service.data.orders.find((o) => o.id === soap.id).month, '2026-09');
    assert.strictEqual(t.service.listOrders({ source: 'manual', period: '2026-09' }).length, 6);
    // неправильні рядки без працівника в зарплату не йдуть
    assert.strictEqual(lib.calcSalary(t.service.data, '2026-09', 'manual').reduce((n, x) => n + x.total, 0), 4);
  } finally { await t.cleanup(); }
});

test('експорт XLSX: аркуші «Усі замовлення», «Відміни», «Виконані», «Немає даних», «Більше 5000 грн»', async () => {
  const t = await setup();
  try {
    const emp = t.service.data.employees[0].id;
    const o = (id, status, amount) => ({ id, employeeId: emp, number: 'N' + id, orderId: '', kind: '', source: 'manual', amount, status, date: '2026-10-0' + id, channel: '', product: 'т' + id, track: null });
    t.service.data.orders.push(o(1, 'ok', 6000), o(2, 'refused', 100), o(3, 'cancelled', 7000), o(4, 'nodata', 0), o(5, 'checking', 50), o(6, 'ok', 5000));
    const sheets = t.service.orderSheets(t.service.listOrders({ source: 'manual' }));
    const ids = (rows) => rows.slice(1).map((r) => r[3]);
    assert.deepStrictEqual(sheets.map((s) => [s.name, ids(s.rows)]), [
      ['Усі замовлення', ['N6', 'N1', 'N4', 'N5', 'N2', 'N3']],
      ['Відміни', ['N2', 'N3']],
      ['Виконані', ['N6', 'N1']],
      ['Немає даних', ['N4']],
      ['Більше 5000 грн', ['N1', 'N3']], // рівно 5000 — не більше
    ]);
    const r = await t.call('GET', '/api/orders?source=manual&format=xlsx');
    assert.strictEqual(r.body.readUInt32LE(0), 0x04034b50);
    const e = t.service.exportBuffer('xlsx', '2026-10', 'manual');
    assert.strictEqual(e.buffer.readUInt32LE(0), 0x04034b50);
  } finally { await t.cleanup(); }
});

test('Нова Пошта остання: передплата — сума з оголошеної вартості НП (останньою), сума з таблиці важливіша', async () => {
  const t = await setup();
  try {
    const lib = require('../src/lib');
    // живий формат НП для ТТН без накладеного платежу (20451574699852, ключ відправника, перевірено 2026-11-21)
    NP_DOCS[20451574699852] = { StatusCode: '9', Status: 'Відправлення отримано', DateCreated: '30-10-2026 12:00:00', RecipientDateTime: '01.11.2026 10:00:00',
      CargoDescriptionString: 'Розетка', DocumentCost: '92.95', AnnouncedPrice: 590, PaymentMethod: 'Cash', PayerType: 'Recipient',
      Redelivery: 0, RedeliverySum: '', AfterpaymentOnGoodsCost: 0, BackwardDeliveryMoneyCost: '' };
    // суми ніде немає, крім оголошеної вартості: «Виконано» 590, у деталях — звідки сума
    let r = await t.call('POST', '/api/import/paste', { rows: [['дубінка дешева', '20451574699852', 'Настя']] });
    let o = t.service.data.orders.find((x) => x.number === '20451574699852');
    assert.deepStrictEqual({ added: r.body.added, status: o.status, amount: o.amount, source: o.track.amountSource }, { added: 1, status: 'ok', amount: 590, source: 'Нова Пошта (оголошена вартість)' });
    assert.strictEqual(lib.statusDetail(o.track, o), 'Нова Пошта: Відправлення отримано (2026-11-01) · сума — оголошена вартість НП');
    // таблиця власника: «Сума» 0, поруч ціна — ціна з таблиці важливіша за оголошену вартість
    r = await t.call('POST', '/api/import/paste', { rows: [['2026-11-01', 'Настя', 'дубінка дешева', '20451574699852', '', '0', 'Виконано', '650']] });
    assert.deepStrictEqual({ added: r.body.added, status: o.status, amount: o.amount, tableAmount: o.tableAmount }, { added: 0, status: 'ok', amount: 650, tableAmount: 650 });
    await t.call('POST', '/api/track/refresh', { ids: [o.id] }); // повторна перевірка суму з таблиці не затирає
    assert.deepStrictEqual({ status: o.status, amount: o.amount }, { status: 'ok', amount: 650 });
    // сума з таблиці важливіша за накладений платіж НП (278), а сума маркетплейсу — важливіша за таблицю (Prom: 300)
    r = await t.call('POST', '/api/import/paste', { rows: [['щітка', '20451520852070', 'Настя', '999']] });
    assert.strictEqual(t.service.data.orders.find((x) => x.number === '20451520852070').amount, 999);
    await t.call('PUT', '/api/settings', { accounts: [{ kind: 'prom', name: 'Пром Насті', token: 'p', employeeId: t.service.resolveEmployee('Настя').id }] });
    r = await t.call('POST', '/api/import/paste', { rows: [['щітка', '20451520852070', 'Настя', '999']] });
    assert.strictEqual(t.service.data.orders.find((x) => x.number === '20451520852070').amount, 300);
    // без оголошеної вартості (чужий ключ її не бачить) суми немає: «Немає даних», впишіть суму; вписали — «Виконано»
    NP_DOCS[20451574744987] = Object.assign({}, NP_DOCS[20451574699852], { AnnouncedPrice: '' });
    await t.call('POST', '/api/import/paste', { rows: [['штучка для газонокосарки', '20451574744987', 'Настя']] });
    const g = t.service.data.orders.find((x) => x.number === '20451574744987');
    assert.deepStrictEqual({ status: g.status, amount: g.amount, detail: lib.statusDetail(g.track, g) }, { status: 'nodata', amount: 0, detail: 'Суми немає (НП: передплата) — впишіть суму' });
    t.service.upsertOrder(Object.assign({}, g, { amount: 3000 }));
    assert.strictEqual(t.service.data.orders.find((x) => x.id === g.id).status, 'ok');
  } finally { delete NP_DOCS[20451574699852]; delete NP_DOCS[20451574744987]; await t.cleanup(); }
});

test('вставка: назва товару з таблиці головна — опис посилки НП її не затирає, повторна вставка оновлює', async () => {
  const t = await setup();
  try {
    // рядок лише з ТТН: назви в таблиці немає — береться опис посилки НП («щітка»)
    await t.call('POST', '/api/import/paste', { rows: [['20451520852070', 'Настя']] });
    const o = t.service.data.orders.find((x) => x.number === '20451520852070');
    assert.strictEqual(o.product, 'щітка');
    // та сама посилка з назвою в таблиці — назва з таблиці замінює опис НП, перевірка її не затирає
    await t.call('POST', '/api/import/paste', { rows: [['дубінка дешева', '20451520852070', 'Настя']] });
    assert.strictEqual(o.product, 'дубінка дешева');
    await t.call('POST', '/api/track/refresh', { ids: [o.id] });
    assert.strictEqual(o.product, 'дубінка дешева');
    assert.strictEqual(t.service.data.orders.length, 1);
  } finally { await t.cleanup(); }
});

test('колонка «Забрано»: з відповідей НП у записі й експорті; вставка експорту назад і зарплата не змінюються', async () => {
  const t = await setup();
  NP_DOCS[20451599000001] = { StatusCode: '9', Status: 'Відправлення отримано', DateCreated: '01-10-2026 10:00:00', RecipientDateTime: '03.10.2026 10:00:00', RedeliverySum: '', AfterpaymentOnGoodsCost: 0, AnnouncedPrice: '' };
  NP_DOCS[20451599000002] = { StatusCode: '7', Status: 'Прибув на відділення', DateCreated: '02-10-2026 10:00:00' };
  try {
    const rows = [['щітка', '20451520852070', 'Настя'], ['без суми', '20451599000001', 'Настя'], ['чекає', '20451599000002', 'Товкес'], ['відмова', '20451535524936', 'Товкес'], ['нема ніде', '20459999999999', 'Настя'], ['без ТТН', '', 'Настя']];
    await t.call('POST', '/api/import/paste', { rows, month: '2026-10' });
    const sheet = t.service.orderSheets(t.service.listOrders({ source: 'manual' }))[0].rows;
    assert.strictEqual(sheet[0][sheet[0].length - 1], 'Забрано');
    const cell = (list) => Object.fromEntries(list.slice(1).map((r) => [r[2], [r[7], r[r.length - 1]]]));
    assert.deepStrictEqual(cell(sheet), { щітка: ['Виконано', 'так'], 'без суми': ['Немає даних', 'так'], чекає: ['В дорозі', 'ні'],
      відмова: ['Відмова', 'ні'], 'нема ніде': ['Немає даних', 'невідомо'], 'без ТТН': ['Немає даних', 'невідомо'] });
    const csv = (await t.call('GET', '/api/orders?source=manual&format=csv')).body.toString('utf8');
    assert.match(csv, /Деталі,Забрано\r?\n/);
    // власний експорт, вставлений назад: ті самі записи, нічого не додано й не зіпсовано
    const snap = () => JSON.stringify(t.service.data.orders.map((o) => [o.id, o.product, o.number, o.employeeId, o.amount, o.status, o.invalid]));
    const before = snap(), salary = JSON.stringify(t.service.salary('2026-10', 'manual'));
    const r = await t.call('POST', '/api/import/paste', { rows: sheet.slice(1), month: '2026-10' });
    assert.deepStrictEqual({ total: r.body.total, added: r.body.added, invalid: r.body.invalid.length }, { total: 6, added: 0, invalid: 0 });
    assert.strictEqual(snap(), before);
    assert.strictEqual(JSON.stringify(t.service.salary('2026-10', 'manual')), salary);
  } finally { delete NP_DOCS[20451599000001]; delete NP_DOCS[20451599000002]; await t.cleanup(); }
});
