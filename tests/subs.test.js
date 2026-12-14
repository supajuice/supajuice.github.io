'use strict';
// Subscriptions: subscribing, the monthly box, pausing, changing plan, the race-month nudge.
// Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGas } = require('./gas-mock');

let seq = 0;
const rid = () => 'sub_req_' + String(++seq).padStart(6, '0');
const DAY = 86400000;

// Price 25, fixed Pudo locker prices, free delivery from 20, card payments on.
function ready() {
  const gas = createGas();
  gas.run('setup()');
  const key = gas.key();
  const saved = gas.call({
    action: 'saveSettings', key, values: {
      price: '25', delivery_quote: 'no', pudo_shipping: 'no', alert_email: 'greg@example.com',
      locker_fees: '14 90, 29 120, 500 150', free_delivery_from: '20', max_quantity: '100',
      bank_name: 'Test Bank', account_holder: 'G Bolus', account_number: '0012345678'
    }
  });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  gas.store.set('PAYSTACK_SECRET_KEY', 'sk_test_abc123');
  return { gas, key };
}

const join = (over) => Object.assign({
  action: 'subscribe', name: 'Jane', email: 'jane@example.com', contact: '082 000 0000', plan: 15,
  ship: 'locker', address: '12 Beach Rd, Sea Point', flavours: { orange: 10, cranberry: 5 },
  answers: 'Running · marathon in 2-4 months', requestId: rid(), expectedTotal: 15 * 21 + 120, website: ''
}, over);

const tokenFrom = (mail) => /#manage=([0-9a-f]{64})/.exec(mail.body)[1];
const subs = (gas) => gas.rows('Subscriptions');
const orders = (gas) => gas.rows('Orders');

test('setup makes the Subscriptions tab, the plans setting and the daily box run', () => {
  const { gas } = ready();
  assert.equal(gas.sheet('Subscriptions').getRange(1, 1, 1, 3).getValues()[0].join('|'), 'ID|Created|Status');
  assert.ok(gas.triggers.some((t) => t.getHandlerFunction() === 'sendSubscriptionBoxes' && t.atHour === 9));
  assert.ok(gas.triggers.some((t) => t.getHandlerFunction() === 'sendCollectionReminders'), 'the reminder run is kept');
  gas.run('setup()');
  assert.equal(gas.triggers.filter((t) => t.getHandlerFunction() === 'sendSubscriptionBoxes').length, 1);
  const cfg = gas.call({ action: 'config' }).config;
  assert.deepEqual(cfg.subPlans, [{ qty: 10, price: 22 }, { qty: 15, price: 21 }, { qty: 25, price: 20 }, { qty: 40, price: 19 }]);
});

test('the plans setting is checked', () => {
  const { gas, key } = ready();
  const bad = gas.call({ action: 'saveSettings', key, values: { sub_plans: '15 21, 10 22' } });
  assert.equal(bad.ok, false);
  const ok = gas.call({ action: 'saveSettings', key, values: { sub_plans: '10 R22, 20 19.5' } });
  assert.equal(ok.ok, true);
  assert.equal(ok.values.sub_plans, '10 22, 20 19.5');
  gas.call({ action: 'saveSettings', key, values: { sub_plans: '' } });
  assert.equal(gas.call(join()).error, 'not_ready', 'blank plans: no new subscriptions');
});

