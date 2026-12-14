'use strict';
// Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGas } = require('./gas-mock');

let seq = 0;
const rid = () => 'req_' + String(++seq).padStart(6, '0') + 'abcd';

const BANK = {
  bank_name: 'Test Bank', account_holder: 'G Bolus', account_number: '0012345678',
  branch_code: '250655', account_type: 'Cheque'
};

// A configured system: price 40, delivery 30 charged straight away, bank details set, alerts on.
// (Delivery requests, where Greg confirms each fee, have their own tests below.)
function ready() {
  const gas = createGas();
  gas.run('setup()');
  const key = gas.key();
  const saved = gas.call(Object.assign(
    { action: 'saveSettings', key },
    { values: Object.assign({ price: '40', delivery_fee: '30', delivery_quote: 'no', pudo_shipping: 'no', alert_email: 'greg@example.com' }, BANK) }
  ));
  assert.equal(saved.ok, true, JSON.stringify(saved));
  return { gas, key };
}

const order = (over) => Object.assign({
  action: 'order', name: 'Jane Doe', contact: '@jane', email: 'jane@example.com', address: '12 Beach Rd, Sea Point',
  notes: '', qty: 3, areaConfirmed: true, requestId: rid(), expectedTotal: 150, website: ''
}, over);

const dm = (key, over) => Object.assign({
  action: 'create', key, name: 'Sam', contact: '', address: '', notes: '', qty: 2, requestId: rid()
}, over);

function wipeOrders(gas) {
  const s = gas.sheet('Orders');
  for (const k of [...s.cells.keys()]) if (Number(k.split(',')[0]) >= 2) s.cells.delete(k);
}

test('setup creates the tabs, defaults and an admin key, and is safe to repeat', () => {
  const gas = createGas();
  gas.run('setup()');
  assert.ok(gas.sheet('Orders'));
  assert.ok(gas.sheet('Settings'));
  assert.equal(gas.sheet('Sheet1'), null, 'empty default tab removed');
  const header = gas.sheet('Orders').getRange(1, 1, 1, 15).getValues()[0];
  assert.equal(header[0], 'Invoice');
  assert.equal(header[14], 'Request ID');
  assert.equal(gas.sheet('Orders').getRange(1, 16, 1, 2).getValues()[0].join('|'), 'Email|Invoice emailed');
  assert.equal(gas.sheet('Orders').getRange(1, 20).getValue(), 'Collect at');
  const key = gas.key();
  assert.match(key, /^[0-9a-f]{64}$/);

  // Hand-edit a setting, run setup again: value and key survive.
  const settings = gas.rows('Settings');
  const brandRow = settings.findIndex((r) => r.Key === 'brand_name') + 2;
  gas.sheet('Settings').getRange(brandRow, 2).setValue('Hand Edited');
  gas.run('setup()');
  assert.equal(gas.key(), key);
  assert.equal(gas.rows('Settings').find((r) => r.Key === 'brand_name').Value, 'Hand Edited');
  assert.equal(gas.rows('Settings').filter((r) => r.Key === 'price').length, 1, 'no duplicate rows');
});

test('orders are refused until price and bank details are set', () => {
  const gas = createGas();
  gas.run('setup()');
  const cfg = gas.call({ action: 'config' });
  assert.equal(cfg.ok, true);
  assert.equal(cfg.config.ready, false);
  const r = gas.call(order());
  assert.equal(r.ok, false);
  assert.equal(r.error, 'not_ready');
  assert.equal(gas.rows('Orders').length, 0);
});

test('public config shows the price but no bank details', () => {
  const { gas } = ready();
  const cfg = gas.call({ action: 'config' }).config;
  const { collectSlots, flavours, subPlans, ...rest } = cfg;
  assert.equal(subPlans.length, 4, 'the subscription plans are public');
  assert.deepEqual(flavours, [{ key: 'orange', name: 'Orange' }, { key: 'cranberry', name: 'Cranberry' }]);
  assert.deepEqual(rest, {
    brand: 'Supa Juice', product: 'Running gel sachet', price: 40, fee: 30, currency: 'R',
    collectNote: 'Sea Point', collectAhead: 30, quote: false, minQty: 1, maxQty: 20, photo: null, lockerFees: [], freeDeliveryFrom: 20, ship: null, cardPay: false, courier: null, codesOn: false, ready: true
  });
  assert.ok(collectSlots.length > 0, 'collection times are always offered');
  assert.ok(!JSON.stringify(cfg).includes('0012345678'));
});

test('a kiosk order is numbered, totalled on the server, stored and returned with bank details', () => {
  const { gas } = ready();
  const r = gas.call(order({ price: 1, total: 1, fee: 0 })); // the page cannot set money fields
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.invoice, 'SJ-0001');
  assert.equal(r.order.total, 150);
  assert.equal(r.order.status, 'Awaiting payment');
  assert.equal(r.order.created, '2026-10-28 15:41');
  assert.equal(r.bank.number, '0012345678', 'leading zero kept');
  assert.equal(r.brand, 'Supa Juice');

  const rows = gas.rows('Orders');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].Source, 'kiosk');
  assert.equal(rows[0].Qty, 3);
  assert.equal(rows[0]['Unit price'], 40);
  assert.equal(rows[0]['Delivery fee'], 30);
  assert.equal(rows[0].Total, 150);

  assert.equal(rows[0].Email, 'jane@example.com');
  assert.equal(rows[0]['Invoice emailed'], '2026-10-28 15:41');

  // Greg gets an alert, the customer gets the invoice.
  assert.equal(gas.mail.length, 2);
  assert.equal(gas.mail[0].to, 'greg@example.com');
  assert.equal(gas.mail[0].subject, 'New order SJ-0001: 3 x Running gel sachet (R150)');
  assert.match(gas.mail[0].body, /Jane Doe/);
  assert.equal(r.emailed, true);
  assert.equal(r.order.emailedOn, '2026-10-28 15:41');
});

test('the customer is emailed the unpaid invoice as a PDF, with the bank details', () => {
  const { gas } = ready();
  gas.call(order());
  const m = gas.mail[1];
  assert.equal(m.to, 'jane@example.com');
  assert.equal(m.subject, 'Supa Juice invoice SJ-0001');
  assert.equal(m.name, 'Supa Juice');
  assert.equal(m.replyTo, 'greg@example.com', 'replies go to Greg');
  assert.match(m.body, /^Hi Jane Doe,/);
  assert.match(m.body, /3 x Running gel sachet @ R40 = R120\nDelivery: R30\nTotal due: R150/);
  assert.match(m.body, /Reference: SJ-0001/);
  assert.equal(m.attachments.length, 1);
  const pdf = m.attachments[0];
  assert.equal(pdf.getContentType(), 'application/pdf');
  assert.equal(pdf.getName(), 'SJ-0001.pdf');
  const html = pdf.getDataAsString();
  for (const bit of ['Invoice SJ-0001', '28 Oct 2026', 'Total due', 'R150', 'Test Bank', '0012345678', '250655', '12 Beach Rd']) {
    assert.ok(html.includes(bit), 'PDF shows ' + bit);
  }
  assert.ok(!html.includes('PAID'));
});

test('invoice numbers never repeat, even after rows are deleted, until numbering is reset', () => {
  const { gas } = ready();
  assert.equal(gas.call(order()).order.invoice, 'SJ-0001');
  assert.equal(gas.call(order()).order.invoice, 'SJ-0002');
  wipeOrders(gas);
  assert.equal(gas.call(order()).order.invoice, 'SJ-0003');

  assert.throws(() => gas.run('resetNumbering()'), /Delete all the order rows/);
  wipeOrders(gas);
  gas.run('resetNumbering()');
  assert.equal(gas.call(order()).order.invoice, 'SJ-0001');
});

test('numbering continues from the highest invoice in the sheet if the counter is lost', () => {
  const { gas } = ready();
  gas.call(order());
  gas.call(order());
  gas.store.delete('LAST_NO'); // for example the Sheet was copied to a new account
  assert.equal(gas.call(order()).order.invoice, 'SJ-0003');
});

test('the same request id returns the existing order and does not email twice', () => {
  const { gas } = ready();
  const first = gas.call(order({ requestId: 'same_request_1' }));
  const again = gas.call(order({ requestId: 'same_request_1' }));
  assert.equal(first.order.invoice, again.order.invoice);
  assert.equal(gas.rows('Orders').length, 1);
  assert.equal(gas.mail.length, 2, 'one alert and one invoice');
});

test('the hidden honeypot field rejects bots without writing a row', () => {
  const { gas } = ready();
  const r = gas.call(order({ website: 'http://spam.example' }));
  assert.equal(r.ok, false);
  assert.equal(r.error, 'rejected');
  assert.equal(gas.rows('Orders').length, 0);
});

test('invalid kiosk input is rejected with a readable message', () => {
  const { gas } = ready();
  const bad = [
    [{ name: '  ' }, /name/i],
    [{ email: '' }, /email address/],
    [{ email: 'jane at example.com' }, /email address does not look right/],
    [{ email: 'jane@example' }, /email address does not look right/],
    [{ address: '' }, /address/i],
    [{ qty: 0 }, /quantity/],
    [{ qty: -2 }, /quantity/],
    [{ qty: 1.5 }, /quantity/],
    [{ qty: 'abc' }, /quantity/],
    [{ qty: 21 }, /most you can order/]
  ];
  for (const [over, message] of bad) {
    const r = gas.call(order(over));
    assert.equal(r.ok, false, JSON.stringify(over));
    assert.equal(r.error, 'invalid', JSON.stringify(over));
    assert.match(r.message, message, JSON.stringify(over));
  }
  assert.equal(gas.rows('Orders').length, 0);
  assert.equal(gas.call(order({ qty: '2', expectedTotal: 110 })).ok, true, 'numeric string quantity is fine');
  assert.equal(gas.call(order({ contact: '' })).ok, true, 'Instagram handle or phone is optional');
});

test('a minimum order is enforced on the server for every kind of order', () => {
  const { gas, key } = ready();
  const saved = gas.call({ action: 'saveSettings', key, values: { min_quantity: '3' } });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.config.minQty, 3);
  assert.equal(gas.call({ action: 'config' }).config.minQty, 3, 'the order page is told the minimum');

  const small = gas.call(order({ qty: 2, expectedTotal: 110 }));
  assert.equal(small.error, 'invalid');
  assert.match(small.message, /smallest order is 3/);
  assert.equal(gas.call(dm(key, { qty: 2 })).error, 'invalid', 'DM orders follow the same minimum');
  assert.equal(gas.rows('Orders').length, 0);
  assert.equal(gas.call(order({ qty: 3, expectedTotal: 150 })).ok, true);
});

test('minimum and maximum order settings must make sense together', () => {
  const { gas, key } = ready();
  for (const values of [{ min_quantity: '0' }, { min_quantity: '2.5' }, { min_quantity: 'abc' }, { min_quantity: '201' }]) {
    assert.equal(gas.call({ action: 'saveSettings', key, values }).error, 'invalid', JSON.stringify(values));
  }
  // Checked against the saved maximum (20) when only the minimum changes, and the other way round.
  assert.match(gas.call({ action: 'saveSettings', key, values: { min_quantity: '25' } }).message, /cannot be more than/);
  gas.call({ action: 'saveSettings', key, values: { min_quantity: '5' } });
  assert.match(gas.call({ action: 'saveSettings', key, values: { max_quantity: '4' } }).message, /cannot be more than/);
  assert.equal(gas.call({ action: 'saveSettings', key, values: { min_quantity: '2', max_quantity: '4' } }).ok, true, 'both at once');
  assert.equal(gas.call({ action: 'saveSettings', key, values: { min_quantity: '' } }).values.min_quantity, '1', 'blank means no minimum');

  // A minimum typed into the sheet above the maximum is pulled down instead of blocking every order.
  const rows = gas.rows('Settings').map((r) => r.Key);
  gas.sheet('Settings').getRange(rows.indexOf('min_quantity') + 2, 2).setValue('50');
  assert.equal(gas.call({ action: 'config' }).config.minQty, 4);
});

test('long and multi-line text is trimmed and flattened', () => {
  const { gas } = ready();
  const r = gas.call(order({ name: 'A'.repeat(200), address: '1 Long St\nGardens\r\nCape Town', notes: 'x'.repeat(500) }));
  assert.equal(r.ok, true);
  assert.equal(r.order.name.length, 80);
  assert.equal(r.order.address, '1 Long St, Gardens, Cape Town');
  assert.equal(r.order.notes.length, 300);
});

test('a stale total is refused and the fresh config is returned', () => {
  const { gas, key } = ready();
  gas.call({ action: 'saveSettings', key, values: { price: '45' } });
  const r = gas.call(order({ expectedTotal: 150 }));
  assert.equal(r.ok, false);
  assert.equal(r.error, 'price_changed');
  assert.equal(r.config.price, 45);
  assert.equal(gas.rows('Orders').length, 0);
  const ok = gas.call(order({ expectedTotal: 165 }));
  assert.equal(ok.ok, true);
  assert.equal(ok.order.total, 165);
});

test('old orders keep the price they were made at', () => {
  const { gas, key } = ready();
  gas.call(order());
  gas.call({ action: 'saveSettings', key, values: { price: '99', delivery_fee: '10' } });
  const listed = gas.call({ action: 'list', key });
  assert.equal(listed.orders[0].total, 150);
  assert.equal(listed.orders[0].price, 40);
});

test('totals are exact with cents', () => {
  const { gas, key } = ready();
  gas.call({ action: 'saveSettings', key, values: { price: '33.33', delivery_fee: '10' } });
  const r = gas.call(order({ qty: 3, expectedTotal: 109.99 }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.total, 109.99);
});

test('free delivery works', () => {
  const { gas, key } = ready();
  gas.call({ action: 'saveSettings', key, values: { delivery_fee: '0' } });
  const r = gas.call(order({ qty: 2, expectedTotal: 80 }));
  assert.equal(r.order.total, 80);
});

test('customer text can never become a formula', () => {
  const { gas } = ready();
  const evil = '=IMPORTXML("http://evil.example","//a")';
  const r = gas.call(order({ name: evil, contact: '+27 82 000 0000', address: '@cmd', notes: '-2+3', email: '=x@evil.example' }));
  assert.equal(r.ok, true);
  const sheet = gas.sheet('Orders');
  for (const col of [4, 5, 6, 7, 16]) {
    const cell = sheet.cells.get('2,' + col);
    assert.equal(cell.formula, false, 'column ' + col);
    assert.ok(!/^[=+\-@]/.test(cell.v), 'column ' + col + ' starts with ' + cell.v[0]);
  }
  assert.equal(r.order.name, evil, 'trimmed value still reads the same');
});

test('the public page is capped per hour, Greg is not, and the cap resets', () => {
  const { gas, key } = ready();
  for (let i = 0; i < 12; i++) assert.equal(gas.call(order()).ok, true, 'order ' + i);
  const blocked = gas.call(order());
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'busy');
  assert.equal(gas.call(dm(key)).ok, true, 'DM orders are not capped');
  gas.clock.now += 3600 * 1000;
  assert.equal(gas.call(order()).ok, true);
});

test('a busy lock returns a friendly error instead of a crash', () => {
  const { gas } = ready();
  gas.lock.failNext = true;
  const r = gas.call(order());
  assert.equal(r.ok, false);
  assert.equal(r.error, 'busy');
  assert.equal(gas.rows('Orders').length, 0);
  assert.equal(gas.call(order()).ok, true, 'lock was not left held');
});

test('writes keep working after the 1000-row grid is full', () => {
  const { gas } = ready();
  gas.sheet('Orders').maxRows = 3;
  for (let i = 0; i < 4; i++) assert.equal(gas.call(order()).ok, true, 'order ' + i);
  assert.equal(gas.rows('Orders').length, 4);
  assert.ok(gas.sheet('Orders').maxRows >= 5);
});

test('admin actions need the key and kiosk visitors cannot reach them', () => {
  const { gas, key } = ready();
  gas.call(order());
  for (const body of [
    { action: 'list' },
    { action: 'list', key: 'nope' },
    { action: 'list', key: 12345 },
    { action: 'list', key: key + 'x' },
    { action: 'create', name: 'x', qty: 1 },
    { action: 'setStatus', invoice: 'SJ-0001', status: 'Paid' },
    { action: 'sendInvoice', invoice: 'SJ-0001' },
    { action: 'getSettings' },
    { action: 'saveSettings', values: { price: '1' } }
  ]) {
    const r = gas.call(body);
    assert.equal(r.ok, false, JSON.stringify(body));
    assert.equal(r.error, 'unauthorized', JSON.stringify(body));
  }
  assert.ok(gas.sleeps.length >= 9, 'failed attempts are slowed down');
  assert.equal(gas.call({ action: 'list', key }).ok, true);
  assert.equal(gas.rows('Orders')[0].Status, 'Awaiting payment');
});

test('admin is locked when no key exists', () => {
  const gas = createGas();
  gas.run('setup()');
  gas.store.delete('ADMIN_KEY');
  assert.equal(gas.call({ action: 'list', key: '' }).error, 'unauthorized');
  assert.equal(gas.call({ action: 'list' }).error, 'unauthorized');
});

test('rotating the admin key invalidates the old one', () => {
  const { gas, key } = ready();
  gas.run('rotateAdminKey()');
  assert.notEqual(gas.key(), key);
  assert.equal(gas.call({ action: 'list', key }).error, 'unauthorized');
  assert.equal(gas.call({ action: 'list', key: gas.key() }).ok, true);
});

test('Greg can add a DM order: no email, address and contact optional', () => {
  const { gas, key } = ready();
  const r = gas.call(dm(key, { name: 'Sam', qty: 2 }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.invoice, 'SJ-0001');
  assert.equal(r.order.total, 110);
  assert.equal(r.order.source, 'dm');
  assert.equal(gas.mail.length, 0);
  assert.equal(gas.call(dm(key, { name: '' })).error, 'invalid');
  assert.equal(gas.call(dm(key, { email: 'nope' })).error, 'invalid', 'an email, if given, must look right');
});

test('a DM order with an email sends the customer the invoice, but no alert to Greg', () => {
  const { gas, key } = ready();
  const r = gas.call(dm(key, { name: 'Sam', email: 'sam@example.com' }));
  assert.equal(r.ok, true);
  assert.equal(r.emailed, true);
  assert.equal(gas.mail.length, 1);
  assert.equal(gas.mail[0].to, 'sam@example.com');
  assert.equal(gas.mail[0].attachments[0].getName(), 'SJ-0001.pdf');
});

test('marking paid emails the paid invoice once; undoing and other moves send nothing', () => {
  const { gas, key } = ready();
  gas.call(order());
  gas.mail.length = 0;
  const set = (status) => gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status });

  gas.clock.now += 3600 * 1000;
  const paid = set('Paid');
  assert.equal(paid.emailed, true);
  assert.equal(paid.order.emailedOn, '2026-10-28 16:41');
  assert.equal(gas.mail.length, 1);
  const m = gas.mail[0];
  assert.equal(m.subject, 'Supa Juice invoice SJ-0001 (paid)');
  assert.match(m.body, /Invoice SJ-0001 \(PAID\)\nDate: 28 Oct 2026\nPaid: 28 Oct 2026/);
  assert.match(m.body, /Total paid: R150/);
  assert.ok(!m.body.includes('0012345678'), 'no bank details on a paid invoice');
  const html = m.attachments[0].getDataAsString();
  assert.ok(html.includes('PAID') && html.includes('Total paid') && !html.includes('0012345678'));

  set('Delivered');
  set('Paid'); // undo delivered
  set('Paid'); // same again
  assert.equal(gas.mail.length, 1, 'no second paid email');
  assert.equal(set('Delivered').emailed, undefined);
});