test('subscribing makes the subscription and a first box at the plan price, paid on the page', () => {
  const { gas } = ready();
  const r = gas.call(join());
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.qty, 15);
  assert.equal(r.order.price, 21);
  assert.equal(r.order.fee, 120);
  assert.equal(r.order.total, 435);
  assert.equal(r.order.status, 'Awaiting payment');
  assert.equal(r.order.source, 'sub');
  assert.equal(r.sub.plan, 'Supa 15');
  assert.equal(r.sub.nextBox, '2026-11-28');

  const row = subs(gas)[0];
  assert.equal(row.ID, 'SUB-0001');
  assert.equal(row.Status, 'Active');
  assert.equal(row['Last box'], r.order.invoice);
  assert.match(orders(gas)[0].Notes, /Subscription SUB-0001 \(Supa 15\), box 1/);

  // The customer gets a welcome with the pay link and the manage link. Greg hears about it.
  const welcome = gas.mail.find((m) => m.to === 'jane@example.com');
  assert.match(welcome.subject, /Welcome/);
  assert.match(welcome.body, /\?pay=SJ-0001#jane%40example\.com/);
  assert.match(welcome.body, /subscribe\.html#manage=[0-9a-f]{64}/);
  assert.ok(gas.mail.some((m) => m.to === 'greg@example.com' && /New subscription SUB-0001/.test(m.subject)));
  assert.ok(!gas.mail.some((m) => /ready to pack/.test(m.subject || '')), 'not packed before it is paid');

  // Paying it works like any order.
  const pay = gas.call({ action: 'startPayment', invoice: r.order.invoice, email: 'jane@example.com', returnUrl: 'https://supajuice.co.za/' });
  gas.paystack.pay(pay.reference);
  assert.equal(gas.call({ action: 'confirmPayment', reference: pay.reference }).paid, true);
  assert.ok(gas.mail.some((m) => m.to === 'greg@example.com' && /ready to pack/.test(m.subject)));
});

test('25 gels and up get free delivery, discount codes do not apply, the total must match', () => {
  const { gas } = ready();
  const wrong = gas.call(join({ plan: 25, flavours: { orange: 25, cranberry: 0 }, expectedTotal: 620 }));
  assert.equal(wrong.ok, false);
  assert.equal(wrong.error, 'price_changed');
  const r = gas.call(join({ plan: 25, flavours: { orange: 25, cranberry: 0 }, expectedTotal: 500, code: 'ANY' }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.fee, 0);
  assert.equal(r.order.total, 500);
  const unknown = gas.call(join({ plan: 12 }));
  assert.equal(unknown.ok, false);
});

test('collecting needs no address or time, and Greg is told to arrange it', () => {
  const { gas } = ready();
  const r = gas.call(join({ ship: '', collect: true, address: '', plan: 10, flavours: null, expectedTotal: 220 }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.order.collect, true);
  assert.equal(r.order.total, 220);
  assert.deepEqual(r.order.flavours, { orange: 5, cranberry: 5 }, 'no flavours chosen: half and half');
  assert.match(orders(gas)[0].Notes, /Arrange a collection time/);
});

test('a double tap gives back the same subscription', () => {
  const { gas } = ready();
  const body = join();
  const a = gas.call(body);
  const b = gas.call(body);
  assert.equal(b.ok, true);
  assert.equal(b.sub.id, a.sub.id);
  assert.equal(subs(gas).length, 1);
  assert.equal(orders(gas).length, 1);
});

test('each month a box is made and emailed with a tap-to-pay link; an unpaid old box is cancelled', () => {
  const { gas } = ready();
  const r = gas.call(join());
  gas.mail.length = 0;
  // The day before: nothing yet.
  gas.clock.now += 30 * DAY; // 27 Nov
  assert.equal(gas.run('sendSubscriptionBoxes()').sent, 0);
  gas.clock.now += DAY; // 28 Nov
  assert.equal(gas.run('sendSubscriptionBoxes()').sent, 1);
  assert.equal(gas.run('sendSubscriptionBoxes()').sent, 0, 'once only');

  const all = orders(gas);
  assert.equal(all.length, 2);
  assert.equal(all[0].Status, 'Cancelled', 'the first box was never paid');
  assert.equal(all[1].Status, 'Awaiting payment');
  assert.equal(all[1]['Unit price'], 21);
  assert.match(all[1].Notes, /box 2/);
  const mail = gas.mail.find((m) => m.to === 'jane@example.com');
  assert.match(mail.subject, /Your Supa 15 box is ready \(SJ-0002\)/);
  assert.match(mail.body, /Tap to pay/);
  assert.match(mail.body, /\?pay=SJ-0002#/);
  assert.match(mail.body, /#manage=/);
  assert.equal(subs(gas)[0]['Next box'], '2026-12-28');
  assert.equal(subs(gas)[0].Boxes, 2);
  assert.equal(r.ok, true);
});

test('a paid box is kept when the next one is made', () => {
  const { gas } = ready();
  const r = gas.call(join());
  const pay = gas.call({ action: 'startPayment', invoice: r.order.invoice, email: 'jane@example.com', returnUrl: 'https://supajuice.co.za/' });
  gas.paystack.pay(pay.reference);
  gas.call({ action: 'confirmPayment', reference: pay.reference });
  gas.clock.now += 31 * DAY;
  gas.run('sendSubscriptionBoxes()');
  assert.deepEqual(orders(gas).map((o) => o.Status), ['Paid', 'Awaiting payment']);
});

test('pausing skips boxes until the pause ends, then they start again by themselves', () => {
  const { gas } = ready();
  gas.call(join());
  const token = tokenFrom(gas.mail.find((m) => m.to === 'jane@example.com'));
  const p = gas.call({ action: 'subChange', token, op: 'pause', months: 1 });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal(p.sub.status, 'Paused');
  assert.equal(p.sub.pausedUntil, '2026-12-28');
  gas.clock.now += 31 * DAY; // 28 Nov: no box
  assert.equal(gas.run('sendSubscriptionBoxes()').sent, 0);
  gas.clock.now += 30 * DAY; // 28 Dec: back on
  assert.equal(gas.run('sendSubscriptionBoxes()').sent, 1);
  assert.equal(subs(gas)[0].Status, 'Active');
  assert.equal(subs(gas)[0]['Next box'], '2027-01-28');
});

test('skip moves the next box a month; pause until restart waits; restarting sends a box when one is due', () => {
  const { gas } = ready();
  gas.call(join());
  const token = tokenFrom(gas.mail.find((m) => m.to === 'jane@example.com'));
  assert.equal(gas.call({ action: 'subChange', token, op: 'skip' }).sub.nextBox, '2026-12-28');
  assert.equal(gas.call({ action: 'subChange', token, op: 'pause', months: 0 }).sub.status, 'Paused');
  gas.clock.now += 90 * DAY;
  assert.equal(gas.run('sendSubscriptionBoxes()').sent, 0);
  const r = gas.call({ action: 'subChange', token, op: 'resume' });
  assert.equal(r.sub.status, 'Active');
  assert.ok(r.order, 'a box is made straight away');
  assert.equal(orders(gas).length, 2);
});

test('restarting soon after a box does not send another one early', () => {
  const { gas } = ready();
  gas.call(join());
  const token = tokenFrom(gas.mail.find((m) => m.to === 'jane@example.com'));
  gas.call({ action: 'subChange', token, op: 'pause', months: 0 });
  gas.clock.now += 5 * DAY;
  const r = gas.call({ action: 'subChange', token, op: 'resume' });
  assert.equal(r.order, null);
  assert.equal(r.sub.nextBox, '2026-11-28');
});

test('changing plan swaps an unpaid box for one at the new plan', () => {
  const { gas } = ready();
  gas.call(join());
  const token = tokenFrom(gas.mail.find((m) => m.to === 'jane@example.com'));
  const r = gas.call({ action: 'subChange', token, op: 'plan', qty: 25 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.sub.qty, 25);
  assert.deepEqual(r.sub.flavours, { orange: 13, cranberry: 12 });
  assert.equal(r.order.qty, 25);
  assert.equal(r.order.total, 500);
  assert.deepEqual(orders(gas).map((o) => o.Status), ['Cancelled', 'Awaiting payment']);
  assert.match(orders(gas)[1].Notes, /box 1/);
  assert.equal(subs(gas)[0].Boxes, 1);
  assert.equal(subs(gas)[0]['Next box'], '2026-11-28', 'the monthly date stays');
  assert.equal(gas.call({ action: 'subChange', token, op: 'plan', qty: 30 }).ok, false);
});

test('a race next month: the box email suggests the next plan up, once, and never upgrades by itself', () => {
  const { gas } = ready();
  gas.call(join({ raceDate: '2026-12-13' }));
  gas.mail.length = 0;
  gas.clock.now += 31 * DAY; // 28 Nov box, race on 13 Dec
  gas.run('sendSubscriptionBoxes()');
  const mail = gas.mail.find((m) => m.to === 'jane@example.com');
  assert.match(mail.body, /Race month!/);
  assert.match(mail.body, /Supa 25/);
  assert.match(mail.body, /#manage=[0-9a-f]{64}&plan=25/);
  assert.equal(subs(gas)[0].Gels, 15, 'still 15 until they tap');
  assert.equal(subs(gas)[0]['Upgrade asked'], '2026-12-13');

  // A race more than a month away is not mentioned.
  const { gas: g2 } = ready();
  g2.call(join({ raceDate: '2027-03-01' }));
  g2.mail.length = 0;
  g2.clock.now += 31 * DAY;
  g2.run('sendSubscriptionBoxes()');
  assert.doesNotMatch(g2.mail.find((m) => m.to === 'jane@example.com').body, /Race month/);
});

test('race dates are checked', () => {
  const { gas } = ready();
  assert.equal(gas.call(join({ raceDate: '2026-02-30' })).ok, false);
  assert.equal(gas.call(join({ raceDate: '2020-01-01' })).ok, false);
  gas.call(join());
  const token = tokenFrom(gas.mail.find((m) => m.to === 'jane@example.com'));
  assert.equal(gas.call({ action: 'subChange', token, op: 'race', raceDate: '2027-02-14' }).sub.raceLabel, 'Sun 14 Feb 2027');
});

test('cancelling stops the boxes; a wrong link finds nothing', () => {
  const { gas } = ready();
  gas.call(join());
  const token = tokenFrom(gas.mail.find((m) => m.to === 'jane@example.com'));
  const v = gas.call({ action: 'subView', token });
  assert.equal(v.sub.box.unpaid, true);
  assert.equal(v.sub.token, undefined, 'the token is never sent back');
  assert.equal(gas.call({ action: 'subChange', token, op: 'cancel' }).sub.status, 'Cancelled');
  gas.clock.now += 40 * DAY;
  assert.equal(gas.run('sendSubscriptionBoxes()').sent, 0);
  assert.equal(gas.call({ action: 'subChange', token, op: 'pause', months: 1 }).ok, false);
  assert.equal(gas.call({ action: 'subView', token: 'a'.repeat(64) }).error, 'not_found');
  assert.equal(gas.call({ action: 'subView', token: 'nope' }).error, 'not_found');
});

test('Greg lists subscriptions and can pause, resume or cancel them', () => {
  const { gas, key } = ready();
  gas.call(join());
  gas.call(join({ email: 'sam@example.com', name: 'Sam', plan: 40, flavours: { orange: 0, cranberry: 40 }, expectedTotal: 760 }));
  assert.equal(gas.call({ action: 'subs' }).error, 'unauthorized');
  const list = gas.call({ action: 'subs', key });
  assert.equal(list.ok, true);
  assert.equal(list.subs.length, 2);
  assert.equal(list.subs[0].name, 'Sam', 'newest first');
  assert.equal(list.subs[0].flavours, '40 Cranberry');
  assert.equal(list.gelsPerMonth, 55);
  assert.equal(list.monthly, 15 * 21 + 40 * 19);
  assert.equal(list.subs[0].token, undefined);
  const p = gas.call({ action: 'subAdmin', key, id: 'SUB-0002', op: 'pause', months: 2 });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal(p.subs[0].status, 'Paused');
  assert.equal(gas.call({ action: 'subAdmin', key, id: 'SUB-0002', op: 'plan', qty: 10 }).ok, false, 'plans are the customer\'s to change');
});

test('plain orders are not changed: still the usual price and limits', () => {
  const { gas } = ready();
  const r = gas.call({ action: 'order', name: 'Ann', email: 'ann@example.com', collect: true, collectAt: '', qty: 5, requestId: rid() });
  assert.equal(r.ok, false, 'an order from the order page still needs a collection time');
});