test('the Orders tab can be a Google Sheets table with typed columns', () => {
  const { gas, key } = ready();
  // Format > Convert to table: Invoice, Contact, Qty, Status, Paid on, Collect at and Invoice emailed get a type.
  [1, 5, 8, 12, 13, 20, 17].forEach((c) => gas.sheet('Orders').typedCols.add(c));
  assert.doesNotThrow(() => gas.run('setup()'), 'setup runs again');
  const placed = gas.call(order({ contact: '0826556151' }));
  assert.equal(placed.ok, true, JSON.stringify(placed));
  assert.equal(placed.order.contact, '0826556151', 'the leading 0 stays');
  const edited = gas.call({ action: 'editOrder', key, invoice: 'SJ-0001', name: 'Jane Doe', contact: '0826556151', email: 'jane@example.com',
    address: '12 Beach Rd, Sea Point', notes: 'Gate 2', qty: 4, collect: false, price: '40', fee: '30', sendInvoice: false });
  assert.equal(edited.ok, true, JSON.stringify(edited));
  assert.equal(edited.order.qty, 4);
  assert.equal(gas.call({ action: 'sendInvoice', key, invoice: 'SJ-0001' }).ok, true);
  assert.equal(gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' }).ok, true);
});

test('with the Orders tab as a table, Greg can still set the delivery fee on a request', () => {
  const { gas, key } = readyQuote();
  gas.call(request());
  [1, 5, 8, 10, 12, 13].forEach((c) => gas.sheet('Orders').typedCols.add(c));
  const r = gas.call({ action: 'acceptOrder', key, invoice: 'SJ-0001', fee: 'R45' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.status, 'Awaiting payment');
  assert.equal(r.order.fee, 45);
});

test('orders without an email are never emailed', () => {
  const { gas, key } = ready();
  gas.call(dm(key));
  assert.equal(gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' }).emailed, undefined);
  assert.equal(gas.mail.length, 0);
  const r = gas.call({ action: 'sendInvoice', key, invoice: 'SJ-0001' });
  assert.equal(r.error, 'invalid');
  assert.match(r.message, /no email address/);
});

test('Greg can email an invoice again, but not for a cancelled or unknown order', () => {
  const { gas, key } = ready();
  gas.call(order());
  gas.mail.length = 0;
  gas.clock.now += 600 * 1000;
  const r = gas.call({ action: 'sendInvoice', key, invoice: 'sj-0001' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.emailedOn, '2026-10-28 15:51');
  assert.equal(gas.rows('Orders')[0]['Invoice emailed'], '2026-10-28 15:51');
  assert.equal(gas.mail.length, 1);
  assert.equal(gas.mail[0].subject, 'Supa Juice invoice SJ-0001');

  gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Cancelled' });
  assert.match(gas.call({ action: 'sendInvoice', key, invoice: 'SJ-0001' }).message, /cancelled/);
  assert.equal(gas.call({ action: 'sendInvoice', key, invoice: 'SJ-0404' }).error, 'not_found');
});

test('a failed invoice email does not fail the order, and a resend says it failed', () => {
  const { gas, key } = ready();
  gas.mailQuota.left = 1; // enough for Greg's alert only
  const r = gas.call(order());
  assert.equal(r.ok, true);
  assert.equal(r.emailed, false);
  assert.equal(r.order.emailedOn, '');
  assert.equal(gas.rows('Orders')[0]['Invoice emailed'], '');
  assert.ok(gas.errors.some((e) => e.includes('Invoice email failed for SJ-0001')));
  const again = gas.call({ action: 'sendInvoice', key, invoice: 'SJ-0001' });
  assert.equal(again.error, 'email_failed');
  assert.equal(gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' }).ok, true, 'marking paid still works');
});

test('customer text in the PDF is shown as text, never as markup', () => {
  const { gas } = ready();
  gas.call(order({ name: '<img src=x onerror=alert(1)>', address: '"1 & 2" <b>St</b>' }));
  const html = gas.mail[1].attachments[0].getDataAsString();
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('<b>'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('&quot;1 &amp; 2&quot; &lt;b&gt;St&lt;/b&gt;'));
});

test('rows written before the email columns existed still list and change status', () => {
  const { gas, key } = ready();
  const sheet = gas.sheet('Orders');
  sheet.getRange(2, 1, 1, 15).setValues([[
    'SJ-0001', '2026-10-27 10:00', 'kiosk', 'Old Row', '@old', '1 Old St', '',
    1, 40, 30, 70, 'Awaiting payment', '', '', 'req_old_0001'
  ]]);
  const listed = gas.call({ action: 'list', key }).orders[0];
  assert.equal(listed.email, '');
  assert.equal(listed.emailedOn, '');
  assert.equal(gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' }).emailed, undefined);
  assert.equal(gas.call(order()).order.invoice, 'SJ-0002');
});

test('list returns orders and the admin config with bank details', () => {
  const { gas, key } = ready();
  gas.call(order());
  gas.call(dm(key));
  const r = gas.call({ action: 'list', key });
  assert.equal(r.ok, true);
  assert.equal(r.orders.length, 2);
  assert.equal(r.orders[0].invoice, 'SJ-0001');
  assert.equal(r.config.bank.number, '0012345678');
  assert.equal(r.config.prefix, 'SJ');
  assert.equal(r.config.ready, true);
  assert.ok(!('requestId' in r.orders[0]));
});

test('status changes follow the allowed moves and keep the dates right', () => {
  const { gas, key } = ready();
  gas.call(order());
  const set = (status) => gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status });

  // not allowed straight from Awaiting payment to Delivered
  let r = set('Delivered');
  assert.equal(r.error, 'invalid');

  gas.clock.now += 3600 * 1000;
  r = set('Paid');
  assert.equal(r.ok, true);
  assert.equal(r.order.status, 'Paid');
  assert.equal(r.order.paidOn, '2026-10-28 16:41');
  assert.equal(r.order.deliveredOn, '');

  gas.clock.now += 3600 * 1000;
  r = set('Delivered');
  assert.equal(r.order.status, 'Delivered');
  assert.equal(r.order.paidOn, '2026-10-28 16:41');
  assert.equal(r.order.deliveredOn, '2026-10-28 17:41');

  // undo delivered: back to Paid, original paid date kept
  r = set('Paid');
  assert.equal(r.order.status, 'Paid');
  assert.equal(r.order.paidOn, '2026-10-28 16:41');
  assert.equal(r.order.deliveredOn, '');

  // undo paid: back to Awaiting, dates cleared
  r = set('Awaiting payment');
  assert.equal(r.order.status, 'Awaiting payment');
  assert.equal(r.order.paidOn, '');

  // cancel and reopen
  assert.equal(set('Cancelled').order.status, 'Cancelled');
  assert.equal(set('Paid').error, 'invalid');
  assert.equal(set('Awaiting payment').order.status, 'Awaiting payment');

  // same status again is a harmless no-op
  assert.equal(set('Awaiting payment').ok, true);

  const row = gas.rows('Orders')[0];
  assert.equal(row.Status, 'Awaiting payment');
  assert.equal(row['Paid on'], '');
});

test('status changes reject unknown orders and statuses', () => {
  const { gas, key } = ready();
  assert.equal(gas.call({ action: 'setStatus', key, invoice: 'SJ-9999', status: 'Paid' }).error, 'not_found');
  gas.call(order());
  assert.equal(gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Refunded' }).error, 'invalid');
  assert.equal(gas.call({ action: 'setStatus', key, invoice: 'sj-0001', status: 'Paid' }).ok, true, 'invoice lookup ignores case');
});

test('settings are validated, whitelisted and stored as text', () => {
  const { gas, key } = ready();
  const bad = [
    { price: 'abc' }, { price: '-5' }, { price: '4O' }, { price: '1-2' }, { delivery_fee: '-1' }, { max_quantity: '0' }, { max_quantity: '2.5' },
    { invoice_prefix: 'TOO-LONG!' }, { alert_email: 'not an email' }, { brand_name: '  ' }
  ];
  for (const values of bad) {
    const r = gas.call({ action: 'saveSettings', key, values });
    assert.equal(r.ok, false, JSON.stringify(values));
    assert.equal(r.error, 'invalid', JSON.stringify(values));
  }
  const r = gas.call({
    action: 'saveSettings', key,
    values: { price: 'R42,50', invoice_prefix: 'bib', brand_name: 'Supa Juice Co', max_quantity: '10', evil_key: 'x', account_number: '0099887766' }
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.values.price, '42.5');
  assert.equal(r.values.invoice_prefix, 'BIB');
  assert.equal(r.values.account_number, '0099887766');
  assert.ok(!('evil_key' in r.values));
  assert.ok(!gas.rows('Settings').some((row) => row.Key === 'evil_key'));
  assert.equal(r.config.price, 42.5);
  assert.equal(r.config.maxQty, 10);

  // new prefix applies to the next order
  assert.equal(gas.call(order({ qty: 1, expectedTotal: 72.5 })).order.invoice, 'BIB-0001');
});

test('a setting that starts with = is stored as text', () => {
  const { gas, key } = ready();
  gas.call({ action: 'saveSettings', key, values: { payment_note: '=HYPERLINK("http://evil.example")' } });
  const settings = gas.sheet('Settings');
  const keys = gas.rows('Settings').map((r) => r.Key);
  const row = keys.indexOf('payment_note') + 2;
  assert.equal(settings.cells.get(row + ',2').formula, false);
});

test('a missing settings row is added when saved', () => {
  const { gas, key } = ready();
  const settings = gas.sheet('Settings');
  const keys = gas.rows('Settings').map((r) => r.Key);
  const row = keys.indexOf('account_type') + 2;
  for (const k of [...settings.cells.keys()]) if (k.startsWith(row + ',')) settings.cells.delete(k);
  assert.equal(gas.call({ action: 'getSettings', key }).values.account_type, '');
  gas.call({ action: 'saveSettings', key, values: { account_type: 'Savings' } });
  assert.equal(gas.call({ action: 'getSettings', key }).values.account_type, 'Savings');
});

test('bad requests do not crash the endpoint', () => {
  const { gas, key } = ready();
  assert.equal(gas.raw('not json').error, 'bad_request');
  assert.equal(gas.raw('').error, 'bad_request');
  assert.equal(gas.raw('"just a string"').error, 'bad_request');
  assert.equal(gas.raw('null').error, 'bad_request');
  assert.equal(gas.call({ action: 'nonsense' }).error, 'unauthorized');
  assert.equal(gas.call({ action: 'nonsense', key }).error, 'bad_request');
});

test('an unexpected failure returns a generic error and is logged, not leaked', () => {
  const gas = createGas(); // no setup: the tabs do not exist
  const r = gas.call({ action: 'config' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'not_ready');
  const { gas: g2 } = ready();
  g2.ctx.SpreadsheetApp.getActiveSpreadsheet = () => { throw new Error('secret internals'); };
  const r2 = g2.call({ action: 'config' });
  assert.equal(r2.error, 'server_error');
  assert.ok(!JSON.stringify(r2).includes('secret'));
  assert.ok(g2.errors.some((e) => e.includes('secret internals')));
});

test('opening the web app address shows it is alive, and config can be read with GET', () => {
  const { gas } = ready();
  assert.deepEqual(gas.get({}), { ok: true, service: 'orders' });
  assert.equal(gas.get({ action: 'config' }).config.price, 40);
});

test('a failing alert email does not fail the order', () => {
  const { gas } = ready();
  gas.ctx.MailApp.sendEmail = () => { throw new Error('quota'); };
  const r = gas.call(order());
  assert.equal(r.ok, true);
  assert.ok(gas.errors.some((e) => e.includes('Alert email failed')));
  assert.ok(gas.errors.some((e) => e.includes('Invoice email failed')));
});

test('no alert email address means no email', () => {
  const { gas, key } = ready();
  gas.call({ action: 'saveSettings', key, values: { alert_email: '' } });
  gas.call(order());
  assert.equal(gas.mail.length, 1, 'only the customer invoice');
  assert.equal(gas.mail[0].to, 'jane@example.com');
  assert.equal(gas.mail[0].replyTo, undefined);
});

// ---------------------------------------------------------------------------
// Order page photo
// ---------------------------------------------------------------------------

// A fake image of the given size whose first bytes say what it is.
function image(type, bytes) {
  const head = { jpeg: [0xff, 0xd8, 0xff, 0xe0], png: [0x89, 0x50, 0x4e, 0x47], webp: [0x52, 0x49, 0x46, 0x46] }[type];
  const buf = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) buf[i] = (i * 7 + 3) % 256;
  head.forEach((b, i) => { buf[i] = b; });
  return buf.toString('base64');
}

test('there is no photo until Greg adds one, and adding one needs the key', () => {
  const { gas } = ready();
  assert.equal(gas.call({ action: 'config' }).config.photo, null);
  assert.deepEqual(gas.call({ action: 'photo' }), { ok: true, photo: null });
  const r = gas.call({ action: 'setPhoto', type: 'image/jpeg', data: image('jpeg', 1000) });
  assert.equal(r.error, 'unauthorized');
  assert.equal(r.ok, false);
  assert.equal(gas.call({ action: 'removePhoto' }).error, 'unauthorized');
  assert.equal(gas.sheet('Photo'), null);
});

test('a photo is stored in a hidden tab in pieces and comes back exactly as sent', () => {
  const { gas, key } = ready();
  const data = image('jpeg', 300 * 1024); // about 400,000 characters of base64
  const r = gas.call({ action: 'setPhoto', key, type: 'image/jpeg', data: 'data:image/jpeg;base64,' + data, alt: 'Runner holding a gel sachet' });
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 200));
  assert.match(r.photo.version, /^[0-9a-f]{12}$/);
  assert.equal(r.photo.alt, 'Runner holding a gel sachet');

  const sheet = gas.sheet('Photo');
  assert.equal(sheet.isSheetHidden(), true);
  const pieces = sheet.getLastRow() - 2;
  assert.ok(pieces >= 9, 'split across ' + pieces + ' cells');
  for (let row = 3; row < 3 + pieces; row++) assert.ok(String(sheet.cells.get(row + ',1').v).length <= 50000);

  const back = gas.call({ action: 'photo' }).photo;
  assert.equal(back.data, data);
  assert.equal(back.type, 'image/jpeg');
  assert.equal(back.version, r.photo.version);
  assert.deepEqual(gas.call({ action: 'config' }).config.photo, { version: r.photo.version, alt: 'Runner holding a gel sachet' });
  assert.deepEqual(gas.call({ action: 'list', key }).config.photo, r.photo, 'the admin page sees it too');
});

test('photo pieces are stored as text, so one starting with + or / is never read as a formula', () => {
  const { gas, key } = ready();
  // Base64 uses + and /, and any piece after the first can start with one of them.
  const r = gas.call({ action: 'setPhoto', key, type: 'image/png', data: image('png', 46000 * 3) });
  assert.equal(r.ok, true);
  const sheet = gas.sheet('Photo');
  assert.ok(sheet.getLastRow() >= 5);
  for (let row = 2; row <= sheet.getLastRow(); row++) {
    const cell = sheet.cells.get(row + ',1');
    assert.equal(cell.fmt, '@', 'row ' + row + ' is a text cell');
    assert.equal(cell.formula, false);
  }
  assert.equal(gas.call({ action: 'photo' }).photo.data, image('png', 46000 * 3));
});

test('a new photo replaces the old one completely and gets a new version', () => {
  const { gas, key } = ready();
  const first = gas.call({ action: 'setPhoto', key, type: 'image/jpeg', data: image('jpeg', 200 * 1024) }).photo;
  const small = image('webp', 5000);
  const second = gas.call({ action: 'setPhoto', key, type: 'image/webp', data: small, alt: 'New' }).photo;
  assert.notEqual(second.version, first.version);
  assert.equal(gas.sheet('Photo').getLastRow(), 3, 'old pieces cleared');
  const back = gas.call({ action: 'photo' }).photo;
  assert.equal(back.data, small);
  assert.equal(back.type, 'image/webp');
});

test('the description can be changed without sending the photo again', () => {
  const { gas, key } = ready();
  assert.match(gas.call({ action: 'setPhoto', key, alt: 'Nothing yet' }).message, /Add a photo first/);
  const first = gas.call({ action: 'setPhoto', key, type: 'image/jpeg', data: image('jpeg', 2000), alt: 'Old' }).photo;
  const r = gas.call({ action: 'setPhoto', key, alt: 'Sachets on a trail' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.photo, { version: first.version, alt: 'Sachets on a trail' }, 'same version, so phones keep their saved copy');
  assert.equal(gas.call({ action: 'photo' }).photo.data, image('jpeg', 2000));
});

test('files that are not images, or too big, are refused and nothing changes', () => {
  const { gas, key } = ready();
  const ok = gas.call({ action: 'setPhoto', key, type: 'image/jpeg', data: image('jpeg', 1000) }).photo;
  const bad = [
    [{ type: 'image/gif', data: image('jpeg', 1000) }, /JPEG, PNG or WebP/],
    [{ type: 'text/html', data: Buffer.from('<script>').toString('base64') }, /JPEG, PNG or WebP/],
    [{ type: 'image/png', data: image('jpeg', 1000) }, /not a JPEG, PNG or WebP/],
    [{ type: 'image/jpeg', data: Buffer.from('MZ this is a program').toString('base64') }, /not a JPEG, PNG or WebP/],
    [{ type: 'image/jpeg', data: 'not base64 at all!' }, /could not be read/],
    [{ type: 'image/jpeg', data: image('jpeg', 700 * 1024) }, /too large/]
  ];
  for (const [over, message] of bad) {
    const r = gas.call(Object.assign({ action: 'setPhoto', key }, over));
    assert.equal(r.error, 'invalid', JSON.stringify(over).slice(0, 80));
    assert.match(r.message, message);
  }
  assert.equal(gas.call({ action: 'photo' }).photo.version, ok.version, 'the old photo is still there');
});

test('removing the photo takes it off the order page', () => {
  const { gas, key } = ready();
  assert.equal(gas.call({ action: 'removePhoto', key }).ok, true, 'removing when there is none is fine');
  gas.call({ action: 'setPhoto', key, type: 'image/jpeg', data: image('jpeg', 100 * 1024) });
  const r = gas.call({ action: 'removePhoto', key });
  assert.deepEqual(r, { ok: true, photo: null });
  assert.equal(gas.call({ action: 'config' }).config.photo, null);
  assert.equal(gas.call({ action: 'photo' }).photo, null);
  // And a new one can be added afterwards.
  assert.equal(gas.call({ action: 'setPhoto', key, type: 'image/jpeg', data: image('jpeg', 1000) }).ok, true);
});

test('a broken Photo tab, for example edited by hand, means no photo instead of an error', () => {
  const { gas, key } = ready();
  gas.call({ action: 'setPhoto', key, type: 'image/jpeg', data: image('jpeg', 1000) });
  gas.sheet('Photo').getRange(2, 1).setValue('{oops');
  assert.equal(gas.call({ action: 'config' }).config.photo, null);
  assert.equal(gas.call({ action: 'photo' }).photo, null);
  assert.equal(gas.call(order()).ok, true, 'orders still work');
});

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

const COLLECT_NOTE = 'Sea Point. We DM you to arrange a time.';

function readyWithCollection() {
  const env = ready();
  const r = env.gas.call({ action: 'saveSettings', key: env.key, values: { collection_note: COLLECT_NOTE } });
  assert.equal(r.ok, true, JSON.stringify(r));
  return env;
}

test('collection is always offered, at Sea Point until Greg names another place', () => {
  const { gas, key } = ready();
  assert.equal(gas.call({ action: 'config' }).config.collectNote, 'Sea Point');
  const r = gas.call(order({ collect: true, address: '', qty: 3, expectedTotal: 120, collectAt: '2026-10-29 17:00' }));
  assert.equal(r.ok, true, JSON.stringify(r));
  gas.call({ action: 'saveSettings', key, values: { collection_note: COLLECT_NOTE } });
  assert.equal(gas.call({ action: 'config' }).config.collectNote, COLLECT_NOTE);
  assert.equal(gas.call({ action: 'saveSettings', key, values: { collection_note: '' } }).error, 'invalid', 'it cannot be switched off');
});

test('a collection order has no delivery fee and needs no address', () => {
  const { gas } = readyWithCollection();
  // 3 x R40, no R30 delivery fee.
  const r = gas.call(order({ collect: true, address: '', areaConfirmed: false, qty: 3, expectedTotal: 120, collectAt: '2026-10-29 17:00' }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.collect, true);
  assert.equal(r.order.fee, 0);
  assert.equal(r.order.total, 120);
  assert.equal(r.collectNote, COLLECT_NOTE);
  const row = gas.rows('Orders')[0];
  assert.equal(row.Collect, 'yes');
  assert.equal(row['Delivery fee'], 0);

  // The customer's invoice says where to collect, and Greg's alert says it is a collection.
  const invoice = gas.mail.find((m) => m.to === 'jane@example.com');
  assert.match(invoice.body, /3 x Running gel sachet @ R40 = R120\nCollection: free\nTotal due: R120/);
  assert.match(invoice.body, /Collecting: Thu 29 Oct, 17:00, Sea Point\. We DM you to arrange a time\./);
  const html = invoice.attachments[0].getDataAsString();
  assert.ok(html.includes('Collecting:') && html.includes('Sea Point') && !html.includes('Deliver to'));
  const alert = gas.mail.find((m) => m.to === 'greg@example.com');
  assert.match(alert.body, /Collects: Thu 29 Oct, 17:00, Sea Point/);
});

test('a page that shows the delivery total cannot slip in a collection order, or the other way round', () => {
  const { gas } = readyWithCollection();
  // Collection chosen but the delivery total sent: the totals do not match, so the order is refused.
  assert.equal(gas.call(order({ collect: true, qty: 3, expectedTotal: 150, collectAt: '2026-10-29 17:00' })).error, 'price_changed');
  assert.equal(gas.call(order({ collect: false, qty: 3, expectedTotal: 120 })).error, 'price_changed');
  // Anything other than true means delivery.
  const r = gas.call(order({ collect: 'yes', qty: 3, expectedTotal: 150 }));
  assert.equal(r.order.collect, false);
  assert.equal(r.order.fee, 30);
});

test('delivery orders need an address, and no longer a delivery-area tick', () => {
  const { gas } = readyWithCollection();
  assert.match(gas.call(order({ address: '' })).message, /delivery address/);
  const r = gas.call(order({ areaConfirmed: undefined }));
  assert.equal(r.ok, true, 'Greg checks the address himself');
});

test('Greg can enter a collection order by DM without picking a time', () => {
  const { gas, key } = ready();
  const r = gas.call(dm(key, { collect: true, qty: 2 }));
  assert.equal(r.ok, true);
  assert.equal(r.order.total, 80);
  assert.equal(r.order.collect, true);
});

// ---------------------------------------------------------------------------
// Editing an order
// ---------------------------------------------------------------------------

const edit = (key, over) => Object.assign({
  action: 'editOrder', key, invoice: 'SJ-0001', name: 'Jane Doe', contact: '@jane', email: 'jane@example.com',
  address: '12 Beach Rd, Sea Point', notes: '', qty: 3, collect: false, price: '40', fee: '30', sendInvoice: false
}, over);

test('Greg can change everything on an unpaid order, and the total is worked out again', () => {
  const { gas, key } = ready();
  gas.call(order());
  gas.clock.now += 3600 * 1000;
  const r = gas.call(edit(key, {
    name: 'Jane Smith', contact: '082 555 0000', email: 'jane.smith@example.com', address: '1 Long St, Gardens',
    notes: 'Ring the bell', qty: 5, price: '35.50', fee: '20'
  }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.emailed, undefined, 'not emailed unless asked');
  const o = r.order;
  assert.equal(o.invoice, 'SJ-0001', 'same invoice number');
  assert.deepEqual([o.name, o.contact, o.email, o.address, o.notes], ['Jane Smith', '082 555 0000', 'jane.smith@example.com', '1 Long St, Gardens', 'Ring the bell']);
  assert.deepEqual([o.qty, o.price, o.fee, o.total], [5, 35.5, 20, 197.5]);
  assert.equal(o.status, 'Awaiting payment');
  assert.equal(o.created, '2026-10-28 15:41', 'the order date does not change');
  assert.equal(o.editedOn, '2026-10-28 16:41');

  const row = gas.rows('Orders')[0];
  assert.equal(row.Total, 197.5);
  assert.equal(row['Edited on'], '2026-10-28 16:41');
  assert.equal(gas.rows('Orders').length, 1, 'no new row');
});

test('switching an order to collection takes the delivery fee off, whatever fee is sent', () => {
  const { gas, key } = ready();
  gas.call(order());
  const r = gas.call(edit(key, { collect: true, fee: '30', address: '' }));
  assert.equal(r.order.collect, true);
  assert.equal(r.order.fee, 0);
  assert.equal(r.order.total, 120);
  // And back to delivery with a fee Greg chooses.
  const back = gas.call(edit(key, { collect: false, fee: '45' }));
  assert.equal(back.order.fee, 45);
  assert.equal(back.order.total, 165);
});

test('a price of 0 is allowed, for example a free sample', () => {
  const { gas, key } = ready();
  gas.call(order());
  const r = gas.call(edit(key, { price: '0', fee: '0' }));
  assert.equal(r.ok, true);
  assert.equal(r.order.total, 0);
});

test('the updated invoice is emailed only when Greg asks and the order has an email', () => {
  const { gas, key } = ready();
  gas.call(order());
  gas.mail.length = 0;
  const r = gas.call(edit(key, { qty: 4, sendInvoice: true }));
  assert.equal(r.emailed, true);
  assert.equal(gas.mail.length, 1);
  assert.match(gas.mail[0].body, /4 x Running gel sachet @ R40 = R160\nDelivery: R30\nTotal due: R190/);
  assert.equal(gas.call(edit(key, { email: '', sendInvoice: true })).emailed, undefined, 'no address, no email');
  assert.equal(gas.mail.length, 1);
});

test('only orders waiting for payment can be edited', () => {
  const { gas, key } = ready();
  gas.call(order());
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' });
  const r = gas.call(edit(key, { qty: 9 }));
  assert.equal(r.error, 'invalid');
  assert.match(r.message, /SJ-0001 is Paid\. Only new requests and orders waiting for payment can be edited/);
  assert.equal(gas.rows('Orders')[0].Qty, 3, 'unchanged');
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Cancelled' });
  assert.equal(gas.call(edit(key)).error, 'invalid');
  assert.equal(gas.call(edit(key, { invoice: 'SJ-0404' })).error, 'not_found');
});

test('edits are checked like new orders, and nothing is saved when one is wrong', () => {
  const { gas, key } = ready();
  gas.call(order());
  const bad = [
    [{ name: ' ' }, /name/],
    [{ email: 'nope' }, /email address/],
    [{ qty: 0 }, /quantity/],
    [{ qty: 2.5 }, /quantity/],
    [{ qty: 21 }, /most one order/],
    [{ price: 'abc' }, /Price per sachet/],
    [{ price: '-1' }, /Price per sachet/],
    [{ fee: 'R abc' }, /Delivery fee/]
  ];
  for (const [over, message] of bad) {
    const r = gas.call(edit(key, over));
    assert.equal(r.error, 'invalid', JSON.stringify(over));
    assert.match(r.message, message);
  }
  const row = gas.rows('Orders')[0];
  assert.equal(row.Name, 'Jane Doe');
  assert.equal(row['Edited on'], '');
  assert.equal(gas.call(Object.assign(edit(key), { key: 'wrong' })).error, 'unauthorized');
});

test('edited text can never become a formula', () => {
  const { gas, key } = ready();
  gas.call(order());
  gas.call(edit(key, { name: '=HYPERLINK("http://evil.example")', notes: '+1', address: '@x' }));
  const sheet = gas.sheet('Orders');
  for (const col of [4, 6, 7]) assert.equal(sheet.cells.get('2,' + col).formula, false, 'column ' + col);
});

test('rows from before these columns existed can still be edited', () => {
  const { gas, key } = ready();
  gas.sheet('Orders').getRange(2, 1, 1, 15).setValues([[
    'SJ-0001', '2026-10-27 10:00', 'kiosk', 'Old Row', '@old', '1 Old St', '',
    1, 40, 30, 70, 'Awaiting payment', '', '', 'req_old_0001'
  ]]);
  const listed = gas.call({ action: 'list', key }).orders[0];
  assert.equal(listed.collect, false);
  assert.equal(listed.editedOn, '');
  const r = gas.call(edit(key, { name: 'Old Row', qty: 2, email: '' }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.total, 110);
});

// ---------------------------------------------------------------------------
// Delivery requests: Greg confirms the fee for each delivery
// ---------------------------------------------------------------------------

function readyQuote() {
  const env = ready();
  const r = env.gas.call({ action: 'saveSettings', key: env.key, values: { delivery_quote: 'yes', collection_note: 'Sea Point. We DM you.' } });
  assert.equal(r.ok, true, JSON.stringify(r));
  return env;
}

// What the order page sends for a delivery when the fee is confirmed later: the sachets only.
const request = (over) => order(Object.assign({ expectedTotal: 120 }, over));

test('a new setup confirms delivery fees per order, and the order page is told', () => {
  const gas = createGas();
  gas.run('setup()');
  assert.equal(gas.rows('Settings').find((r) => r.Key === 'delivery_quote').Value, 'yes');
  const { gas: g2 } = readyQuote();
  assert.equal(g2.call({ action: 'config' }).config.quote, true);
  assert.equal(g2.call({ action: 'saveSettings', key: g2.key(), values: { delivery_quote: 'maybe' } }).error, 'invalid');
});

test('a delivery order becomes a request: no fee, no bank details, no customer email', () => {
  const { gas } = readyQuote();
  const r = gas.call(request());
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.status, 'New request');
  assert.equal(r.order.invoice, 'SJ-0001');
  assert.equal(r.order.total, 120, 'sachets only, until the fee is set');
  assert.equal(r.bank, null);
  assert.equal(r.paymentNote, '');
  assert.equal(r.emailed, undefined);
  assert.ok(!JSON.stringify(r).includes('0012345678'), 'no bank details anywhere');

  const row = gas.rows('Orders')[0];
  assert.equal(row.Status, 'New request');
  assert.equal(row['Delivery fee'], '', 'the fee is blank until Greg sets it');

  // Only Greg is emailed, and asked to set the fee.
  assert.equal(gas.mail.length, 1);
  assert.equal(gas.mail[0].to, 'greg@example.com');
  assert.equal(gas.mail[0].subject, 'New request SJ-0001: 3 x Running gel sachet, set the delivery fee');
  assert.match(gas.mail[0].body, /Address: 12 Beach Rd, Sea Point/);
});

test('the order page must show the sachets-only total for a request', () => {
  const { gas } = readyQuote();
  assert.equal(gas.call(request({ expectedTotal: 150 })).error, 'price_changed', 'a page still adding the fee is told to reload');
});

test('collection orders skip the request and get the invoice straight away', () => {
  const { gas } = readyQuote();
  const r = gas.call(request({ collect: true, address: '', areaConfirmed: false, collectAt: '2026-10-29 17:00' }));
  assert.equal(r.order.status, 'Awaiting payment');
  assert.equal(r.order.total, 120);
  assert.equal(r.bank.number, '0012345678');
  assert.equal(r.emailed, true);
});

test('Greg sets the fee and accepts: the customer gets the invoice with the bank details', () => {
  const { gas, key } = readyQuote();
  gas.call(request());
  gas.mail.length = 0;
  const r = gas.call({ action: 'acceptOrder', key, invoice: 'sj-0001', fee: 'R45' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.status, 'Awaiting payment');
  assert.equal(r.order.fee, 45);
  assert.equal(r.order.total, 165);
  assert.equal(r.emailed, true);
  assert.equal(gas.mail.length, 1);
  assert.equal(gas.mail[0].to, 'jane@example.com');
  assert.match(gas.mail[0].body, /Delivery: R45\nTotal due: R165/);
  assert.match(gas.mail[0].body, /Account number: 0012345678/);
  assert.match(gas.mail[0].attachments[0].getDataAsString(), /R165/);
  const row = gas.rows('Orders')[0];
  assert.deepEqual([row.Status, row['Delivery fee'], row.Total], ['Awaiting payment', 45, 165]);

  // From here it is an ordinary order.
  assert.equal(gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' }).order.status, 'Paid');
});

test('accepting checks the fee and only works on new requests', () => {
  const { gas, key } = readyQuote();
  gas.call(request());
  for (const fee of ['', 'abc', '-5', undefined]) {
    assert.equal(gas.call({ action: 'acceptOrder', key, invoice: 'SJ-0001', fee }).error, 'invalid', String(fee));
  }
  assert.equal(gas.rows('Orders')[0].Status, 'New request');
  assert.equal(gas.call({ action: 'acceptOrder', key, invoice: 'SJ-0001', fee: '0' }).order.total, 120, 'free delivery is fine');
  assert.match(gas.call({ action: 'acceptOrder', key, invoice: 'SJ-0001', fee: '10' }).message, /Only new requests can be accepted/);
  assert.equal(gas.call({ action: 'acceptOrder', key, invoice: 'SJ-0404', fee: '10' }).error, 'not_found');
  assert.equal(gas.call({ action: 'acceptOrder', invoice: 'SJ-0001', fee: '10' }).error, 'unauthorized');
});

test('a request cannot be marked paid, emailed an invoice, or slip past acceptance', () => {
  const { gas, key } = readyQuote();
  gas.call(request());
  assert.equal(gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' }).error, 'invalid');
  assert.equal(gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Awaiting payment' }).error, 'invalid');
  assert.match(gas.call({ action: 'sendInvoice', key, invoice: 'SJ-0001' }).message, /Accept it first/);
});

test('Greg can edit a request before accepting it; the fee stays open and nothing is emailed', () => {
  const { gas, key } = readyQuote();
  gas.call(request());
  gas.mail.length = 0;
  const r = gas.call({
    action: 'editOrder', key, invoice: 'SJ-0001', name: 'Jane Doe', contact: '', email: 'jane@example.com',
    address: '99 Far Away Rd', notes: '', qty: 4, collect: false, price: '40', fee: '999', sendInvoice: true
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.status, 'New request');
  assert.equal(r.order.total, 160);
  assert.equal(gas.rows('Orders')[0]['Delivery fee'], '');
  assert.equal(r.emailed, undefined);
  assert.equal(gas.mail.length, 0);
});

test('declining cancels the request and emails the customer the reason', () => {
  const { gas, key } = readyQuote();
  gas.call(request());
  gas.mail.length = 0;
  const r = gas.call({ action: 'declineOrder', key, invoice: 'SJ-0001', reason: 'We do not deliver that far yet. You are welcome to collect in Sea Point.' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.status, 'Cancelled');
  assert.equal(r.emailed, true);
  const m = gas.mail[0];
  assert.equal(m.to, 'jane@example.com');
  assert.equal(m.subject, 'Supa Juice order SJ-0001');
  assert.equal(m.replyTo, 'greg@example.com');
  assert.match(m.body, /Sorry, we cannot fill your order SJ-0001\.\n\nWe do not deliver that far yet/);
  assert.match(m.body, /There is nothing to pay/);
  assert.equal(m.attachments, undefined, 'no invoice');

  // It can be reopened like any cancelled order, and only requests can be declined.
  assert.equal(gas.call({ action: 'declineOrder', key, invoice: 'SJ-0001' }).error, 'invalid');
  assert.equal(gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Awaiting payment' }).ok, true);
});

test('declining without a reason, or for a customer without email, still works', () => {
  const { gas, key } = readyQuote();
  gas.call(request());
  const r = gas.call({ action: 'declineOrder', key, invoice: 'SJ-0001' });
  assert.equal(r.emailed, true);
  assert.doesNotMatch(gas.mail[gas.mail.length - 1].body, /\n\n\n/);
  gas.mailQuota.left = 0;
  gas.call(request({ requestId: 'req_second_0001' }));
  assert.equal(gas.call({ action: 'declineOrder', key, invoice: 'SJ-0002' }).emailed, false, 'a failed email does not stop the decline');
  assert.equal(gas.rows('Orders')[1].Status, 'Cancelled');
});

test('Greg can set the delivery fee on a DM order himself', () => {
  const { gas, key } = readyQuote();
  const r = gas.call(dm(key, { qty: 2, fee: '55' }));
  assert.equal(r.order.status, 'Awaiting payment', 'DM orders never need accepting');
  assert.equal(r.order.fee, 55);
  assert.equal(r.order.total, 135);
  assert.equal(gas.call(dm(key, { qty: 2 })).order.fee, 30, 'no fee given: the usual fee');
  assert.equal(gas.call(dm(key, { fee: 'lots' })).error, 'invalid');
  // The order page cannot choose its own fee.
  const kiosk = gas.call(request({ fee: '0' }));
  assert.equal(kiosk.order.status, 'New request');
});

test('with fees confirmed per order switched off, delivery is charged straight away as before', () => {
  const { gas, key } = readyQuote();
  gas.call({ action: 'saveSettings', key, values: { delivery_quote: 'no' } });
  const r = gas.call(order());
  assert.equal(r.order.status, 'Awaiting payment');
  assert.equal(r.order.total, 150);
});

// ---------------------------------------------------------------------------
// Collection times and calendar invites
// ---------------------------------------------------------------------------
// The mock clock is Wed 28 Oct 2026, 15:41 in Cape Town. Customers can book the next 30 days
// (29 Oct to 27 Nov). Until Greg ticks dates, those are Monday to Saturday. The other defaults
// are 17:00 to 19:00, 30 minutes each, one customer per time.

const TOMORROW = '2026-10-29';
const pickup = (over) => order(Object.assign({ collect: true, address: '', qty: 3, expectedTotal: 120, collectAt: TOMORROW + ' 17:00' }, over));
const slotsOf = (gas) => gas.call({ action: 'config' }).config.collectSlots;
const timesOn = (gas, date) => (slotsOf(gas).find((d) => d.date === date) || { times: [] }).times;
const invite = (m) => (m.attachments || []).find((a) => a.getName() === 'invite.ics');

test('collection times start tomorrow, cover 30 days, and follow Greg\'s hours', () => {
  const { gas } = ready();
  const slots = slotsOf(gas);
  assert.equal(slots[0].date, TOMORROW, 'never today');
  assert.equal(slots[0].label, 'Thu 29 Oct');
  assert.deepEqual(slots[0].times, ['17:00', '17:30', '18:00', '18:30'], 'the last time ends at 19:00');
  assert.equal(slots.length, 26, '30 days without the four Sundays, until Greg ticks his own dates');
  assert.ok(!slots.some((d) => d.label.startsWith('Sun')));
  assert.equal(slots[slots.length - 1].date, '2026-11-27');
  assert.equal(gas.call({ action: 'config' }).config.collectAhead, 30);

  // The default moves on with the calendar while no dates are ticked.
  gas.clock.now += 2 * 86400000;
  assert.equal(slotsOf(gas)[0].date, '2026-10-31');
  assert.equal(slotsOf(gas).slice(-1)[0].date, '2026-11-28');
});

test('customers see only the dates Greg ticks, and ticked dates run out as days pass', () => {
  const { gas, key } = ready();
  const r = gas.call({ action: 'saveSettings', key, values: { collection_dates: '2026-11-03, 2026-11-01,2026-10-30', collection_hours: '9:00-10:00', collection_slot_minutes: '60' } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.values.collection_dates, '2026-10-30,2026-11-01,2026-11-03', 'kept in date order');
  assert.equal(r.values.collection_hours, '09:00-10:00');
  assert.deepEqual(slotsOf(gas), [
    { date: '2026-10-30', label: 'Fri 30 Oct', times: ['09:00'] },
    { date: '2026-11-01', label: 'Sun 1 Nov', times: ['09:00'] },
    { date: '2026-11-03', label: 'Tue 3 Nov', times: ['09:00'] }
  ]);
  assert.equal(r.config.collectDatesLeft, 3);
  assert.equal(r.config.collectLastDate, '2026-11-03');
  assert.equal(r.config.collectWindow.length, 30);
  assert.deepEqual(r.config.collectWindow[0], { date: TOMORROW, label: 'Thu 29 Oct', weekday: 4 });

  // Four days on it is 1 Nov, so only 3 Nov can still be booked.
  gas.clock.now += 4 * 86400000;
  assert.deepEqual(slotsOf(gas).map((d) => d.date), ['2026-11-03']);
  gas.clock.now += 3 * 86400000;
  assert.deepEqual(slotsOf(gas), [], 'no dates left until Greg ticks more');
  const list = gas.call({ action: 'list', key });
  assert.equal(list.config.collectDatesLeft, 0);
});

test('each date can have its own From-To times, split into collection times', () => {
  const { gas, key } = ready();
  const r = gas.call({ action: 'saveSettings', key, values: {
    collection_dates: '2026-11-01 09:00-10:00, 2026-10-30 17:00-18:15 07:00-08:00 17:00-18:15,2026-11-03'
  } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.values.collection_dates, '2026-10-30 07:00-08:00 17:00-18:15,2026-11-01 09:00-10:00,2026-11-03',
    'in order, without repeats');
  // 30 minutes each, ending by To. 3 Nov on its own uses the usual times, 17:00 to 19:00.
  assert.deepEqual(slotsOf(gas), [
    { date: '2026-10-30', label: 'Fri 30 Oct', times: ['07:00', '07:30', '17:00', '17:30'] },
    { date: '2026-11-01', label: 'Sun 1 Nov', times: ['09:00', '09:30'] },
    { date: '2026-11-03', label: 'Tue 3 Nov', times: ['17:00', '17:30', '18:00', '18:30'] }
  ]);
  assert.equal(r.config.collectDatesLeft, 3);

  // Booking 07:00 fills it; the other times on that date stay.
  assert.equal(gas.call(pickup({ collectAt: '2026-10-30 07:00' })).ok, true);
  assert.deepEqual(timesOn(gas, '2026-10-30'), ['07:30', '17:00', '17:30']);
  assert.equal(gas.call(pickup({ name: 'Bob', collectAt: '2026-10-30 12:00' })).error, 'slot_taken', 'a time not offered that day');

  // Changing the usual times moves the dates that use them, and only those.
  gas.call({ action: 'saveSettings', key, values: { collection_hours: '08:00-09:00' } });
  assert.deepEqual(timesOn(gas, '2026-11-03'), ['08:00', '08:30']);
  assert.deepEqual(timesOn(gas, '2026-11-01'), ['09:00', '09:30']);

  // Overlapping times on one date do not repeat a time; times from an earlier version still work.
  gas.call({ action: 'saveSettings', key, values: { collection_dates: '2026-11-02 17:00-18:00 17:30-18:30,2026-11-04 17:30' } });
  assert.deepEqual(timesOn(gas, '2026-11-02'), ['17:00', '17:30', '18:00']);
  assert.deepEqual(timesOn(gas, '2026-11-04'), ['17:30']);

  for (const bad of ['2026-11-02 25:00-26:00', '2026-11-02 5pm', '2026-11-02 19:00-17:00', '2026-11-02 17:00-x']) {
    assert.equal(gas.call({ action: 'saveSettings', key, values: { collection_dates: bad } }).error, 'invalid', bad);
  }
  const short = gas.call({ action: 'saveSettings', key, values: { collection_dates: '2026-11-02 17:00-17:15' } });
  assert.equal(short.message, '17:00-17:15 on Mon 2 Nov is shorter than one collection time.');
  // The old single time 17:30 was saved as 17:30-18:00, which an hour no longer fits.
  assert.equal(gas.call({ action: 'saveSettings', key, values: { collection_slot_minutes: '60' } }).message,
    '17:30-18:00 on Wed 4 Nov is shorter than one collection time.');
});

test('Greg\'s old collection weekdays become the first ticked dates', () => {
  const { gas } = ready();
  const settings = gas.sheet('Settings');
  const row = settings.getLastRow() + 1;
  settings.getRange(row, 1, 1, 2).setValues([['collection_days', 'thu,fri']]);
  const dates = gas.call({ action: 'getSettings', key: gas.key() }).values.collection_dates.split(',');
  assert.deepEqual(dates.slice(0, 4), ['2026-10-29', '2026-10-30', '2026-11-05', '2026-11-06']);
  assert.equal(dates.length, 10);
  gas.run('setup()');
  assert.equal(gas.rows('Settings').find((r) => r.Key === 'collection_days').Note, 'No longer used. You can delete this row.');
});

test('collection is always on: a blank place or hours in the sheet fall back to the defaults', () => {
  const { gas } = ready();
  const settings = gas.sheet('Settings');
  const keys = gas.rows('Settings').map((r) => r.Key);
  for (const k of ['collection_note', 'collection_dates', 'collection_hours']) settings.getRange(keys.indexOf(k) + 2, 2).setValue('');
  const cfg = gas.call({ action: 'config' }).config;
  assert.equal(cfg.collectNote, 'Sea Point');
  assert.equal(cfg.collectSlots.length, 26);
  assert.equal(gas.call({ action: 'getSettings', key: gas.key() }).values.collection_note, 'Sea Point', 'the admin page shows the place in use');
  assert.equal(gas.call(pickup()).ok, true);
});

test('a booked time is taken off the order page, and booking it again is refused', () => {
  const { gas, key } = ready();
  const firstId = rid();
  const first = gas.call(pickup({ requestId: firstId }));
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.order.collectAt, TOMORROW + ' 17:00');
  assert.equal(gas.rows('Orders')[0]['Collect at'], TOMORROW + ' 17:00');
  assert.deepEqual(timesOn(gas, TOMORROW), ['17:30', '18:00', '18:30']);

  const again = gas.call(pickup({ name: 'Bob' }));
  assert.equal(again.error, 'slot_taken');
  assert.match(again.message, /just been taken/);
  assert.deepEqual(again.config.collectSlots[0].times, ['17:30', '18:00', '18:30'], 'the fresh times come back');
  assert.equal(gas.rows('Orders').length, 1, 'nothing written');

  // A retry of the first order is the same order, not a clash with itself.
  const retry = gas.call(pickup({ requestId: firstId }));
  assert.equal(retry.ok, true);
  assert.equal(retry.order.invoice, 'SJ-0001');
  assert.equal(gas.rows('Orders').length, 1);

  // Two per time: the second customer fits, the third does not.
  gas.call({ action: 'saveSettings', key, values: { collection_per_slot: '2' } });
  assert.equal(gas.call(pickup({ name: 'Bob' })).ok, true);
  assert.equal(gas.call(pickup({ name: 'Cat' })).error, 'slot_taken');
});

test('cancelling an order frees its collection time', () => {
  const { gas, key } = ready();
  gas.call(pickup());
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Cancelled' });
  assert.deepEqual(timesOn(gas, TOMORROW), ['17:00', '17:30', '18:00', '18:30']);
  assert.equal(gas.call(pickup({ name: 'Bob' })).ok, true);
});

test('customers must pick a real, offered collection time', () => {
  const { gas } = ready();
  assert.match(gas.call(pickup({ collectAt: undefined })).message, /pick a collection time/);
  assert.match(gas.call(pickup({ collectAt: 'tomorrow evening' })).message, /does not look right/);
  assert.match(gas.call(pickup({ collectAt: '2026-02-30 17:00' })).message, /does not look right/);
  for (const at of ['2026-10-28 17:00', TOMORROW + ' 17:15', TOMORROW + ' 19:00', '2026-11-01 17:00', '2026-11-28 17:00']) {
    assert.equal(gas.call(pickup({ collectAt: at })).error, 'slot_taken', at);
  }
  assert.equal(gas.rows('Orders').length, 0);
  // A delivery order ignores any time sent with it.
  assert.equal(gas.call(order({ collectAt: TOMORROW + ' 17:00' })).order.collectAt, '');
});

test('Greg can put a DM collection at any time, even a full one, or leave the time open', () => {
  const { gas, key } = ready();
  gas.call(pickup());
  const r = gas.call(dm(key, { collect: true, collectAt: TOMORROW + ' 17:00' }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.collectAt, TOMORROW + ' 17:00');
  assert.equal(gas.call(dm(key, { collect: true, collectAt: '2026-10-28 08:15' })).ok, true);
  assert.equal(gas.call(dm(key, { collect: true, collectAt: 'soon' })).error, 'invalid');
  assert.equal(gas.call(dm(key, { collect: true })).order.collectAt, '');
});

test('the invoices and Greg\'s alert say when and where to collect', () => {
  const { gas } = ready();
  gas.call(pickup());
  const invoice = gas.mail.find((m) => m.to === 'jane@example.com');
  assert.match(invoice.body, /Collecting: Thu 29 Oct, 17:00, Sea Point/);
  assert.ok(invoice.attachments[0].getDataAsString().includes('Thu 29 Oct, 17:00, Sea Point'));
  assert.equal(invite(invoice), undefined, 'no invite before payment');
  const alert = gas.mail.find((m) => m.to === 'greg@example.com');
  assert.match(alert.body, /Collects: Thu 29 Oct, 17:00, Sea Point/);
});

test('marking a collection paid emails the paid invoice with a calendar invite', () => {
  const { gas, key } = ready();
  gas.call({ action: 'saveSettings', key, values: { collection_note: 'Sea Point, Main Rd; gate 2' } });
  gas.call(pickup());
  gas.mail.length = 0;
  const paid = gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' });
  assert.equal(paid.emailed, true);
  assert.equal(gas.mail.length, 1, 'one email: the invite rides with the paid invoice');
  const m = gas.mail[0];
  assert.equal(m.subject, 'Supa Juice invoice SJ-0001 (paid)');
  assert.match(m.body, /calendar invite for your collection on Thu 29 Oct, 17:00/);
  assert.match(m.body, /https:\/\/calendar\.google\.com\/calendar\/render\?action=TEMPLATE&text=Collect%20Supa%20Juice%20order%20SJ-0001&dates=20261029T150000Z\/20261029T153000Z/);

  const ics = invite(m);
  assert.ok(ics, 'invite.ics attached');
  assert.match(ics.getContentType(), /^text\/calendar; .*method=REQUEST/);
  const text = ics.getDataAsString();
  assert.ok(text.endsWith('\r\n') && !/[^\r]\n/.test(text), 'lines end in CRLF');
  assert.ok(text.split('\r\n').every((l) => l.length <= 75), 'long lines are folded');
  const lines = text.replace(/\r\n /g, '').split('\r\n');
  for (const want of [
    'METHOD:REQUEST', 'UID:SJ-0001@supajuice.github.io',
    'DTSTART:20261029T150000Z', 'DTEND:20261029T153000Z', // 17:00 to 17:30 in Cape Town
    'SUMMARY:Collect Supa Juice order SJ-0001', 'LOCATION:Sea Point\\, Main Rd\\; gate 2', 'STATUS:CONFIRMED',
    'ORGANIZER;CN="Supa Juice":mailto:greg@example.com', 'TRIGGER:-PT1H'
  ]) assert.ok(lines.includes(want), want + '\n' + text);
  assert.ok(lines.some((l) => /^ATTENDEE;CN="Jane Doe";.*:mailto:jane@example\.com$/.test(l)));
});

test('the collection street address is kept off the order page and emailed once the order is placed', () => {
  const { gas, key } = ready();
  const ADDRESS = '1 Example Road, Sea Point';
  assert.equal(gas.call({ action: 'saveSettings', key, values: { collection_address: ADDRESS } }).ok, true);
  const placed = gas.call(pickup());
  assert.ok(!JSON.stringify(placed).includes('Example Road'), 'not in the order response');
  assert.ok(!JSON.stringify(gas.call({ action: 'config' })).includes('Example Road'), 'not on the order page');
  const unpaid = gas.mail.find((m) => m.to === 'jane@example.com');
  assert.match(unpaid.body, /Collecting: Thu 29 Oct, 17:00, 1 Example Road, Sea Point/, 'in the invoice email once placed');
  assert.ok(unpaid.attachments[0].getDataAsString().includes(ADDRESS), 'on the invoice'); 

  gas.mail.length = 0;
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' });
  const paid = gas.mail[0];
  assert.match(paid.body, /Collecting: Thu 29 Oct, 17:00, 1 Example Road, Sea Point/);
  assert.ok(paid.attachments[0].getDataAsString().includes(ADDRESS), 'on the paid invoice');
  assert.ok(invite(paid).getDataAsString().replace(/\r\n /g, '').includes('LOCATION:1 Example Road\\, Sea Point'), 'in the invite');
  assert.match(paid.body, /location=1%20Example%20Road%2C%20Sea%20Point/);
});

test('a paid delivery gets no invite', () => {
  const { gas, key } = ready();
  gas.call(order());
  gas.mail.length = 0;
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' });
  assert.equal(invite(gas.mail[0]), undefined);
  assert.equal(gas.mail[0].attachments.length, 1);
});

test('moving a paid collection emails an updated invite that replaces the old one', () => {
  const { gas, key } = ready();
  gas.call(pickup());
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' });
  const seqOf = (m) => Number(/SEQUENCE:(\d+)/.exec(invite(m).getDataAsString())[1]);
  const firstSeq = seqOf(gas.mail[gas.mail.length - 1]);
  gas.mail.length = 0;
  gas.clock.now += 60 * 1000;

  const move = (collectAt, invoice) => gas.call({ action: 'setCollectTime', key, invoice: invoice || 'SJ-0001', collectAt });
  const r = move('2026-10-30 18:30');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.emailed, true);
  assert.equal(r.order.collectAt, '2026-10-30 18:30');
  assert.equal(gas.rows('Orders')[0]['Collect at'], '2026-10-30 18:30');
  const m = gas.mail[0];
  assert.equal(m.subject, 'Supa Juice new collection time: SJ-0001');
  assert.match(m.body, /now on Fri 30 Oct, 18:30 at Sea Point/);
  const text = invite(m).getDataAsString();
  assert.match(text, /UID:SJ-0001@supajuice\.github\.io/);
  assert.match(text, /DTSTART:20261030T163000Z/);
  assert.ok(seqOf(m) > firstSeq, 'a higher sequence, so calendars take the new time');

  // The old time is free again, and the same time twice sends nothing.
  assert.deepEqual(timesOn(gas, TOMORROW), ['17:00', '17:30', '18:00', '18:30']);
  assert.equal(move('2026-10-30 18:30').emailed, undefined);
  assert.equal(gas.mail.length, 1);
  assert.equal(gas.call({ action: 'setCollectTime', key: 'wrong', invoice: 'SJ-0001', collectAt: '2026-10-30 17:00' }).error, 'unauthorized');
  assert.equal(move('').error, 'invalid');
});

test('moving an unpaid collection sends nothing, and deliveries or cancelled orders cannot be moved', () => {
  const { gas, key } = ready();
  gas.call(pickup());
  gas.call(order());
  gas.mail.length = 0;
  const move = (invoice) => gas.call({ action: 'setCollectTime', key, invoice, collectAt: '2026-10-30 17:00' });
  const r = move('SJ-0001');
  assert.equal(r.ok, true);
  assert.equal(r.emailed, undefined, 'no invite until it is paid');
  assert.equal(gas.mail.length, 0);
  assert.match(move('SJ-0002').message, /delivery, not a collection/);
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Cancelled' });
  assert.match(move('SJ-0001').message, /cancelled/);
  assert.equal(move('SJ-0099').error, 'not_found');
});

test('cancelling a paid collection emails a cancellation for the invite; unpaid ones send nothing', () => {
  const { gas, key } = ready();
  gas.call(pickup());
  gas.call(pickup({ name: 'Bob', collectAt: TOMORROW + ' 17:30' }));
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' });
  gas.mail.length = 0;
  const r = gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Cancelled' });
  assert.equal(r.emailed, true);
  assert.equal(gas.mail.length, 1);
  assert.equal(gas.mail[0].subject, 'Supa Juice collection cancelled: SJ-0001');
  const ics = invite(gas.mail[0]);
  assert.match(ics.getContentType(), /method=CANCEL/);
  const text = ics.getDataAsString();
  assert.match(text, /METHOD:CANCEL/);
  assert.match(text, /STATUS:CANCELLED/);
  assert.match(text, /UID:SJ-0001@supajuice\.github\.io/);
  assert.ok(!text.includes('VALARM'));

  gas.mail.length = 0;
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0002', status: 'Cancelled' });
  assert.equal(gas.mail.length, 0);
});

test('without an email for Greg the invite is published, with no organiser', () => {
  const { gas, key } = ready();
  gas.call({ action: 'saveSettings', key, values: { alert_email: '' } });
  gas.call(pickup());
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' });
  const text = invite(gas.mail[gas.mail.length - 1]).getDataAsString();
  assert.match(text, /METHOD:PUBLISH/);
  assert.ok(!text.includes('ORGANIZER') && !text.includes('ATTENDEE'));
});

test('editing a collection keeps, changes or clears its time', () => {
  const { gas, key } = ready();
  gas.call(pickup());
  const base = edit(key, { collect: true, address: '', fee: '0' });
  delete base.collectAt;
  assert.equal(gas.call(base).order.collectAt, TOMORROW + ' 17:00', 'an older admin page leaves the time alone');
  assert.equal(gas.call(Object.assign({}, base, { collectAt: '2026-10-31 18:00' })).order.collectAt, '2026-10-31 18:00');
  assert.equal(gas.call(Object.assign({}, base, { collectAt: 'later' })).error, 'invalid');
  assert.equal(gas.call(edit(key, { collectAt: '2026-10-31 18:00' })).order.collectAt, '', 'a delivery has no time');
});

test('collection settings are checked and kept tidy', () => {
  const { gas, key } = ready();
  const bad = [
    { collection_note: ' ' }, { collection_dates: '' }, { collection_dates: '2026-11-03,someday' },
    { collection_dates: '2026-10-28' }, { collection_dates: '2026-11-28' }, // today, and 31 days ahead
    { collection_hours: '19:00-17:00' }, { collection_hours: '25:00-26:00' }, { collection_hours: '5pm' }, { collection_hours: '' },
    { collection_slot_minutes: '45' }, { collection_per_slot: '0' }, { collection_per_slot: '1.5' },
    { collection_hours: '17:00-17:15' }, // shorter than one 30-minute time
    { collection_slot_minutes: '60', collection_hours: '17:00-17:30' }
  ];
  for (const values of bad) {
    const r = gas.call({ action: 'saveSettings', key, values });
    assert.equal(r.error, 'invalid', JSON.stringify(values));
  }
  const r = gas.call({ action: 'saveSettings', key, values: { collection_dates: '2026-10-28,2026-11-02,2026-11-30', collection_per_slot: '3', collection_slot_minutes: '15' } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.values.collection_dates, '2026-11-02', 'dates customers cannot book are left out');
  assert.equal(r.config.collectStep, 15);
});

test('Greg sees every collection time for DM orders, with full ones marked; the area for Maps is gone', () => {
  const { gas, key } = ready();
  gas.call(pickup());
  const c = gas.call({ action: 'list', key }).config;
  assert.deepEqual(c.collectSlotsAll[0], { date: TOMORROW, label: 'Thu 29 Oct', times: ['17:00', '17:30', '18:00', '18:30'], full: ['17:00'] });
  assert.equal(c.collectSlotsAll.length, 26);
  assert.ok(!('area' in c));
  assert.ok(!('delivery_area' in gas.call({ action: 'getSettings', key }).values));
});

// ---------------------------------------------------------------------------
// Several orders at once
// ---------------------------------------------------------------------------

const bulk = (gas, key, op, invoices, over) => gas.call(Object.assign({ action: 'bulk', key, op, invoices }, over));

test('several orders can be marked paid at once; each customer gets the paid invoice', () => {
  const { gas, key } = ready();
  gas.call(order());
  gas.call(order({ name: 'Bob', email: 'bob@example.com' }));
  gas.call(dm(key, { name: 'No Email' }));
  gas.mail.length = 0;
  const r = bulk(gas, key, 'paid', ['SJ-0001', 'SJ-0002', 'SJ-0003', 'SJ-0001']);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.results.map((x) => [x.invoice, x.ok, x.order.status, x.emailed]), [
    ['SJ-0001', true, 'Paid', true], ['SJ-0002', true, 'Paid', true], ['SJ-0003', true, 'Paid', undefined]
  ], 'each order once, in the order picked');
  assert.deepEqual(gas.mail.map((m) => m.subject), ['Supa Juice invoice SJ-0001 (paid)', 'Supa Juice invoice SJ-0002 (paid)']);
  assert.equal(r.emailsLeft, gas.mailQuota.left);
  assert.equal(typeof gas.call({ action: 'list', key }).emailsLeft, 'number', 'the admin page sees how many emails are left');
});

test('an order that cannot change does not stop the others', () => {
  const { gas, key } = ready();
  gas.call(order());
  gas.call(order({ name: 'Bob' }));
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0002', status: 'Paid' });
  const r = bulk(gas, key, 'reopen', ['SJ-0001', 'SJ-0002', 'SJ-0099']);
  assert.equal(r.ok, true);
  assert.deepEqual(r.results.map((x) => [x.invoice, x.ok]), [['SJ-0001', true], ['SJ-0002', true], ['SJ-0099', false]]);
  assert.match(r.results[2].message, /not found/);
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0002', status: 'Paid' });
  const c = bulk(gas, key, 'delivered', ['SJ-0001', 'SJ-0002']);
  assert.deepEqual(c.results.map((x) => x.ok), [false, true]);
  assert.match(c.results[0].message, /Awaiting payment cannot be changed to Delivered/);
});

test('bulk cancel, decline, email and reopen follow the single-order rules', () => {
  const { gas, key } = readyQuote();
  gas.call(request());
  gas.call(request({ name: 'Bob', email: 'bob@example.com' }));
  gas.call(pickup({ collectAt: '2026-10-29 17:00' }));
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0003', status: 'Paid' });
  gas.mail.length = 0;

  const d = bulk(gas, key, 'decline', ['SJ-0001', 'SJ-0002'], { reason: 'Too far for now.' });
  assert.deepEqual(d.results.map((x) => x.order.status), ['Cancelled', 'Cancelled']);
  assert.equal(gas.mail.length, 2);
  assert.match(gas.mail[1].body, /Too far for now\./);

  gas.mail.length = 0;
  const c = bulk(gas, key, 'cancel', ['SJ-0003']);
  assert.equal(c.results[0].order.status, 'Cancelled');
  assert.equal(gas.mail[0].subject, 'Supa Juice collection cancelled: SJ-0003', 'the calendar invite is cancelled');

  gas.mail.length = 0;
  const e = bulk(gas, key, 'email', ['SJ-0003']);
  assert.equal(e.results[0].ok, false, 'a cancelled order is not emailed an invoice');
  assert.equal(gas.mail.length, 0);
  assert.deepEqual(bulk(gas, key, 'reopen', ['SJ-0003']).results.map((x) => x.order.status), ['Awaiting payment']);
});

test('Greg can email his own message to several customers, line breaks kept', () => {
  const { gas, key } = ready();
  gas.call(order());
  gas.call(order({ name: 'Bob', email: 'bob@example.com' }));
  gas.call(dm(key, { name: 'No Email' }));
  gas.mail.length = 0;
  assert.equal(bulk(gas, key, 'message', ['SJ-0001'], { message: '   ' }).error, 'invalid');
  const r = bulk(gas, key, 'message', ['SJ-0001', 'SJ-0002', 'SJ-0003'], {
    subject: 'Collections tomorrow', message: 'Collections move to 18:00 tomorrow.\r\n\r\n\r\n\r\nSee you then!\u0007'
  });
  assert.deepEqual(r.results.map((x) => x.ok), [true, true, false]);
  assert.match(r.results[2].message, /has no email address/);
  assert.equal(gas.mail.length, 2);
  assert.equal(gas.mail[0].subject, 'Collections tomorrow');
  assert.equal(gas.mail[0].replyTo, 'greg@example.com');
  assert.equal(gas.mail[1].body, 'Hi Bob,\n\nCollections move to 18:00 tomorrow.\n\nSee you then!\n\nSupa Juice\nOrder SJ-0002');
  const plain = bulk(gas, key, 'message', ['SJ-0001'], { message: 'Thanks!' });
  assert.equal(plain.ok, true);
  assert.equal(gas.mail[2].subject, 'Supa Juice order SJ-0001', 'a subject is made up when left out');
  // Nothing changes on the orders.
  assert.deepEqual(gas.rows('Orders').map((row) => row.Status), ['Awaiting payment', 'Awaiting payment', 'Awaiting payment']);
});

test('a bulk action that would go over today\'s email limit is refused before anything changes', () => {
  const { gas, key } = ready();
  gas.call(order());
  gas.call(order({ name: 'Bob' }));
  gas.call(order({ name: 'Cat' }));
  gas.mailQuota.left = 2;
  const r = bulk(gas, key, 'paid', ['SJ-0001', 'SJ-0002', 'SJ-0003']);
  assert.equal(r.error, 'quota');
  assert.equal(r.message, 'This would send 3 emails, but only 2 can be sent today. Pick fewer orders, or try again tomorrow.');
  assert.equal(r.emailsLeft, 2);
  assert.ok(gas.rows('Orders').every((row) => row.Status === 'Awaiting payment'), 'nothing was marked paid');
  // Actions that send nothing are not limited.
  assert.equal(bulk(gas, key, 'cancel', ['SJ-0001', 'SJ-0002', 'SJ-0003']).ok, true);
});

test('bulk actions need the key, a known action and 1 to 50 orders', () => {
  const { gas, key } = ready();
  gas.call(order());
  assert.equal(bulk(gas, 'wrong', 'paid', ['SJ-0001']).error, 'unauthorized');
  assert.equal(bulk(gas, key, 'delete', ['SJ-0001']).error, 'bad_request');
  assert.equal(bulk(gas, key, 'paid', []).error, 'invalid');
  assert.equal(bulk(gas, key, 'paid', 'SJ-0001').error, 'invalid');
  const many = Array.from({ length: 51 }, (_, i) => 'SJ-' + String(i + 1).padStart(4, '0'));
  assert.match(bulk(gas, key, 'paid', many).message, /at most 50/);
});

// ---------------------------------------------------------------------------
// Card payments (Paystack)
// ---------------------------------------------------------------------------

function withCard() {
  const env = ready();
  env.gas.store.set('PAYSTACK_SECRET_KEY', 'sk_test_abc123');
  const placed = env.gas.call(order({ collect: true, address: '', qty: 3, expectedTotal: 120, collectAt: '2026-10-29 17:00' }));
  assert.equal(placed.ok, true, JSON.stringify(placed));
  env.mail = () => env.gas.mail.length;
  return env;
}
const startPay = (over) => Object.assign({ action: 'startPayment', invoice: 'SJ-0001', email: 'jane@example.com', returnUrl: 'https://supajuice.github.io/' }, over);

test('card payment is offered only once a Paystack key is set', () => {
  const { gas } = ready();
  assert.equal(gas.call({ action: 'config' }).config.cardPay, false);
  gas.store.set('PAYSTACK_SECRET_KEY', 'not a key');
  assert.equal(gas.call({ action: 'config' }).config.cardPay, false);
  gas.store.set('PAYSTACK_SECRET_KEY', 'sk_test_abc123');
  assert.equal(gas.call({ action: 'config' }).config.cardPay, true);
});

test('a collection order is paid by card: Paystack is asked, then the order is marked paid and emailed', () => {
  const { gas } = withCard();
  const mailBefore = gas.mail.length;
  const s = gas.call(startPay());
  assert.equal(s.ok, true, JSON.stringify(s));
  assert.match(s.url, /^https:\/\/checkout\.paystack\.com\//);
  const tx = gas.paystack.last();
  assert.equal(tx.amount, 12000, 'R120 in cents');
  assert.equal(tx.currency, 'ZAR');
  assert.equal(tx.email, 'jane@example.com');
  assert.equal(tx.callback_url, 'https://supajuice.github.io/');
  assert.equal(tx.metadata.invoice, 'SJ-0001');
  assert.match(tx.reference, /^SJ-0001-[a-f0-9]{10}$/);

  // Back before paying: nothing changes.
  const early = gas.call({ action: 'confirmPayment', reference: tx.reference });
  assert.equal(early.ok, true);
  assert.equal(early.paid, false);
  assert.equal(gas.rows('Orders')[0].Status, 'Awaiting payment');

  gas.paystack.pay(tx.reference);
  const done = gas.call({ action: 'confirmPayment', reference: tx.reference });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.paid, true);
  assert.equal(done.order.status, 'Paid');
  const row = gas.rows('Orders')[0];
  assert.equal(row.Status, 'Paid');
  assert.match(row.Notes, /Paid by card \(Paystack SJ-0001-/);
  // The paid invoice with the calendar invite went to the customer, and Greg is told to pack it.
  const sent = gas.mail.slice(mailBefore);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].to, 'jane@example.com');
  assert.ok(sent[0].attachments.some((a) => /\.ics$/.test(a.getName())), 'calendar invite attached');
  assert.equal(sent[1].to, 'greg@example.com');
  assert.match(sent[1].subject, /^Paid order SJ-0001: .*ready to pack/);

  // The webhook and the customer's return can both arrive: emails once only, notes not doubled.
  const again = gas.call({ event: 'charge.success', data: { reference: tx.reference } });
  assert.equal(again.ok, true);
  assert.equal(gas.mail.length, mailBefore + 2);
  assert.equal((gas.rows('Orders')[0].Notes.match(/Paid by card/g) || []).length, 1);
});

test('the webhook alone marks the order paid, but only after Paystack confirms it', () => {
  const { gas } = withCard();
  const tx = (gas.call(startPay()), gas.paystack.last());
  // A faked webhook for an unpaid transaction changes nothing.
  gas.call({ event: 'charge.success', data: { reference: tx.reference } });
  assert.equal(gas.rows('Orders')[0].Status, 'Awaiting payment');
  // A made-up reference changes nothing either.
  assert.equal(gas.call({ event: 'charge.success', data: { reference: 'SJ-0001-fake000000' } }).ok, false);
  assert.equal(gas.rows('Orders')[0].Status, 'Awaiting payment');
  gas.paystack.pay(tx.reference);
  gas.call({ event: 'charge.success', data: { reference: tx.reference } });
  assert.equal(gas.rows('Orders')[0].Status, 'Paid');
});

test('a card payment for the wrong amount is not marked paid, and Greg is told once', () => {
  const { gas } = withCard();
  gas.call(startPay());
  const tx = gas.paystack.last();
  gas.paystack.pay(tx.reference, { amount: 100 });
  const before = gas.mail.length;
  assert.equal(gas.call({ action: 'confirmPayment', reference: tx.reference }).error, 'pay_mismatch');
  assert.equal(gas.call({ action: 'confirmPayment', reference: tx.reference }).error, 'pay_mismatch');
  assert.equal(gas.rows('Orders')[0].Status, 'Awaiting payment');
  const sent = gas.mail.slice(before);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'greg@example.com');
  assert.match(sent[0].subject, /Check card payment for SJ-0001/);
});

test('starting a card payment needs the right email and an unpaid order', () => {
  const { gas, key } = withCard();
  assert.equal(gas.call(startPay({ email: 'someone@else.com' })).error, 'not_found');
  assert.equal(gas.call(startPay({ invoice: 'SJ-9999' })).error, 'not_found');
  assert.equal(gas.call(startPay({ returnUrl: 'javascript:alert(1)' })).error, 'bad_request');
  assert.equal(gas.call(startPay({ email: 'JANE@example.com' })).ok, true, 'email case does not matter');

  // A door delivery order with its fee set can be paid by card too.
  gas.call(order({ requestId: rid() }));
  assert.equal(gas.call(startPay({ invoice: 'SJ-0002' })).ok, true);

  // Already paid: nothing to start.
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' });
  const paid = gas.call(startPay());
  assert.equal(paid.ok, true);
  assert.equal(paid.paid, true);
  assert.equal(paid.url, undefined);
});

test('a Pudo locker order: Greg sets the fee, the invoice email has a card link, and paying marks it paid', () => {
  const { gas, key } = readyQuote();
  gas.store.set('PAYSTACK_SECRET_KEY', 'sk_test_abc123');
  const placed = gas.call(order({ ship: 'locker', address: '12 Main Rd, Sea Point', qty: 5, expectedTotal: 200 }));
  assert.equal(placed.order.status, 'New request');
  // Nothing to pay until the fee is set.
  assert.equal(gas.call(startPay()).error, 'invalid');

  gas.mail.length = 0;
  const accepted = gas.call({ action: 'acceptOrder', key, invoice: 'SJ-0001', fee: 'R69' });
  assert.equal(accepted.order.total, 269);
  const invoice = gas.mail.find((m) => m.to === 'jane@example.com');
  assert.ok(invoice, 'invoice emailed');
  assert.match(invoice.body, /Pay securely by card, Apple Pay or Google Pay: https:\/\/supajuice\.co\.za\/\?pay=SJ-0001#jane%40example\.com/);
  assert.doesNotMatch(invoice.body, /Account number|bank transfer|EFT/i, 'customers pay on the website only');

  assert.equal(gas.call(startPay()).ok, true);
  const tx = gas.paystack.last();
  assert.equal(tx.amount, 26900, 'R269 in cents, delivery included');
  assert.deepEqual(tx.channels, ['card', 'apple_pay'], 'Paystack offers card and Apple Pay only, no instant EFT');
  gas.paystack.pay(tx.reference);
  const done = gas.call({ action: 'confirmPayment', reference: tx.reference });
  assert.equal(done.paid, true);
  assert.equal(gas.rows('Orders')[0].Status, 'Paid');
  assert.match(gas.rows('Orders')[0].Notes, /Paid by card \(Paystack SJ-0001-/);
});

test('with card on, collection and locker customers pay on the page: no unpaid invoice, then a paid one', () => {
  const { gas, key } = readyQuote();
  assert.equal(gas.call({ action: 'saveSettings', key, values: { locker_fees: '14 90, 29 120, 500 150', max_quantity: '100', free_delivery_from: '0' } }).ok, true);
  gas.store.set('PAYSTACK_SECRET_KEY', 'sk_test_abc123');
  // Under 15 gels R90, 15 to 29 R120, 30 or more R150.
  [[14, 90], [15, 120], [29, 120], [30, 150], [100, 150]].forEach(([qty, fee]) => {
    const r = gas.call(order({ ship: 'locker', address: '12 Main Rd', qty, expectedTotal: qty * 40 + fee, requestId: rid() }));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.order.fee, fee, qty + ' gels');
    assert.equal(r.order.status, 'Awaiting payment', 'paid straight away, not a request');
  });
  gas.call(order({ collect: true, address: '', qty: 3, expectedTotal: 120, collectAt: '2026-10-29 17:00', requestId: rid() }));
  assert.equal(gas.mail.filter((m) => m.to === 'jane@example.com').length, 0, 'no unpaid invoices emailed');

  const tx = (gas.call(startPay()), gas.paystack.last());
  assert.equal(tx.amount, (14 * 40 + 90) * 100);
  gas.paystack.pay(tx.reference);
  assert.equal(gas.call({ action: 'confirmPayment', reference: tx.reference }).paid, true);
  const sent = gas.mail.filter((m) => m.to === 'jane@example.com');
  assert.equal(sent.length, 1, 'the paid invoice');
  assert.match(sent[0].subject, /SJ-0001 \(paid\)/);
  assert.ok(sent[0].attachments.some((a) => /\.pdf$/.test(a.getName())), 'invoice PDF attached');

  // Door delivery is unchanged: a request, and its invoice is emailed once Greg sets the fee.
  assert.equal(gas.call(order({ qty: 5, expectedTotal: 200, requestId: rid() })).order.status, 'New request');
});

test('door and locker invoices get a card link once Paystack is switched on', () => {
  const { gas, key } = readyQuote();
  gas.call(order({ qty: 5, expectedTotal: 200 })); // to the door
  gas.call(order({ ship: 'locker', address: '12 Main Rd', qty: 5, expectedTotal: 200, requestId: rid() }));
  gas.mail.length = 0;
  gas.call({ action: 'acceptOrder', key, invoice: 'SJ-0001', fee: '99' });
  gas.call({ action: 'acceptOrder', key, invoice: 'SJ-0002', fee: '69' });
  assert.ok(gas.mail.every((m) => !/Pay by card/.test(m.body)), 'no key, no link');
  gas.store.set('PAYSTACK_SECRET_KEY', 'sk_test_abc123');
  assert.equal(gas.call(startPay({ invoice: 'SJ-0001' })).ok, true, 'door orders can be paid by card once accepted');
  gas.mail.length = 0;
  gas.call({ action: 'sendInvoice', key, invoice: 'SJ-0001' });
  gas.call({ action: 'sendInvoice', key, invoice: 'SJ-0002' });
  assert.match(gas.mail[0].body, /\?pay=SJ-0001#/);
  assert.match(gas.mail[1].body, /\?pay=SJ-0002#/);
});

test('when Paystack cannot be reached the customer is told to try again', () => {
  const { gas } = withCard();
  gas.paystack.down = true;
  const r = gas.call(startPay());
  assert.equal(r.error, 'pay_failed');
  assert.match(r.message, /try again/);
  assert.doesNotMatch(r.message, /bank transfer/);
  gas.store.delete('PAYSTACK_SECRET_KEY');
  assert.equal(gas.call(startPay()).error, 'not_ready');
});

// ---------------------------------------------------------------------------
// Pudo delivery fees
// ---------------------------------------------------------------------------

function pudoReady(values) {
  const gas = createGas();
  gas.run('setup()');
  const key = gas.key();
  const saved = gas.call({ action: 'saveSettings', key, values: Object.assign({ price: '40', alert_email: 'greg@example.com', max_quantity: '100' }, BANK, values || {}) });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  return { gas, key };
}
const pudoOrder = (qty, fee, over) => order(Object.assign({ qty, expectedTotal: qty * 40 + fee, requestId: rid() }, over));

test('Pudo fees are on by default: box plus Pudo price for the smallest box that fits, rounded up', () => {
  const { gas } = pudoReady();
  const c = gas.call({ action: 'config' }).config;
  assert.equal(c.quote, false, 'no waiting for Greg to set a fee');
  assert.deepEqual(c.ship.tiers, [
    { upTo: 12, door: 90, locker: 55, collect: 6 },   // Extra Small box R6 + R83.94 / R49
    { upTo: 24, door: 99, locker: 74, collect: 15 },  // Small box R15 + R83.94 / R59
    { upTo: 72, door: 134, locker: 87, collect: 18 }  // Medium box R18 + R115.81 / R69
  ]);
});

test('a box is never filled past its Pudo weight limit', () => {
  const { gas } = pudoReady({ sachet_grams: '200' });
  const tiers = gas.call({ action: 'config' }).config.ship.tiers;
  // 2 kg less 250 g for the box is 8 sachets of 200 g; 5 kg gives 23; 10 kg gives 48.
  assert.deepEqual(tiers.map((t) => t.upTo), [8, 23, 48]);
});

test('door, locker and collection orders are charged their Pudo fee', () => {
  const { gas } = pudoReady({ delivery_quote: 'yes' });
  const door = gas.call(pudoOrder(5, 90));
  assert.equal(door.ok, true, JSON.stringify(door));
  assert.equal(door.order.status, 'Awaiting payment');
  assert.equal(door.order.fee, 90);
  assert.equal(door.order.total, 290);

  const locker = gas.call(pudoOrder(13, 74, { ship: 'locker', address: '12 Main Rd, Sea Point' }));
  assert.equal(locker.ok, true, JSON.stringify(locker));
  assert.equal(locker.order.address, 'Pudo locker near: 12 Main Rd, Sea Point');
  // An order page from before lockers used the address still works.
  const older = gas.call(pudoOrder(5, 55, { ship: 'locker', locker: 'Engen Sea Point', address: '' }));
  assert.equal(older.order.address, 'Pudo locker near: Engen Sea Point');
  assert.equal(locker.order.fee, 74);

  const collect = gas.call(pudoOrder(30, 18, { collect: true, address: '', collectAt: '2026-10-29 17:00' }));
  assert.equal(collect.ok, true, JSON.stringify(collect));
  assert.equal(collect.order.fee, 18);
  assert.match(gas.mail.find((m) => /New order SJ-0004/.test(m.subject)).body, /Collection: R18/);
});

test('the wrong fee, a missing locker or too many sachets are turned away', () => {
  const { gas } = pudoReady();
  assert.equal(gas.call(pudoOrder(5, 30)).error, 'price_changed');
  assert.match(gas.call(pudoOrder(5, 55, { ship: 'locker', locker: '', address: '' })).message, /address so we can pick the Pudo locker/);
  const big = gas.call(pudoOrder(73, 134));
  assert.equal(big.error, 'invalid');
  assert.match(big.message, /more than 72 sachets/);
});

test('Greg\'s new-order email says which box to pack and how to send it', () => {
  const { gas } = pudoReady();
  gas.call(pudoOrder(5, 55, { ship: 'locker', address: '12 Main Rd, Sea Point' }));
  const alert = gas.mail.find((m) => m.to === 'greg@example.com');
  assert.match(alert.body, /Pack in: Extra Small box \(60 x 17 x 8 cm\), about 0\.7 kg of sachets, and send Pudo locker to locker\./);
  assert.match(alert.body, /Address: Pudo locker near: 12 Main Rd, Sea Point/);
});

test('with Pudo off, the old delivery fee and collection rules apply', () => {
  const { gas } = pudoReady({ pudo_shipping: 'no', delivery_fee: '30', delivery_quote: 'no' });
  assert.equal(gas.call({ action: 'config' }).config.ship, null);
  assert.equal(gas.call(pudoOrder(5, 30)).order.fee, 30);
});

test('collection can stay free while delivery uses Pudo', () => {
  const { gas } = pudoReady({ pudo_collection_box: 'no' });
  assert.deepEqual(gas.call({ action: 'config' }).config.ship.tiers.map((t) => t.collect), [0, 0, 0]);
});

// ---------------------------------------------------------------------------
// Discount codes
// ---------------------------------------------------------------------------

function readyCodes(extra) {
  const env = ready();
  const r = env.gas.call({ action: 'saveSettings', key: env.key, values: Object.assign({ discount_codes: 'run10 10 on, HALF 50% on\nFREESHIP delivery on, OLD20 20 off' }, extra) });
  assert.equal(r.ok, true, JSON.stringify(r));
  return env;
}

test('discount codes are saved tidied up, and bad lines are turned away with the code named', () => {
  const { gas, key } = readyCodes();
  assert.equal(gas.call({ action: 'getSettings', key }).values.discount_codes, 'RUN10 10 on, HALF 50 on, FREESHIP delivery on, OLD20 20 off');
  const bad = (text) => gas.call({ action: 'saveSettings', key, values: { discount_codes: text } });
  assert.match(bad('RUN10 0 on').message, /RUN10.*1 to 100/);
  assert.match(bad('RUN10 150 on').message, /RUN10/);
  assert.match(bad('R! 10 on').message, /3 to 20 letters or digits/);
  assert.match(bad('RUN10 10 on, run10 20 off').message, /RUN10 is there twice/);
  assert.match(bad('RUN10 10').message, /RUN10/);
  assert.equal(bad('').ok, true, 'no codes is fine');
});

test('the order page learns only that codes exist, and checks one code at a time', () => {
  const { gas } = readyCodes();
  const cfg = gas.call({ action: 'config' }).config;
  assert.equal(cfg.codesOn, true);
  assert.ok(!JSON.stringify(cfg).includes('RUN10'), 'the codes stay private');
  assert.deepEqual(gas.call({ action: 'checkCode', code: ' run10 ' }).discount, { code: 'RUN10', percent: 10, delivery: false });
  assert.deepEqual(gas.call({ action: 'checkCode', code: 'freeship' }).discount, { code: 'FREESHIP', percent: 0, delivery: true });
  assert.equal(gas.call({ action: 'checkCode', code: 'OLD20' }).error, 'bad_code', 'a code that is not live');
  assert.equal(gas.call({ action: 'checkCode', code: 'NOPE' }).error, 'bad_code');

  const { gas: none } = readyCodes({ discount_codes: 'OLD20 20 off' });
  assert.equal(none.call({ action: 'config' }).config.codesOn, false, 'no box when nothing is live');
});

test('a percent code comes off the sachets, not the delivery, and shows on the invoice and alert', () => {
  const { gas } = readyCodes();
  // 3 x R40 = R120, 10% off = R12, plus R30 delivery.
  const r = gas.call(order({ code: 'run10', expectedTotal: 138 }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.total, 138);
  assert.equal(r.order.code, 'RUN10');
  assert.equal(r.order.discountPct, 10);
  assert.equal(r.order.freeDelivery, false);
  const row = gas.rows('Orders')[0];
  assert.equal(row['Discount code'], 'RUN10');
  assert.equal(row['Discount %'], 10);

  const invoice = gas.mail.find((m) => m.to === 'jane@example.com');
  assert.match(invoice.body, /Discount \(RUN10, 10% off\): -R12/);
  assert.match(invoice.body, /Total due: R138/);
  assert.ok(invoice.attachments[0].getDataAsString().includes('Discount (RUN10, 10% off)'));
  const alert = gas.mail.find((m) => m.to === 'greg@example.com');
  assert.match(alert.body, /Code: RUN10 \(10% off, -R12/);
});

test('the total the customer saw must include the discount', () => {
  const { gas } = readyCodes();
  assert.equal(gas.call(order({ code: 'RUN10', expectedTotal: 150 })).error, 'price_changed');
  assert.equal(gas.rows('Orders').length, 0);
});

test('a code that is not live, or made up, stops the order and says so', () => {
  const { gas } = readyCodes();
  const r = gas.call(order({ code: 'OLD20', expectedTotal: 126 }));
  assert.equal(r.error, 'bad_code');
  assert.match(r.message, /OLD20 is not valid/);
  assert.ok(r.config, 'fresh settings come back');
  assert.equal(gas.call(order({ code: 'MADEUP' })).error, 'bad_code');
  assert.equal(gas.rows('Orders').length, 0);
});

test('a free delivery code makes delivery free, even when fees are confirmed per order', () => {
  const { gas, key } = readyCodes({ delivery_quote: 'yes' });
  const r = gas.call(order({ code: 'FREESHIP', expectedTotal: 120 }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.status, 'Awaiting payment', 'no fee to confirm, so no request');
  assert.equal(r.order.fee, 0);
  assert.equal(r.order.freeDelivery, true);
  assert.equal(r.order.total, 120);
  assert.match(gas.mail.find((m) => m.to === 'jane@example.com').body, /Delivery: free \(FREESHIP\)/);

  // A collection with the code is simply a collection.
  const c = gas.call(order({ code: 'FREESHIP', collect: true, address: '', collectAt: '2026-10-29 17:00', expectedTotal: 120 }));
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(c.order.freeDelivery, false);

  // With Pudo fees on, the code still takes the fee off.
  const p = gas.call({ action: 'saveSettings', key, values: { pudo_shipping: 'yes' } });
  assert.equal(p.ok, true);
  const pudo = gas.call(order({ code: 'FREESHIP', ship: 'locker', expectedTotal: 120 }));
  assert.equal(pudo.ok, true, JSON.stringify(pudo));
  assert.equal(pudo.order.fee, 0);
});

test('editing an order keeps its discount, worked out on the new price', () => {
  const { gas, key } = readyCodes();
  gas.call(order({ code: 'HALF', expectedTotal: 90 })); // 3 x 40 = 120, half off = 60, + 30
  gas.mail.length = 0;
  const r = gas.call({ action: 'editOrder', key, invoice: 'SJ-0001', name: 'Jane Doe', email: 'jane@example.com', contact: '@jane',
    address: '12 Beach Rd', notes: '', qty: 3, collect: false, price: '30', fee: '30', sendInvoice: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.total, 75, '3 x 30 = 90, half off = 45, + 30');
  assert.equal(r.order.code, 'HALF');
  assert.equal(r.emailed, true);
  assert.match(gas.mail[0].body, /Discount \(HALF, 50% off\): -R45/);
});

test('accepting a request keeps its discount', () => {
  const { gas, key } = readyCodes({ delivery_quote: 'yes' });
  const r = gas.call(order({ code: 'RUN10', expectedTotal: 108 })); // 120 less 12, fee later
  assert.equal(r.order.status, 'New request');
  assert.equal(r.order.total, 108);
  const a = gas.call({ action: 'acceptOrder', key, invoice: 'SJ-0001', fee: '30' });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.order.total, 138);
});

test('setup adds the discount columns to the orders tab', () => {
  const { gas } = ready();
  assert.equal(gas.sheet('Orders').getRange(1, 21, 1, 3).getValues()[0].join('|'), 'Discount code|Discount %|Free delivery');
});

// ---------- Flavours ----------

test('flavours are stored in their own columns and shown on the order, alert and invoice', () => {
  const { gas } = ready();
  const r = gas.call(order({ qty: 5, expectedTotal: 230, flavours: { orange: 3, cranberry: 2 } }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.order.flavours, { orange: 3, cranberry: 2 });
  const row = gas.rows('Orders')[0];
  assert.equal(row.Orange, 3);
  assert.equal(row.Cranberry, 2);
  const mails = gas.mail;
  const alert = mails.find((m) => m.to === 'greg@example.com');
  assert.match(alert.subject, /3 Orange, 2 Cranberry/);
  assert.match(alert.body, /Flavours: 3 Orange, 2 Cranberry/);
  const invoice = mails.find((m) => m.to === 'jane@example.com');
  assert.match(invoice.body, /Flavours: 3 Orange, 2 Cranberry/);
});

test('one flavour only leaves the other at 0 and out of the text', () => {
  const { gas } = ready();
  const r = gas.call(order({ qty: 5, expectedTotal: 230, flavours: { cranberry: 5 } }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.order.flavours, { orange: 0, cranberry: 5 });
  assert.equal(gas.rows('Orders')[0].Orange, 0);
  assert.match(gas.mail.find((m) => m.to === 'jane@example.com').body, /Flavours: 5 Cranberry\n/);
});

test('flavours that do not add up to the quantity are refused', () => {
  const { gas } = ready();
  const r = gas.call(order({ qty: 5, expectedTotal: 230, flavours: { orange: 3, cranberry: 1 } }));
  assert.equal(r.ok, false);
  assert.equal(r.error, 'invalid');
  assert.match(r.message, /add up to 4/);
  for (const bad of [{ orange: -1, cranberry: 6 }, { orange: 2.5, cranberry: 2.5 }, { orange: 'x' }, [5]]) {
    const b = gas.call(order({ qty: 5, expectedTotal: 230, flavours: bad }));
    assert.equal(b.error, 'invalid', JSON.stringify(bad));
  }
  assert.equal(gas.rows('Orders').length, 0);
});

test('an order from an older page, without flavours, is still taken with the flavours blank', () => {
  const { gas } = ready();
  const r = gas.call(order());
  assert.equal(r.ok, true);
  assert.equal(r.order.flavours, null);
  assert.equal(gas.rows('Orders')[0].Orange, '');
  assert.match(gas.mail.find((m) => m.to === 'greg@example.com').body, /Flavours: not chosen/);
});

test('editing an order changes, keeps or drops its flavours', () => {
  const { gas, key } = ready();
  const inv = gas.call(dm(key, { qty: 4, flavours: { orange: 2, cranberry: 2 } })).order.invoice;
  const base = { action: 'editOrder', key, invoice: inv, name: 'Sam', price: '40', fee: '30' };
  // New flavours.
  let r = gas.call(Object.assign({}, base, { qty: 6, flavours: { orange: 1, cranberry: 5 } }));
  assert.deepEqual(r.order.flavours, { orange: 1, cranberry: 5 });
  // An older admin page sends none: kept while the quantity is the same.
  r = gas.call(Object.assign({}, base, { qty: 6 }));
  assert.deepEqual(r.order.flavours, { orange: 1, cranberry: 5 });
  // ...and dropped when the quantity changes, so the counts are never wrong.
  r = gas.call(Object.assign({}, base, { qty: 7 }));
  assert.equal(r.order.flavours, null);
  // Wrong sums are refused.
  r = gas.call(Object.assign({}, base, { qty: 7, flavours: { orange: 1 } }));
  assert.equal(r.error, 'invalid');
});

test('setup adds the flavour columns to an older orders tab', () => {
  const { gas } = ready();
  const header = gas.sheet('Orders').getRange(1, 24, 1, 2).getValues()[0];
  assert.deepEqual(header, ['Orange', 'Cranberry']);
});

// Fixed Pudo locker prices: R90 up to 15 sachets, R120 up to 40, Greg's own price above that.
function readyLockers() {
  const env = readyQuote();
  const r = env.gas.call({ action: 'saveSettings', key: env.key, values: { locker_fees: '15 90, 40 R120', max_quantity: '50', free_delivery_from: '0' } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.values.locker_fees, '15 90, 40 120');
  return env;
}
const locker = (qty, fee, over) => order(Object.assign({ ship: 'locker', address: '12 Main Rd, Sea Point', qty, expectedTotal: qty * 40 + fee }, over));

test('Pudo locker prices are charged straight away and the invoice is emailed', () => {
  const { gas } = readyLockers();
  assert.deepEqual(gas.call({ action: 'config' }).config.lockerFees, [{ upTo: 15, fee: 90 }, { upTo: 40, fee: 120 }]);
  gas.mail.length = 0;
  const small = gas.call(locker(15, 90));
  assert.equal(small.ok, true, JSON.stringify(small));
  assert.equal(small.order.status, 'Awaiting payment');
  assert.equal(small.order.fee, 90);
  assert.equal(small.order.total, 690);
  assert.ok(gas.mail.some((m) => m.to === 'jane@example.com' && /Total due: R690/.test(m.body)), 'invoice emailed');
  const big = gas.call(locker(16, 120));
  assert.equal(big.order.fee, 120);
  assert.equal(gas.call(locker(40, 120)).order.total, 1720);
});

test('over 40 sachets to a Pudo locker waits for Greg to set the fee; door delivery is unchanged', () => {
  const { gas } = readyLockers();
  const over = gas.call(locker(41, 0));
  assert.equal(over.ok, true, JSON.stringify(over));
  assert.equal(over.order.status, 'New request');
  assert.equal(over.order.total, 41 * 40);
  const door = gas.call(order({ qty: 5, expectedTotal: 200 }));
  assert.equal(door.order.status, 'New request', 'the door fee is still set by Greg');
  assert.equal(gas.call(order({ qty: 51, expectedTotal: 2040 })).error, 'invalid', 'at most 50');
});

test('Pudo locker prices that cannot be read are refused', () => {
  const { gas, key } = readyQuote();
  ['15', '15 90 40 120', '40 120, 15 90', 'abc'].forEach((v) => {
    assert.equal(gas.call({ action: 'saveSettings', key, values: { locker_fees: v } }).error, 'invalid', v);
  });
  assert.equal(gas.call({ action: 'saveSettings', key, values: { locker_fees: '' } }).ok, true, 'blank turns them off');
});

test('a code for named customers works only with their emails, once each, and a cancelled order gives it back', () => {
  const { gas, key } = readyCodes({ discount_codes: 'THANKS25 25 on, RUN10 10 on', code_customers: 'thanks25: Anna@Example.com, jane@example.com\nbad line' });
  assert.equal(gas.call({ action: 'getSettings', key }).values.code_customers, 'THANKS25: anna@example.com, jane@example.com');

  // Someone it was not sent to: turned away on the check (with an email) and when ordering.
  assert.match(gas.call({ action: 'checkCode', code: 'thanks25', email: 'friend@example.com' }).message, /only works with the email address it was sent to/);
  const friend = gas.call(order({ code: 'THANKS25', email: 'friend@example.com' }));
  assert.equal(friend.error, 'bad_code');
  assert.match(friend.message, /only works with the email address it was sent to/);
  // Without an email yet, the check lets the code through; the order decides.
  assert.equal(gas.call({ action: 'checkCode', code: 'THANKS25' }).ok, true);

  // Jane may use it once.
  assert.equal(gas.call({ action: 'checkCode', code: 'THANKS25', email: 'JANE@example.com' }).ok, true);
  const first = gas.call(order({ code: 'thanks25', expectedTotal: undefined }));
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.order.discountPct, 25);
  const again = gas.call(order({ code: 'THANKS25', expectedTotal: undefined }));
  assert.equal(again.error, 'bad_code');
  assert.match(again.message, /already used the discount code THANKS25/);
  assert.match(gas.call({ action: 'checkCode', code: 'THANKS25', email: 'jane@example.com' }).message, /already used/);

  // Codes not listed stay open to everyone, as often as they like.
  assert.equal(gas.call(order({ code: 'RUN10', email: 'friend@example.com', expectedTotal: undefined })).ok, true);
  assert.equal(gas.call(order({ code: 'RUN10', email: 'friend@example.com', expectedTotal: undefined })).ok, true);

  // Greg cancels Jane's order: she can use the code again.
  const inv = first.order.invoice;
  const c = gas.call({ action: 'setStatus', key, invoice: inv, status: 'Cancelled' });
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(gas.call(order({ code: 'THANKS25', expectedTotal: undefined })).ok, true);
});

// ---------------------------------------------------------------------------
// The read-only key for the insights dashboard
// ---------------------------------------------------------------------------

test('makeReadKey makes a separate read-only key once, and logs it', () => {
  const { gas, key } = ready();
  assert.equal(gas.store.get('READ_KEY'), undefined, 'setup does not make one');
  gas.run('makeReadKey()');
  const read = gas.store.get('READ_KEY');
  assert.match(read, /^[0-9a-f]{64}$/);
  assert.notEqual(read, key);
  gas.run('makeReadKey()');
  assert.equal(gas.store.get('READ_KEY'), read, 'running it again keeps the same key');
  assert.ok(gas.logs.join('\n').includes('Read-only key (for the insights dashboard): ' + read));
  gas.run('rotateReadKey()');
  assert.notEqual(gas.store.get('READ_KEY'), read);
  assert.equal(gas.store.get('ADMIN_KEY'), key, 'the admin key is untouched');
});

test('insights: numbers only, customers as numbers, oldest first, and nothing changes', () => {
  const { gas, key } = ready();
  gas.run('makeReadKey()');
  const read = gas.store.get('READ_KEY');
  assert.equal(gas.call(order({ name: 'Jane Doe', email: 'Jane@Example.com', contact: '082 555 1234', notes: 'Ring twice' })).ok, true);
  gas.clock.now += 60000;
  assert.equal(gas.call(dm(key, { name: 'Cash Carl', contact: '083 000 0000', address: '1 Main Rd' })).ok, true);
  gas.clock.now += 60000;
  assert.equal(gas.call(order({ name: 'Jane D', email: 'jane@example.com', qty: 5, expectedTotal: 230 })).ok, true);
  assert.equal(gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' }).ok, true);
  const before = JSON.stringify([...gas.sheet('Orders').cells]);

  const r = gas.call({ action: 'insights', key: read });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.orders.map((o) => [o.invoice, o.customer, o.status, o.qty]),
    [['SJ-0001', 'C1', 'Paid', 3], ['SJ-0002', 'C2', 'Awaiting payment', 2], ['SJ-0003', 'C1', 'Awaiting payment', 5]]);
  const o = r.orders[0];
  assert.equal(o.total, 150);
  assert.match(o.created, /^\d{4}-\d\d-\d\d \d\d:\d\d$/);
  assert.match(o.paidOn, /^\d{4}-\d\d-\d\d \d\d:\d\d$/);
  assert.equal(o.collect, false);
  assert.equal(o.card, false);
  assert.match(r.today, /^\d{4}-\d\d-\d\d$/);
  // Nothing about the person.
  const text = JSON.stringify(r);
  for (const bit of ['Jane', 'jane@', 'Carl', '082 555', '083 000', 'Beach', 'Main Rd', 'Ring twice', '"name"', '"email"', '"contact"', '"address"', '"notes"']) {
    assert.ok(!text.includes(bit), bit + ' must not be in the insights');
  }
  assert.equal(JSON.stringify([...gas.sheet('Orders').cells]), before, 'insights changes nothing');
});

test('insights: the read key opens nothing else, and the admin key does not open insights', () => {
  const { gas, key } = ready();
  assert.equal(gas.call({ action: 'insights', key: 'anything' }).error, 'unauthorized', 'no READ_KEY yet: nothing opens');
  gas.run('makeReadKey()');
  const read = gas.store.get('READ_KEY');
  for (const action of ['list', 'getSettings', 'saveSettings', 'setStatus', 'create', 'bulk']) {
    assert.equal(gas.call({ action, key: read, values: { price: '1' }, invoice: 'SJ-0001', status: 'Paid' }).error, 'unauthorized', action);
  }
  assert.equal(gas.call({ action: 'insights', key }).error, 'unauthorized');
  const wrong = gas.call({ action: 'insights', key: read.slice(0, -1) + 'x' });
  assert.deepEqual([wrong.error, wrong.message], ['unauthorized', 'That read key is not right.']);
  assert.equal(gas.call({ action: 'insights' }).error, 'unauthorized');
});

test('insights: dates and ticked boxes from a table come back as text and yes/no', () => {
  const { gas } = ready();
  gas.run('makeReadKey()');
  const placed = gas.call(order({ collect: true, address: '', qty: 3, expectedTotal: 120, collectAt: '2026-10-29 17:00' }));
  assert.equal(placed.ok, true, JSON.stringify(placed));
  const s = gas.sheet('Orders');
  // As if the columns were typed in a Google Sheets table: a real date, and a checkbox.
  s._cell(2, 2).v = gas.run('new Date(Date.UTC(2026, 9, 1, 8, 5))');
  s._cell(2, 18).v = true;
  const r = gas.call({ action: 'insights', key: gas.store.get('READ_KEY') });
  assert.equal(r.orders[0].created, '2026-10-01 10:05');
  assert.equal(r.orders[0].collect, true);
});

// ---------------------------------------------------------------------------
// Review requests (the Reviews tab on Greg's admin page)
// ---------------------------------------------------------------------------

const { MockSpreadsheet } = require('./gas-mock');

// Two buyers (Jane twice, Liam), one unpaid order, and a Feedback Sheet where Liam has reviewed.
function withBuyers() {
  const feedback = new MockSpreadsheet();
  const reviews = [['Received', 'Stars', 'Flavour', 'Used for', 'Review', 'Name', 'Email', 'May post', 'Verified buyer', 'Invoice', 'Show on site'],
    ['2026-10-30 09:00', 5, 'Orange', '', 'Great', 'Liam', 'Liam@Example.com', 'yes', 'yes', 'SJ-0002', '']];
  feedback.insertSheet('Reviews').getRange(1, 1, reviews.length, reviews[0].length).setValues(reviews);
  const gas = createGas({ sheets: { 'feedback-id': feedback } });
  gas.run('setup()');
  const key = gas.key();
  gas.call(Object.assign({ action: 'saveSettings', key }, { values: Object.assign({ price: '40', delivery_fee: '30', delivery_quote: 'no', pudo_shipping: 'no', alert_email: 'greg@example.com' }, BANK) }));
  gas.store.set('FEEDBACK_SHEET_ID', 'https://docs.google.com/spreadsheets/d/feedback-id/edit#gid=0');
  const place = (over) => { const r = gas.call(order(over)); assert.equal(r.ok, true, JSON.stringify(r)); gas.clock.now += 3600000; return r.order.invoice; };
  const jane1 = place({ name: 'Jane Doe', email: 'jane@example.com' });
  const liam = place({ name: 'Liam Botha', email: 'liam@example.com' });
  const jane2 = place({ name: 'Jane Doe', email: 'Jane@Example.com', qty: 5, expectedTotal: 230 });
  place({ name: 'Unpaid Una', email: 'una@example.com' });
  [jane1, liam, jane2].forEach((inv) => assert.equal(gas.call({ action: 'setStatus', key, invoice: inv, status: 'Paid' }).ok, true));
  gas.call({ action: 'setStatus', key, invoice: jane1, status: 'Delivered' });
  gas.mail.length = 0;
  return { gas, key, jane1, jane2, liam };
}

test('reviews: buyers by email, with who was asked and who reviewed', () => {
  const { gas, key, jane2 } = withBuyers();
  const r = gas.call({ action: 'reviews', key });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.reviewsConnected, true);
  const by = Object.fromEntries(r.customers.map((c) => [c.email, c]));
  assert.deepEqual(Object.keys(by).sort(), ['jane@example.com', 'liam@example.com'], 'only paid or delivered orders with an email');
  assert.equal(by['jane@example.com'].orders, 2);
  assert.equal(by['jane@example.com'].lastInvoice, jane2);
  assert.equal(by['jane@example.com'].status, 'not_asked');
  assert.equal(by['liam@example.com'].status, 'reviewed', 'matched by email, whatever the capitals');
  assert.equal(by['liam@example.com'].stars, 5);
  assert.equal(by['liam@example.com'].reviewedOn, '2026-10-30 09:00');
  assert.equal(typeof r.emailsLeft, 'number');

  // Without the Feedback Sheet, it still works and says why reviews are missing.
  gas.store.delete('FEEDBACK_SHEET_ID');
  const r2 = gas.call({ action: 'reviews', key });
  assert.equal(r2.reviewsConnected, false);
  assert.match(r2.reviewsMessage, /FEEDBACK_SHEET_ID/);
  assert.equal(r2.customers.find((c) => c.email === 'liam@example.com').status, 'not_asked');
});

test('reviews: the email has five star links with the email after #, the code, and a way to stop', () => {
  const { gas, key, jane2 } = withBuyers();
  const r = gas.call({ action: 'sendReviews', key, list: [{ email: 'jane@example.com', code: 'thanks25' }] });
  assert.deepEqual([r.ok, r.sent], [true, 1], JSON.stringify(r));
  assert.equal(gas.mail.length, 1);
  const m = gas.mail[0];
  assert.equal(m.to, 'jane@example.com');
  assert.equal(m.subject, 'How were your Supa Juice gels?');
  assert.equal(m.replyTo, 'greg@example.com');
  for (let n = 1; n <= 5; n++) assert.ok(m.htmlBody.includes('https://supajuice.co.za/feedback/#review&amp;stars=' + n + '&amp;email=jane%40example.com'), 'star ' + n);
  assert.match(m.htmlBody, /Hi Jane,/);
  assert.match(m.htmlBody, /THANKS25/);
  assert.match(m.body, /THANKS25/);
  const row = gas.rows('Review requests')[0];
  assert.match(row.Token, /^[0-9a-f]{32}$/);
  assert.ok(m.htmlBody.includes('?action=noreviews&amp;t=' + row.Token));
  assert.deepEqual([row.Email, row.Name, row.Invoice, row.Code, row['Opted out']], ['jane@example.com', 'Jane Doe', jane2, 'THANKS25', '']);
  assert.match(row.Sent, /^\d{4}-\d\d-\d\d \d\d:\d\d$/);
  const jane = gas.call({ action: 'reviews', key }).customers.find((c) => c.email === 'jane@example.com');
  assert.deepEqual([jane.status, jane.asked, jane.codes], ['asked', 1, ['THANKS25']]);

  // Without a code, there is no code in the email.
  gas.call({ action: 'sendReviews', key, list: [{ email: 'liam@example.com' }] });
  assert.doesNotMatch(gas.mail[1].htmlBody, /code for next time/);
});

test('reviews: a different code per person, only to buyers, once per send, and checked codes', () => {
  const { gas, key } = withBuyers();
  const r = gas.call({ action: 'sendReviews', key, list: [
    { email: 'jane@example.com', code: 'RUN10' }, { email: 'liam@example.com', code: 'THANKS25' },
    { email: 'jane@example.com', code: 'RUN10' }, { email: 'una@example.com' }, { email: 'stranger@example.com' }] });
  assert.equal(r.sent, 2);
  assert.deepEqual(gas.mail.map((m) => [m.to, /RUN10/.test(m.htmlBody), /THANKS25/.test(m.htmlBody)]),
    [['jane@example.com', true, false], ['liam@example.com', false, true]]);
  assert.deepEqual(r.results.filter((x) => !x.ok).map((x) => x.email), ['una@example.com', 'stranger@example.com'], 'unpaid and unknown people are never emailed');
  assert.equal(gas.call({ action: 'sendReviews', key, list: [{ email: 'jane@example.com', code: 'no good!' }] }).error, 'invalid');
  assert.equal(gas.call({ action: 'sendReviews', key, list: [] }).error, 'invalid');
  assert.equal(gas.call({ action: 'sendReviews', key, list: Array.from({ length: 41 }, () => ({ email: 'jane@example.com' })) }).error, 'invalid');
});

test("reviews: the stop link means no more review emails to that person", () => {
  const { gas, key } = withBuyers();
  gas.call({ action: 'sendReviews', key, list: [{ email: 'jane@example.com' }] });
  const token = gas.rows('Review requests')[0].Token;
  const page = gas.ctx.doGet({ parameter: { action: 'noreviews', t: token } });
  assert.match(page.getContent(), /get review emails from Supa Juice again/);
  assert.match(gas.rows('Review requests')[0]['Opted out'], /^\d{4}-\d\d-\d\d \d\d:\d\d$/);
  const jane = gas.call({ action: 'reviews', key }).customers.find((c) => c.email === 'jane@example.com');
  assert.equal(jane.status, 'opted_out');
  const again = gas.call({ action: 'sendReviews', key, list: [{ email: 'jane@example.com' }] });
  assert.deepEqual([again.sent, again.results[0].reason], [0, 'Asked not to get review emails.']);
  assert.equal(gas.mail.length, 1, 'no second email');
  // A made-up token does nothing.
  assert.match(gas.ctx.doGet({ parameter: { action: 'noreviews', t: 'abcdefabcdefabcdefabcdef' } }).getContent(), /link didn/);
  assert.match(gas.ctx.doGet({ parameter: { action: 'noreviews', t: '<script>' } }).getContent(), /link didn/);
});

test('reviews: preview sends nothing, the quota is respected, and only the admin key opens it', () => {
  const { gas, key } = withBuyers();
  const p = gas.call({ action: 'previewReview', key, email: 'jane@example.com', code: 'thanks25' });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.match(p.html, /How were your gels\?/);
  assert.match(p.html, /THANKS25/);
  assert.equal(gas.mail.length, 0);
  assert.equal(gas.sheet('Review requests'), null, 'nothing noted');
  assert.equal(gas.call({ action: 'previewReview', key, email: 'stranger@example.com' }).error, 'not_found');

  gas.mailQuota.left = 1;
  const r = gas.call({ action: 'sendReviews', key, list: [{ email: 'jane@example.com' }, { email: 'liam@example.com' }] });
  assert.equal(r.sent, 1);
  assert.equal(r.results[1].reason, 'No emails left today.');
  assert.equal(r.emailsLeft, 0);

  gas.run('makeReadKey()');
  for (const action of ['reviews', 'previewReview', 'sendReviews']) {
    assert.equal(gas.call({ action, email: 'jane@example.com', list: [{ email: 'jane@example.com' }] }).error, 'unauthorized', action);
    assert.equal(gas.call({ action, key: gas.store.get('READ_KEY'), list: [] }).error, 'unauthorized', action + ' with the read key');
  }
});

test('reviews: Greg can change the words; {name} is filled in, text stays text, and the stars and stop link stay', () => {
  const { gas, key } = withBuyers();
  const words = {
    subject: 'A quick one, {name}?',
    heading: 'Loved them? <b>Tell us</b>',
    message: 'Hi {name},\n\nThanks for running with us.\nTap a star below.',
    codeLine: 'Your next gels are cheaper with:'
  };
  const p = gas.call({ action: 'previewReview', key, email: 'jane@example.com', code: 'RUN10', words });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal(p.subject, 'A quick one, Jane?');
  assert.ok(p.html.includes('Loved them? &lt;b&gt;Tell us&lt;/b&gt;'), 'typed HTML is shown as text');
  assert.ok(!p.html.includes('<b>Tell us'));
  assert.match(p.html, /Hi Jane,<\/p>.*Thanks for running with us\.<br>Tap a star below\./s);
  assert.match(p.html, /Your next gels are cheaper with:<br><strong[^>]*>RUN10/);
  assert.equal((p.html.match(/#review&amp;stars=[1-5]&amp;/g) || []).length, 5, 'the five stars are always there');
  assert.match(p.html, /Don't ask me for reviews again/);
  assert.equal(p.defaults.heading, 'How were your gels?');

  const r = gas.call({ action: 'sendReviews', key, list: [{ email: 'jane@example.com' }], words });
  assert.equal(r.sent, 1);
  assert.equal(gas.mail[0].subject, 'A quick one, Jane?');
  assert.match(gas.mail[0].body, /Hi Jane,\n\nThanks for running with us\./);

  // Empty boxes fall back to the usual words; too long is refused.
  const d = gas.call({ action: 'previewReview', key, email: 'liam@example.com', words: { subject: '  ', message: '' } });
  assert.equal(d.subject, 'How were your Supa Juice gels?');
  assert.match(d.html, /Hi Liam, thank you for ordering from us\./);
  assert.equal(gas.call({ action: 'previewReview', key, email: 'liam@example.com', words: { subject: 'x'.repeat(121) } }).error, 'invalid');
});

// ---------------------------------------------------------------------------
// Collection reminders
// ---------------------------------------------------------------------------
// The mock clock is Wed 28 Oct 2026, 15:41 in Cape Town, so "tomorrow" is Thu 29 Oct.

const remind = (gas) => gas.run('sendCollectionReminders()');
const reminders = (gas) => gas.mail.filter((m) => /^Reminder:/.test(m.subject));

test('setup turns on one daily reminder run at about 5pm, and running it again keeps just one', () => {
  const gas = createGas();
  gas.run('setup()');
  gas.run('setup()');
  const runs = gas.triggers.filter((x) => x.getHandlerFunction() === 'sendCollectionReminders');
  assert.equal(runs.length, 1);
  const t = runs[0];
  assert.equal(t.getHandlerFunction(), 'sendCollectionReminders');
  assert.equal(t.everyDays, 1);
  assert.equal(t.atHour, 17);
  assert.equal(t.nearMinute, 0);
});

test('everyone collecting tomorrow gets one reminder with when, where and what, and replies go to Greg', () => {
  const { gas, key } = ready();
  gas.call({ action: 'saveSettings', key, values: { collection_address: '267 High Level Road, Sea Point' } });
  gas.call(pickup({ qty: 5, expectedTotal: 200, flavours: { orange: 3, cranberry: 2 } })); // SJ-0001, awaiting payment
  gas.call(pickup({ name: 'Paid Pam', email: 'pam@example.com', collectAt: TOMORROW + ' 17:30' })); // SJ-0002
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0002', status: 'Paid' });
  gas.call(pickup({ name: 'Cancel Carl', email: 'carl@example.com', collectAt: TOMORROW + ' 18:00' })); // SJ-0003
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0003', status: 'Cancelled' });
  gas.call(pickup({ name: 'Later Lu', email: 'lu@example.com', collectAt: '2026-10-30 17:00' })); // SJ-0004, not tomorrow
  gas.call(order({ name: 'Door Dee', email: 'dee@example.com' })); // SJ-0005, a delivery
  gas.call(dm(key, { collect: true, collectAt: TOMORROW + ' 18:30' })); // SJ-0006, no email

  const r = remind(gas);
  assert.equal(r.sent, 2);
  const sent = reminders(gas);
  assert.deepEqual(sent.map((m) => m.to).sort(), ['jane@example.com', 'pam@example.com']);

  const jane = sent.find((m) => m.to === 'jane@example.com');
  assert.equal(jane.subject, 'Reminder: collect your Supa Juice order tomorrow (SJ-0001)');
  assert.equal(jane.replyTo, 'greg@example.com');
  assert.match(jane.body, /^Hi Jane Doe,/);
  assert.match(jane.body, /When: +Thu 29 Oct, 17:00 to 17:30/);
  assert.match(jane.body, /Where: +267 High Level Road, Sea Point/);
  assert.match(jane.body, /What: +5 x Running gel sachet \(3 Orange, 2 Cranberry\)/);
  assert.match(jane.body, /Order: +SJ-0001/);
  assert.match(jane.body, /not received payment for this order yet \(R200\)/);
  assert.match(jane.body, /reply to this email/i);

  const pam = sent.find((m) => m.to === 'pam@example.com');
  assert.doesNotMatch(pam.body, /payment/);
  assert.match(pam.body, /17:30 to 18:00/);

  // A second run the same day sends nothing new.
  assert.equal(remind(gas).sent, 0);
  assert.equal(reminders(gas).length, 2);
});

test('a moved collection gets a fresh reminder, and switching reminders off stops them', () => {
  const { gas, key } = ready();
  gas.call(pickup()); // SJ-0001, tomorrow 17:00
  gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' });
  assert.equal(remind(gas).sent, 1);
  gas.call({ action: 'setCollectTime', key, invoice: 'SJ-0001', collectAt: TOMORROW + ' 18:00' });
  assert.equal(remind(gas).sent, 1, 'the new time is reminded');
  assert.match(reminders(gas)[1].body, /18:00 to 18:30/);

  // The next day, Friday's collection is reminded on Thursday.
  gas.call(pickup({ name: 'Fri', email: 'fri@example.com', collectAt: '2026-10-30 17:00' }));
  gas.clock.now += 86400000;
  assert.equal(remind(gas).sent, 1);

  const off = gas.call({ action: 'saveSettings', key, values: { collection_reminders: 'no' } });
  assert.equal(off.ok, true, JSON.stringify(off));
  gas.call(pickup({ name: 'Sat', email: 'sat@example.com', collectAt: '2026-10-31 17:00' }));
  assert.equal(remind(gas).sent, 0);
  assert.equal(gas.call({ action: 'saveSettings', key, values: { collection_reminders: 'maybe' } }).error, 'invalid');
});

// ---------------------------------------------------------------------------
// Door delivery priced by The Courier Guy
// ---------------------------------------------------------------------------

function withCourier(values) {
  const env = ready();
  const r = env.gas.call({ action: 'saveSettings', key: env.key, values: Object.assign({ collection_address: '267 High Level Road, Sea Point, Cape Town, 8005' }, values || {}) });
  assert.equal(r.ok, true, JSON.stringify(r));
  env.gas.store.set('COURIER_API_KEY', 'tcg_live_key');
  return env;
}
const DOOR = { street: '12 Beach Rd', unit: 'Flat 4, Ocean View', suburb: 'Sea Point', city: 'Cape Town', code: '8005', province: 'Western Cape' };
const doorOrder = (over) => order(Object.assign({ door: DOOR, address: '', qty: 3, expectedTotal: 120 + 90, requestId: rid() }, over));
const quoteFor = (over) => Object.assign({ action: 'deliveryQuote', qty: 3, door: DOOR }, over);

test('door prices from The Courier Guy are offered only with a key and an address to send from', () => {
  const { gas, key } = ready();
  gas.store.set('COURIER_API_KEY', 'tcg_live_key');
  assert.equal(gas.call({ action: 'config' }).config.courier, null, 'no address to send from yet');
  assert.equal(gas.call(quoteFor()).error, 'no_quote');
  gas.call({ action: 'saveSettings', key, values: { courier_from: '267 High Level Road, Sea Point, Cape Town, 8005' } });
  assert.deepEqual(gas.call({ action: 'config' }).config.courier, { max: 72 });
  gas.store.delete('COURIER_API_KEY');
  assert.equal(gas.call({ action: 'config' }).config.courier, null, 'no key, no courier prices');
  assert.equal(gas.courier.requests.length, 0);
});

test('a door price is the cheapest Courier Guy rate plus the extra, rounded up, and is kept for a while', () => {
  const { gas, key } = withCourier({ courier_extra: '6' });
  const r = gas.call(quoteFor());
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.quote, { fee: 96, service: 'Economy' }, 'R89.50 + R6 = R95.50, rounded up; a cheaper Flyer (courier bag) rate is skipped');
  const sent = gas.courier.last();
  assert.equal(sent.url, 'https://api.portal.thecourierguy.co.za/rates');
  assert.equal(sent.headers.Authorization, 'Bearer tcg_live_key');
  assert.deepEqual(sent.body.parcels, [{ submitted_length_cm: 60, submitted_width_cm: 17, submitted_height_cm: 8, submitted_weight_kg: 0.64 }],
    '3 sachets go in the Extra Small box: 3 x 130 g + 250 g');
  assert.equal(sent.body.collection_address.street_address, '267 High Level Road');
  assert.equal(sent.body.collection_address.zone, 'Western Cape');
  assert.equal(sent.body.delivery_address.local_area, 'Sea Point');
  assert.equal(sent.body.delivery_address.code, '8005');
  assert.equal(sent.body.declared_value, 120);

  // The same address again is not asked twice.
  gas.call(quoteFor());
  assert.equal(gas.courier.requests.length, 1);
  // Further away costs more, and more gels go in a bigger box.
  assert.equal(gas.call(quoteFor({ door: Object.assign({}, DOOR, { suburb: 'Sandton', city: 'Johannesburg', code: '2196', province: 'Gauteng' }) })).quote.fee, 152);
  gas.call(quoteFor({ qty: 20 }));
  assert.equal(gas.courier.last().body.parcels[0].submitted_width_cm, 41);
  // A different address to send from is used once saved.
  gas.call({ action: 'saveSettings', key, values: { courier_from: '1 Main Rd, Green Point, Cape Town, 8051' } });
  gas.call(quoteFor());
  assert.equal(gas.courier.last().body.collection_address.local_area, 'Green Point');
});

test('a door price needs the whole address, and says so when The Courier Guy cannot price it', () => {
  const { gas } = withCourier();
  assert.match(gas.call(quoteFor({ door: Object.assign({}, DOOR, { code: '80' }) })).message, /4-digit postal code/);
  assert.match(gas.call(quoteFor({ door: Object.assign({}, DOOR, { suburb: '' }) })).message, /suburb/);
  assert.match(gas.call(quoteFor({ door: Object.assign({}, DOOR, { province: 'Atlantis' }) })).message, /province/);
  const lost = gas.call(quoteFor({ door: Object.assign({}, DOOR, { code: '0000' }) }));
  assert.equal(lost.error, 'no_quote');
  assert.match(lost.message, /suburb and postal code/);
  gas.courier.down = true;
  assert.equal(gas.call(quoteFor({ qty: 4 })).error, 'no_quote');
  assert.equal(gas.call(quoteFor({ qty: 0 })).error, 'invalid');
});

test('a door order is charged the Courier Guy price straight away and can be paid by card on the page', () => {
  const { gas } = withCourier();
  gas.store.set('PAYSTACK_SECRET_KEY', 'sk_test_abc123');
  assert.equal(gas.call(quoteFor()).quote.fee, 90);
  const r = gas.call(doorOrder());
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.status, 'Awaiting payment', 'no waiting for Greg to set a fee');
  assert.equal(r.order.fee, 90);
  assert.equal(r.order.total, 210);
  assert.equal(r.order.address, 'Flat 4, Ocean View, 12 Beach Rd, Sea Point, Cape Town, 8005');
  assert.equal(gas.courier.requests.length, 1, 'the price the customer saw is reused');
  // Paid on the page, so no unpaid invoice, and nothing to Greg until it is paid.
  assert.equal(gas.mail.length, 0);
  // Paying by card works for a door order. Then Greg is told what to book.
  assert.equal(gas.call(startPay()).ok, true);
  const tx = gas.paystack.last();
  assert.equal(tx.amount, 21000);
  gas.paystack.pay(tx.reference);
  gas.call({ action: 'confirmPayment', reference: tx.reference });
  const alert = gas.mail.find((m) => m.to === 'greg@example.com');
  assert.match(alert.subject, /^Paid order SJ-0001/);
  assert.match(alert.body, /Courier: The Courier Guy Economy, quoted R89\.50\. Book it in The Courier Guy portal\./);
  assert.match(alert.body, /Delivery: R90/);
});

test('a door total that no longer matches the Courier Guy price is refused with the new price', () => {
  const { gas } = withCourier();
  const r = gas.call(doorOrder({ expectedTotal: 200 }));
  assert.equal(r.error, 'quote_changed');
  assert.deepEqual(r.quote, { fee: 90, service: 'Economy' });
  assert.match(r.message, /now R90/);
  assert.equal(gas.rows('Orders').length, 0);
});

test('when The Courier Guy cannot price a door order, it waits for Greg to set the fee', () => {
  const { gas } = withCourier();
  gas.courier.down = true;
  const r = gas.call(doorOrder({ expectedTotal: 120 }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.status, 'New request');
  assert.equal(r.order.total, 120);
  assert.match(gas.mail.find((m) => m.to === 'greg@example.com').subject, /set the delivery fee/);
  // A missing part of the address is never sent as an order.
  assert.match(gas.call(doorOrder({ door: Object.assign({}, DOOR, { city: '' }) })).message, /city/);
});

test('free delivery from a code leaves the Courier Guy price off', () => {
  const { gas, key } = withCourier();
  gas.call({ action: 'saveSettings', key, values: { discount_codes: 'FREESHIP delivery on' } });
  const r = gas.call(doorOrder({ code: 'FREESHIP', expectedTotal: 120 }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.status, 'Awaiting payment');
  assert.equal(r.order.fee, 0);
});

test('the address parcels leave from must be street, suburb, city and postal code', () => {
  const { gas, key } = ready();
  const bad = gas.call({ action: 'saveSettings', key, values: { courier_from: 'Sea Point' } });
  assert.equal(bad.error, 'invalid');
  assert.match(bad.message, /street, suburb, city, postal code/);
  assert.equal(gas.call({ action: 'saveSettings', key, values: { courier_extra: 'lots' } }).error, 'invalid');
  assert.equal(gas.call({ action: 'saveSettings', key, values: { courier_from: '9 Crinum Rd, Mandalay, Cape Town, 7785, Western Cape', courier_extra: '15' } }).ok, true);
});


test('with card payments on, Greg hears about an order only once it is paid or the customer picks bank transfer', () => {
  const { gas } = withCard();
  // withCard places SJ-0001 (a collection). Nothing has gone to Greg or the customer yet.
  assert.ok(!gas.mail.some((m) => m.to === 'greg@example.com'), 'an unpaid card order is not sent to Greg');

  // The customer opens the bank transfer details: Greg is told, the customer gets the invoice.
  const eft = (over) => gas.call(Object.assign({ action: 'payByEft', invoice: 'SJ-0001', email: 'jane@example.com' }, over));
  assert.equal(eft({ email: 'someone@else.com' }).error, 'not_found');
  assert.equal(eft().ok, true);
  const toGreg = gas.mail.filter((m) => m.to === 'greg@example.com');
  assert.equal(toGreg.length, 1);
  assert.match(toGreg[0].subject, /^New order SJ-0001: .*paying by bank transfer/);
  assert.match(toGreg[0].body, /Don't pack it until the money is in/);
  assert.equal(gas.mail.filter((m) => m.to === 'jane@example.com').length, 1, 'the invoice with bank details');
  // Only once, however often they open it.
  eft();
  assert.equal(gas.mail.length, 2);

  // Paying by card afterwards still tells Greg it is paid.
  gas.call(startPay());
  const tx = gas.paystack.last();
  gas.paystack.pay(tx.reference);
  gas.call({ action: 'confirmPayment', reference: tx.reference });
  assert.match(gas.mail.filter((m) => m.to === 'greg@example.com').pop().subject, /^Paid order SJ-0001/);
  // A paid order asks nothing more.
  const before = gas.mail.length;
  assert.equal(eft().ok, true);
  assert.equal(gas.mail.length, before);
});

test('without card payments, Greg is still told straight away', () => {
  const { gas } = ready();
  gas.call(order({ requestId: rid() }));
  assert.match(gas.mail.find((m) => m.to === 'greg@example.com').subject, /^New order SJ-0001/);
});

// Free delivery for big orders: to the door or a Pudo locker, from 20 gels by default.
test('delivery is free from 20 gels, to a locker or the door, and works with a discount code', () => {
  const { gas, key } = readyQuote();
  assert.equal(gas.call({ action: 'saveSettings', key, values: { locker_fees: '14 90, 29 120, 500 150', max_quantity: '100', delivery_quote: 'no', discount_codes: 'SUPA15 15 on' } }).ok, true);
  assert.equal(gas.call({ action: 'config' }).config.freeDeliveryFrom, 20);
  // 19 to a locker still pays R120; 20 and more pay nothing.
  assert.equal(gas.call(order({ ship: 'locker', address: '12 Main Rd', qty: 19, expectedTotal: 19 * 40 + 120, requestId: rid() })).order.fee, 120);
  const locker = gas.call(order({ ship: 'locker', address: '12 Main Rd', qty: 20, expectedTotal: 800, requestId: rid() }));
  assert.equal(locker.ok, true, JSON.stringify(locker));
  assert.equal(locker.order.fee, 0);
  assert.equal(locker.order.status, 'Awaiting payment', 'paid straight away, not a request');
  // To the door too.
  const door = gas.call(order({ qty: 25, expectedTotal: 1000, requestId: rid() }));
  assert.equal(door.ok, true, JSON.stringify(door));
  assert.equal(door.order.fee, 0);
  assert.equal(door.order.status, 'Awaiting payment');
  // Below 20 to the door the usual fee is charged.
  assert.equal(gas.call(order({ qty: 19, expectedTotal: 19 * 40 + 30, requestId: rid() })).order.fee, 30);
  // With 15% off the gels: 20 x 40 = 800, less 120, and no delivery.
  const both = gas.call(order({ ship: 'locker', address: '12 Main Rd', qty: 20, code: 'SUPA15', expectedTotal: 680, requestId: rid() }));
  assert.equal(both.ok, true, JSON.stringify(both));
  assert.equal(both.order.total, 680);
  assert.equal(both.order.freeDelivery, false, 'the code still shows as 15% off, not free delivery');
});

test('even with fees confirmed per order, a 20 gel delivery is not a request', () => {
  const { gas } = readyQuote();
  const r = gas.call(order({ qty: 20, expectedTotal: 800, requestId: rid() }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.status, 'Awaiting payment');
  assert.equal(r.order.fee, 0);
});

test('free delivery can be changed or turned off on the admin page', () => {
  const { gas, key } = readyQuote();
  assert.equal(gas.call({ action: 'saveSettings', key, values: { free_delivery_from: '0' } }).ok, true);
  assert.equal(gas.call({ action: 'config' }).config.freeDeliveryFrom, 0);
  assert.equal(gas.call({ action: 'saveSettings', key, values: { free_delivery_from: '12' } }).ok, true);
  assert.equal(gas.call({ action: 'config' }).config.freeDeliveryFrom, 12);
  ['abc', '-1', '2.5', '500'].forEach((v) => {
    assert.equal(gas.call({ action: 'saveSettings', key, values: { free_delivery_from: v } }).error, 'invalid', v);
  });
  // A number above the most per order means no order could reach it, so it is off.
  assert.equal(gas.call({ action: 'saveSettings', key, values: { free_delivery_from: '150' } }).ok, true);
  assert.equal(gas.call({ action: 'config' }).config.freeDeliveryFrom, 0);
});

test('dropping a paid delivery order at the courier emails the customer once, and can be undone', () => {
  const { gas, key } = ready();
  gas.call(order({ flavours: { orange: 2, cranberry: 1 } }));
  const drop = (over) => gas.call(Object.assign({ action: 'courier', key, invoice: 'SJ-0001' }, over));

  // Not before it is paid.
  assert.equal(drop().error, 'invalid');

  gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' });
  gas.mail.length = 0;
  gas.clock.now += 3600 * 1000;
  let r = drop();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.emailed, true);
  assert.equal(r.order.status, 'Paid', 'it stays Paid until it is delivered');
  assert.equal(r.order.courierOn, '2026-10-28 16:41');
  assert.deepEqual(r.order.flavours, { orange: 2, cranberry: 1 }, 'flavours still read from their own columns');
  assert.equal(gas.mail.length, 1);
  const m = gas.mail[0];
  assert.equal(m.to, 'jane@example.com');
  assert.equal(m.replyTo, 'greg@example.com');
  assert.equal(m.subject, 'Your Supa Juice order is on its way (SJ-0001)');
  assert.match(m.body, /Hi Jane Doe,/);
  assert.match(m.body, /dropped at the courier and is on its way to you/);
  assert.match(m.body, /3 x Running gel sachet \(2 Orange, 1 Cranberry\)/);
  assert.match(m.body, /To: +12 Beach Rd, Sea Point/);

  // The sheet keeps the date in its own column.
  const sheet = gas.sheet('Orders');
  assert.equal(sheet.getRange(1, 26).getValue(), 'At courier on');
  assert.equal(sheet.getRange(2, 26).getValue(), '2026-10-28 16:41');
  assert.equal(gas.call({ action: 'list', key }).orders[0].courierOn, '2026-10-28 16:41');

  // A second tap sends nothing more.
  assert.equal(drop().emailed, undefined);
  assert.equal(gas.mail.length, 1);

  // Then delivered as before, keeping the courier date.
  r = gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Delivered' });
  assert.equal(r.order.courierOn, '2026-10-28 16:41');
  r = gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Paid' });

  // Undo takes it back off without an email.
  r = drop({ undo: true });
  assert.equal(r.order.courierOn, '');
  assert.equal(gas.mail.length, 1);

  // Undoing paid clears it too.
  drop();
  r = gas.call({ action: 'setStatus', key, invoice: 'SJ-0001', status: 'Awaiting payment' });
  assert.equal(r.order.courierOn, '');
});

test('a Pudo locker order gets the locker wording; collections and orders with no email are handled', () => {
  const { gas, key } = readyWithCollection();
  const made = gas.call(dm(key, { name: 'Lee', email: 'lee@example.com', address: 'Pudo locker near: 5 Main Rd, Claremont', collect: false, price: '40', fee: '90' }));
  assert.equal(made.ok, true, JSON.stringify(made));
  const inv = made.order.invoice;
  gas.call({ action: 'setStatus', key, invoice: inv, status: 'Paid' });
  gas.mail.length = 0;
  const r = gas.call({ action: 'courier', key, invoice: inv });
  assert.equal(r.emailed, true);
  assert.match(gas.mail[0].body, /the Pudo locker nearest 5 Main Rd, Claremont/);
  assert.match(gas.mail[0].body, /Pudo will send you a message/);

  // No email address: marked, nothing sent.
  const quiet = gas.call(dm(key, { name: 'Max', address: '1 Long St', collect: false, price: '40', fee: '90' }));
  gas.call({ action: 'setStatus', key, invoice: quiet.order.invoice, status: 'Paid' });
  const q = gas.call({ action: 'courier', key, invoice: quiet.order.invoice });
  assert.equal(q.ok, true);
  assert.ok(q.order.courierOn);
  assert.equal(q.emailed, undefined);

  // Collections never go to a courier.
  const c = gas.call(dm(key, { name: 'Col', email: 'col@example.com', collect: true, price: '40', collectAt: '2026-10-29 17:00' }));
  gas.call({ action: 'setStatus', key, invoice: c.order.invoice, status: 'Paid' });
  assert.equal(gas.call({ action: 'courier', key, invoice: c.order.invoice }).error, 'invalid');

  // Needs the admin key.
  assert.equal(gas.call({ action: 'courier', invoice: inv }).error, 'unauthorized');
});

test('bulk "dropped at courier" emails each paid delivery order', () => {
  const { gas, key } = ready();
  gas.call(order());
  gas.call(order({ email: 'kim@example.com', name: 'Kim' }));
  gas.call({ action: 'bulk', key, op: 'paid', invoices: ['SJ-0001', 'SJ-0002'] });
  gas.mail.length = 0;
  const r = gas.call({ action: 'bulk', key, op: 'courier', invoices: ['SJ-0001', 'SJ-0002'] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.results.filter((x) => x.emailed === true).length, 2);
  assert.deepEqual(gas.mail.map((m) => m.to).sort(), ['jane@example.com', 'kim@example.com']);
});
