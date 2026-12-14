'use strict';
// Runs both pages in a real browser (Chromium) against the fake order service.
// Run with: npm test   (the browser tests need the playwright package and its Chromium; see README)
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startDevServer } = require('./dev-server');

let browser;
test.before(async () => { browser = await chromium.launch(); });
test.after(async () => { if (browser) await browser.close(); });

// A fresh fake service, browser context and page for one test. Everything is closed afterwards.
async function open(t, opts) {
  opts = opts || {};
  const dev = await startDevServer({ mode: opts.mode || 'seeded', latency: opts.latency || 0, fee: opts.fee, quote: opts.quote, collections: opts.collections, cardPay: opts.cardPay, courier: opts.courier, pudo: opts.pudo, lockerFees: opts.lockerFees, freeFrom: opts.freeFrom });
  const ctx = await browser.newContext({
    viewport: { width: opts.width || 390, height: opts.height || 844 },
    deviceScaleFactor: 1,
    isMobile: opts.mobile !== false,
    hasTouch: opts.mobile !== false,
    colorScheme: opts.scheme || 'light',
    permissions: ['clipboard-read', 'clipboard-write']
  });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: dev.siteUrl }).catch(() => {});
  if (opts.init) await ctx.addInitScript(opts.init);
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  t.after(async () => {
    await ctx.close();
    await dev.close();
  });
  return { dev, ctx, page, errors };
}

const kioskUrl = (dev) => dev.siteUrl + '/';

async function openKiosk(t, opts) {
  const env = await open(t, opts);
  await env.page.goto(kioskUrl(env.dev));
  return env;
}

async function openAdmin(t, opts) {
  const env = await open(t, opts);
  await env.page.goto(env.dev.adminUrl());
  await env.page.waitForSelector('.tabs');
  return env;
}

// A collection time: the first free day and the given (or first) time on it.
async function pickTime(page, time) {
  const day = await page.locator('#collect-day option').nth(1).getAttribute('value');
  await page.selectOption('#collect-day', day);
  if (time) await page.selectOption('#collect-hour', time);
  else await page.selectOption('#collect-hour', { index: 1 });
  return day + ' ' + await page.inputValue('#collect-hour');
}

// Sets how many of each flavour, on the order page (prefix 'qty') or Greg's DM form ('n-qty').
async function setFlavours(page, counts, prefix) {
  for (const key of ['orange', 'cranberry']) {
    const box = page.locator('#' + (prefix || 'qty') + '-' + key);
    await box.fill(String(counts[key] || 0));
    await box.blur();
  }
}

async function flavourTotal(page, prefix) {
  let n = 0;
  for (const key of ['orange', 'cranberry']) n += Number(await page.inputValue('#' + (prefix || 'qty') + '-' + key));
  return n;
}

// The order page is two pages: the bag (choose the gels, then Checkout) and checkout/, where the
// customer goes through Delivery, Your details and Payment, each with Continue.
const onCheckout = (page) => /\/checkout\//.test(page.url());

// The gels for this order, on the bag page. Without counts: whatever is chosen, or the fewest allowed.
async function setBag(page, counts) {
  if (counts) await setFlavours(page, counts);
  else if (await flavourTotal(page) === 0) await setFlavours(page, { orange: 1 });
  // Below the minimum: one more Orange at a time until Checkout opens.
  for (let i = 0; i < 80 && await page.locator('#to-checkout').isDisabled(); i++) {
    await page.click('[aria-label="One more Orange"]');
  }
}

// From the bag to the checkout page.
async function toCheckout(page, counts) {
  await page.waitForSelector('#order-form:not([hidden])');
  if (onCheckout(page)) return;
  await setBag(page, counts);
  await page.click('#to-checkout');
  await page.waitForURL(/\/checkout\//);
  await page.waitForSelector('#checkout-step:not([hidden])');
}

// Back from checkout to the bag (Edit), to change the gels.
async function editBag(page) {
  if (!(await page.locator('#bag-edit').isVisible())) await page.click('#bag-toggle');
  await page.click('#bag-edit');
  await page.waitForURL((u) => !/\/checkout\//.test(String(u)));
  await page.waitForSelector('#bag-step:not([hidden])');
}

// Changes the gels from checkout: back to the bag, set them, and checkout again with `what` chosen.
async function rebag(page, counts, what) {
  await editBag(page);
  await setFlavours(page, counts);
  await toCheckout(page);
  if (what) await choose(page, what);
}

// Checkout opens on Delivery: Collect, their door or a Pudo locker. Tapping one shows what it needs.
async function choose(page, what) {
  await toCheckout(page);
  if (await page.locator('#step-delivery').getAttribute('data-state') !== 'open') await page.click('#step-delivery-change');
  if (await page.locator('#choose').isVisible()) await page.click(what === 'collect' ? '#choose-collect' : what === 'locker' ? '#choose-locker' : '#choose-deliver');
  await page.waitForSelector('#order-rest:not([hidden])');
}

// A field in a part not reached yet is locked (inert), as for a customer. Tests fill it ahead.
async function setField(page, id, value) {
  await page.evaluate(([id, value]) => {
    const box = document.getElementById(id);
    box.value = value;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    box.dispatchEvent(new Event('change', { bubbles: true }));
  }, [id, value]);
}

// Continue through the parts, then Pay (or Place order). Stops at the first part that says what is
// missing: the message is in that part (see formError).
async function submitKiosk(page, opts) {
  for (const k of ['delivery', 'details']) {
    const part = page.locator('#step-' + k);
    if (await part.getAttribute('data-state') !== 'open') continue;
    await page.click('#step-' + k + '-next');
    await page.waitForFunction((id) => {
      const box = document.getElementById('step-' + id);
      const err = document.getElementById('step-' + id + '-error');
      return box.dataset.state !== 'open' || (err && !err.hidden);
    }, k, { timeout: 30000 });
    if (await part.getAttribute('data-state') === 'open') return;
  }
  if (opts && opts.pay === false) return;
  if (await page.locator('#step-pay').getAttribute('data-state') === 'open') await page.click('#submit');
}

// Finishes Delivery so Your details (name, email, phone, notes, discount code) can be filled in.
async function toDetails(page) {
  if (await page.locator('#step-delivery').getAttribute('data-state') === 'open') {
    await page.click('#step-delivery-next');
    await page.waitForSelector('#step-details[data-state="open"]');
  }
}

// The order summary at checkout: on a phone it is folded into a bar until tapped.
async function showBag(page) {
  if (await page.locator('#bag-toggle').isVisible() && await page.locator('#bag-toggle').getAttribute('aria-expanded') !== 'true') {
    await page.click('#bag-toggle');
  }
}

// The message shown to the customer: in the part that needs attention, or by the Pay button.
const ERROR_BOXES = '#form-error:not([hidden]), #step-delivery-error:not([hidden]), #step-details-error:not([hidden])';
async function waitFormError(page) {
  await page.waitForSelector(ERROR_BOXES);
}
async function formError(page) {
  return page.locator(ERROR_BOXES).first().innerText();
}

async function fillKiosk(page, over) {
  const d = Object.assign({
    name: 'Jane Doe', email: 'jane@example.com', contact: '082 123 4567', address: '12 Beach Rd, Sea Point', notes: '', more: 0
  }, over);
  // The gels: on the bag page, before checkout. A change at checkout goes back to the bag (Edit).
  const counts = d.flavours || (d.more ? { orange: 1 + d.more } : null);
  if (onCheckout(page) && counts) await editBag(page);
  await toCheckout(page, counts);
  await choose(page, d.collect ? 'collect' : d.locker ? 'locker' : 'deliver');
  if (d.collect) await pickTime(page, d.time);
  // With door prices from The Courier Guy, the door address is in parts (see fillDoor).
  if (!d.collect && await page.locator('#address').isVisible()) await page.fill('#address', d.address);
  await setField(page, 'name', d.name);
  await setField(page, 'email', d.email);
  await setField(page, 'contact', d.contact);
  await setField(page, 'notes', d.notes);
}

// The trial page's checkout, one part at a time: delivery (to the door), Continue, details, Continue.
async function trialCheckout(page) {
  await choose(page, 'deliver');
  if (await page.locator('#address').isVisible()) await page.fill('#address', '12 Beach Rd, Sea Point');
  await page.click('#step-delivery-next');
  await page.waitForSelector('#step-details[data-state="open"]');
  await page.fill('#name', 'Jane Doe');
  await page.fill('#email', 'jane@example.com');
  await page.fill('#contact', '082 123 4567');
  await page.click('#step-details-next');
  await page.waitForSelector('#step-pay[data-state="open"]');
}

const orderRows = (dev) => dev.gas.rows('Orders');
const text = (page, selector) => page.locator(selector).innerText();
const card = (page, invoice) => page.locator('article.order[aria-label="Order ' + invoice + '"]');

function noErrors(errors) {
  assert.deepEqual(errors, [], 'the page logged errors');
}

// ---------------------------------------------------------------------------
// Customer page
// ---------------------------------------------------------------------------

test('order page: shows the shop, the price and a total that follows the quantity', async (t) => {
  const { page, errors } = await openKiosk(t, { mode: 'ready' });
  await page.waitForSelector('#order-form:not([hidden])');
  assert.equal(await page.textContent('#brand'), 'Supa Juice');
  assert.equal(await text(page, '#lede'), 'Collect in Sea Point, or we send them to you.\nPay by bank transfer.');
  assert.doesNotMatch(await page.locator('#order-form').innerText(), /Cape Town/, 'no delivery area is shown to customers');
  assert.match(await text(page, '.flavours-item'), /Running gel sachet, R40 each/);
  // Nothing is chosen until the customer picks flavours, and Checkout waits for them.
  assert.equal(await page.inputValue('#qty-orange'), '0');
  assert.equal(await page.inputValue('#qty-cranberry'), '0');
  assert.equal(await text(page, '#bag-total'), 'Your bag is empty');
  assert.equal(await text(page, '#to-checkout'), 'Choose your gels');
  assert.equal(await page.locator('#to-checkout').isDisabled(), true);
  await page.click('[aria-label="One more Orange"]');
  assert.equal(await text(page, '#bag-total'), '1 gel · R40');
  assert.equal(await text(page, '#to-checkout'), 'Checkout');
  await page.click('[aria-label="One more Orange"]');
  await page.click('[aria-label="One more Cranberry"]');
  assert.equal(await page.inputValue('#qty-orange'), '2');
  assert.equal(await page.inputValue('#qty-cranberry'), '1');
  assert.equal(await text(page, '#qty-count'), '3 gels: 2 Orange, 1 Cranberry.');
  assert.equal(await text(page, '#bag-total'), '3 gels · R120');

  // Checkout: the bag, then delivery adds its fee.
  await toCheckout(page);
  await choose(page, 'deliver');
  assert.equal(await text(page, '#submit'), 'Place order for R150');
  await showBag(page);
  assert.match(await text(page, '#bag-lines'), /2 × Orange\s+R80\s+1 × Cranberry\s+R40/);
  assert.match(await text(page, '#summary'), /Delivery\s+R30/);
  assert.match(await text(page, '#summary'), /Total\s+R150/);
  noErrors(errors);
});

test('order page: the flavours are saved on the order and in the invoice', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready' });
  await fillKiosk(page, { flavours: { orange: 1, cranberry: 3 } });
  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');
  const row = orderRows(dev)[0];
  assert.equal(row.Qty, 4);
  assert.equal(row.Orange, 1);
  assert.equal(row.Cranberry, 3);
  assert.equal(row.Notes, '', 'the flavours are not put in the notes');
  assert.match(dev.gas.mail.find((m) => m.to === 'jane@example.com').body, /Flavours: 1 Orange, 3 Cranberry/);
  noErrors(errors);
});

test('order page: with a minimum order, the flavours must add up to at least the minimum', async (t) => {
  const { dev, page, errors } = await open(t, { mode: 'ready' });
  dev.gas.call({ action: 'saveSettings', key: dev.key, values: { min_quantity: '3' } });
  await page.goto(kioskUrl(dev));
  await page.waitForSelector('#order-form:not([hidden])');
  assert.match(await text(page, '.flavours-item'), /Running gel sachet, R40 each\. Minimum order 3\./);
  assert.equal(await text(page, '#to-checkout'), 'Choose your gels');
  await page.click('[aria-label="One more Orange"]');
  await page.click('[aria-label="One more Cranberry"]');
  assert.match(await text(page, '#qty-count'), /2 chosen\. Choose 1 more/);

  // Too few: Checkout waits, and says how many more.
  assert.equal(await text(page, '#to-checkout'), 'Add 1 more (at least 3)');
  assert.equal(await page.locator('#to-checkout').isDisabled(), true);
  assert.equal(orderRows(dev).length, 0);

  await page.click('[aria-label="One more Cranberry"]');
  assert.equal(await text(page, '#to-checkout'), 'Checkout');
  await fillKiosk(page);
  assert.equal(await text(page, '#submit'), 'Place order for R150');
  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(orderRows(dev)[0].Qty, 3);
  assert.equal(orderRows(dev)[0].Cranberry, 2);

  // Another order starts on the bag with nothing chosen again.
  await page.click('#new-order');
  await page.waitForSelector('#bag-step:not([hidden])');
  assert.equal(await page.inputValue('#qty-orange'), '0');
  assert.equal(await page.inputValue('#qty-cranberry'), '0');
  noErrors(errors);
});

test('order page: the customer first picks Collect, their door or a Pudo locker, and only then sees the form', async (t) => {
  const { page, errors } = await openKiosk(t, { mode: 'ready' });
  await toCheckout(page);
  assert.equal(await text(page, '#choose-collect'), 'Free collection\nFrom Sea Point');
  assert.equal(await text(page, '#choose-deliver'), 'To your door\nR30');
  assert.equal(await text(page, '#choose-locker'), 'To a Pudo locker\nR30', 'locker offered before Pudo prices are set');
  for (const id of ['#order-rest', '#chosen', '#address-field']) {
    assert.equal(await page.locator(id).isVisible(), false, id + ' waits for the choice');
  }
  // Details and payment are locked until delivery is done.
  assert.equal(await page.locator('#step-details').getAttribute('data-state'), 'locked');
  assert.equal(await page.locator('#step-pay').getAttribute('data-state'), 'locked');

  await page.click('#choose-deliver');
  assert.equal(await page.locator('#choose').isHidden(), true);
  assert.equal(await text(page, '#chosen-text'), 'Deliver to your door');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'chosen-text', 'focus moves to the choice');
  assert.equal(await page.locator('#address-field').isVisible(), true);
  assert.equal(await page.locator('#collect-time').isHidden(), true);
  await setField(page, 'name', 'Typed Before');

  // Change brings the buttons back, and what was typed stays.
  await page.click('#choose-change');
  assert.equal(await page.locator('#choose').isVisible(), true);
  assert.equal(await page.locator('#order-rest').isHidden(), true);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'choose-deliver');
  await page.click('#choose-collect');
  assert.equal(await text(page, '#chosen-text'), 'Collect from Sea Point');
  assert.equal(await page.inputValue('#name'), 'Typed Before');
  assert.equal(await page.locator('#address-field').isHidden(), true, 'no address needed');
  assert.equal(await page.locator('#collect-time').isVisible(), true);

  // The locker asks for the customer's address too, at the normal delivery fee. Greg picks the nearest locker.
  await page.click('#choose-change');
  await page.click('#choose-locker');
  assert.equal(await text(page, '#chosen-text'), 'Send to a Pudo locker');
  assert.equal(await page.locator('#address-field').isVisible(), true);
  assert.equal(await text(page, '#address-label'), 'Your address');
  assert.match(await text(page, '#locker-hint'), /Pudo locker nearest to you/);
  await showBag(page);
  assert.match(await text(page, '#summary'), /Delivery to a Pudo locker\s+R30/);
  noErrors(errors);
});

test('order page: a customer can collect at a time they pick, and the delivery fee comes off', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready' });
  await toCheckout(page, { orange: 2 });
  await choose(page, 'collect');
  await showBag(page);
  assert.match(await text(page, '#summary'), /Collection\s+Free/);
  assert.equal(await text(page, '#submit'), 'Place order for R80');

  // Days come from Greg's settings, from tomorrow. Times appear once a day is picked.
  assert.equal(await page.locator('#collect-hour').isDisabled(), true);
  const days = await page.locator('#collect-day option').allInnerTexts();
  assert.deepEqual(days.slice(0, 3), ['Choose a day', 'Thu 29 Oct', 'Fri 30 Oct']);
  assert.ok(!days.some((d) => d.startsWith('Sun')), 'no Sundays by default');
  await page.selectOption('#collect-day', '2026-10-29');
  assert.deepEqual(await page.locator('#collect-hour option').allInnerTexts(), ['Choose a time', '17:00', '17:30', '18:00', '18:30']);
  await page.selectOption('#collect-hour', '17:30');

  await setField(page, 'name', 'Sam Collect');
  await setField(page, 'email', 'sam@example.com');
  await setField(page, 'contact', '072 555 0101');
  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');
  assert.match(await text(page, '#done-sub'), /Pay R80 by bank transfer/);
  assert.equal(await text(page, '#done-collect'), 'Collect on Thu 29 Oct, 17:30 from Sea Point. The address is in your email, and a calendar invite follows once your payment is confirmed.');

  const row = orderRows(dev)[0];
  assert.equal(row.Collect, 'yes');
  assert.equal(row['Collect at'], '2026-10-29 17:30');
  assert.equal(row['Delivery fee'], 0);
  assert.equal(row.Total, 80);
  assert.equal(row.Address, '');

  await page.click('#copy-invoice');
  const invoice = await clipboard(page);
  assert.match(invoice, /Collection: free\nTotal due: R80\n\nCollecting: Thu 29 Oct, 17:30, Sea Point/);

  // The next order starts on the bag, the choice comes again at checkout, and the booked time is gone.
  await page.click('#new-order');
  await page.waitForSelector('#bag-step:not([hidden])');
  await toCheckout(page, { orange: 1 });
  assert.equal(await page.locator('#choose').isVisible(), true);
  await page.click('#choose-collect');
  await page.selectOption('#collect-day', '2026-10-29');
  await page.waitForFunction(() => !Array.from(document.querySelectorAll('#collect-hour option')).some((o) => o.value === '17:30'));
  await page.click('#choose-change');
  await page.click('#choose-deliver');
  assert.equal(await page.locator('#address-field').isHidden(), false);
  assert.equal(await text(page, '#submit'), 'Place order for R70');
  noErrors(errors);
});

test('order page: a collection needs a day and a time before anything is sent', async (t) => {
  const { dev, page } = await openKiosk(t, { mode: 'ready' });
  await toCheckout(page, { orange: 1 });
  await choose(page, 'collect');
  await setField(page, 'name', 'Sam');
  await setField(page, 'email', 'sam@example.com');
  const before = dev.calls.length;
  await submitKiosk(page);
  assert.equal(await formError(page), 'Pick a day to collect.');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'collect-day');
  await page.selectOption('#collect-day', { index: 1 });
  await submitKiosk(page);
  assert.equal(await formError(page), 'Pick a time to collect.');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'collect-hour');
  assert.equal(dev.calls.length, before, 'nothing was sent');
});

test('order page: a time someone else just booked is refused, and the fresh times are shown', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready' });
  await fillKiosk(page, { collect: true, time: '17:00' });
  // Someone books the same time first.
  dev.gas.call({
    action: 'order', name: 'Quick', email: 'q@example.com', qty: 1, collect: true, address: '', notes: '', website: '',
    collectAt: '2026-10-29 17:00', requestId: 'quick_000001', expectedTotal: 40
  });
  await submitKiosk(page);
  await waitFormError(page);
  assert.match(await formError(page), /just been taken/);
  assert.equal(await page.inputValue('#collect-day'), '2026-10-29', 'the day stays picked');
  assert.equal(await page.inputValue('#collect-hour'), '');
  assert.ok(!(await page.locator('#collect-hour option').allInnerTexts()).includes('17:00'));
  await page.selectOption('#collect-hour', '17:30');
  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(orderRows(dev)[1]['Collect at'], '2026-10-29 17:30');
  noErrors(errors);
});

test('order page: with every time booked, the customer is told to choose delivery or DM', async (t) => {
  const { dev, page } = await open(t, { mode: 'ready' });
  dev.gas.call({ action: 'saveSettings', key: dev.key, values: { collection_dates: '2026-10-29', collection_hours: '17:00-17:30' } });
  dev.gas.call({
    action: 'order', name: 'Quick', email: 'q@example.com', qty: 1, collect: true, address: '', notes: '', website: '',
    collectAt: '2026-10-29 17:00', requestId: 'quick_000001', expectedTotal: 40
  });
  await page.goto(kioskUrl(dev));
  await toCheckout(page, { orange: 1 });
  await choose(page, 'collect');
  assert.match(await text(page, '#collect-hint'), /No collection times are free in the next 30 days\. Choose delivery, or send us a DM\./);
  assert.equal(await page.locator('#collect-day').isDisabled(), true);
  await setField(page, 'name', 'Sam');
  await setField(page, 'email', 'sam@example.com');
  await submitKiosk(page);
  assert.match(await formError(page), /No collection times are free right now/);
});

test('order page: with fees confirmed per order, a delivery is sent as a request with nothing to pay yet', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready', quote: true });
  await toCheckout(page, { orange: 1 });
  // A starting price says, on its own line, that the final price follows.
  assert.equal(await text(page, '#choose-deliver-sub'), "From R30*\n*Location dependent");
  assert.equal(await text(page, '#choose-locker-sub'), "From R30*\n*Location dependent");
  assert.equal(await text(page, '#choose-deliver-title'), 'To your door');
  assert.equal(await text(page, '#choose-locker .choose-title'), 'To a Pudo locker');
  await choose(page, 'deliver');
  await showBag(page);
  assert.match(await text(page, '#summary'), /Delivery\s+From R30\* \*Location dependent/);
  assert.match(await text(page, '#summary'), /Total before delivery\s+R40/);
  assert.equal(await text(page, '#submit'), 'Send order for R40 + delivery');
  assert.match(await text(page, '#next-note'), /There is nothing to pay yet/);

  await fillKiosk(page, { more: 2 });
  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(await text(page, '#done-title'), 'Order request sent');
  assert.match(await text(page, '#done-sub'), /email your invoice to jane@example\.com with the bank details\. There is nothing to pay yet\./);
  assert.equal(await text(page, '#bib .bib-number'), 'SJ-0001');
  assert.equal(await text(page, '#bib .bib-caption'), 'Your order number');
  assert.equal(await page.locator('#pay-section').isHidden(), true, 'no bank details');
  assert.equal(await page.locator('#copy-invoice').isHidden(), true);
  assert.ok(!(await page.content()).includes('0012345678'));

  const row = orderRows(dev)[0];
  assert.deepEqual([row.Status, row.Total, row['Delivery fee']], ['New request', 120, '']);
  assert.equal(dev.gas.mail.length, 1, 'only Greg is emailed');

  // After a reload it still reads as a request.
  await page.reload();
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(await text(page, '#done-title'), 'Your last request');

  // Collection is not a request: it is priced and paid straight away. A new order starts with nothing chosen.
  await page.click('#new-order');
  await page.waitForSelector('#bag-step:not([hidden])');
  assert.equal(await text(page, '#bag-total'), 'Your bag is empty');
  await toCheckout(page, { orange: 1 });
  await choose(page, 'collect');
  assert.equal(await text(page, '#submit'), 'Place order for R40', 'with no fee');
  noErrors(errors);
});

test('order page: Pudo locker prices are fixed and charged straight away; over 40 is a request', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready', quote: true, lockerFees: '15 90, 40 120' });
  await toCheckout(page, { orange: 15 });
  assert.equal(await text(page, '#choose-locker-sub'), 'From R90', 'no location note on the locker');
  assert.equal(await text(page, '#choose-deliver-sub'), "From R30*\n*Location dependent", 'the door is unchanged');
  await choose(page, 'locker');
  await showBag(page);
  assert.match(await text(page, '#summary'), /Delivery to a Pudo locker\s+R90/);
  assert.equal(await text(page, '#submit'), 'Place order for R690');
  await rebag(page, { orange: 16 }, 'locker');
  await showBag(page);
  assert.match(await text(page, '#summary'), /Delivery to a Pudo locker\s+R120/);
  assert.equal(await text(page, '#submit'), 'Place order for R760');
  await rebag(page, { orange: 41 }, 'locker');
  await showBag(page);
  assert.match(await text(page, '#summary'), /We send you the price \(over 40\)/);
  assert.equal(await text(page, '#submit'), 'Send order for R1640 + delivery');
  await rebag(page, { orange: 20 }, 'locker');

  await page.fill('#address', '12 Main Rd, Sea Point');
  await setField(page, 'name', 'Jane Doe');
  await setField(page, 'email', 'jane@example.com');
  await setField(page, 'contact', '082 123 4567');
  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(await page.locator('#pay-section').isHidden(), false, 'bank details shown straight away');
  const row = orderRows(dev)[0];
  assert.deepEqual([row.Status, row['Delivery fee'], row.Total, row.Qty], ['Awaiting payment', 120, 920, 20]);
  noErrors(errors);
});

test('order page: free delivery is shown as Free', async (t) => {
  const { page } = await openKiosk(t, { mode: 'ready', fee: 0 });
  await toCheckout(page, { orange: 1 });
  assert.equal(await text(page, '#choose-deliver-sub'), 'Free');
  await choose(page, 'deliver');
  await showBag(page);
  assert.match(await text(page, '#summary'), /Delivery\s+Free/);
  assert.equal(await text(page, '#submit'), 'Place order for R40');
});

test('order page: placing an order shows the invoice number and bank details, and saves the order', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready' });
  await fillKiosk(page, { more: 2, notes: 'Ring twice' });
  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');

  assert.equal(await text(page, '#done-title'), 'Order received');
  assert.equal(await text(page, '#bib .bib-number'), 'SJ-0001');
  assert.match(await text(page, '#done-sub'), /Pay R150 by bank transfer and use SJ-0001 as the reference/);
  const pay = await text(page, '#pay');
  for (const bit of ['R150', 'Test Bank', 'G Bolus', '0012345678', '250655', 'Cheque', 'SJ-0001']) {
    assert.ok(pay.includes(bit), 'payment details include ' + bit);
  }
  assert.match(await text(page, '#pay-note'), /We will confirm once your payment reflects/);

  // The form is gone, the order is in the sheet with the server's own numbers.
  assert.equal(await page.locator('#order-form').isHidden(), true);
  const rows = orderRows(dev);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].Invoice, 'SJ-0001');
  assert.equal(rows[0].Source, 'kiosk');
  assert.equal(rows[0].Name, 'Jane Doe');
  assert.equal(rows[0].Qty, 3);
  assert.equal(rows[0].Total, 150);
  assert.equal(rows[0].Status, 'Awaiting payment');
  assert.equal(rows[0].Notes, 'Ring twice');

  assert.equal(rows[0].Email, 'jane@example.com');

  // Greg is emailed, and so is the customer, with the invoice PDF.
  assert.equal(dev.gas.mail.length, 2);
  assert.match(dev.gas.mail[0].subject, /New order SJ-0001: 3 Orange \(R150\)/);
  assert.equal(dev.gas.mail[1].to, 'jane@example.com');
  assert.equal(dev.gas.mail[1].attachments[0].getName(), 'SJ-0001.pdf');
  assert.match(await text(page, '#done-email'), /We have emailed your invoice to jane@example.com/);

  // The page talks to the service the way Apps Script needs: text/plain, so no preflight.
  const posts = dev.calls.filter((c) => c.method === 'POST');
  assert.ok(posts.length >= 2);
  posts.forEach((c) => assert.match(c.contentType, /^text\/plain/));
  noErrors(errors);
});

test('order page: copy buttons put the right text on the clipboard', async (t) => {
  const { page } = await openKiosk(t, { mode: 'ready' });
  await fillKiosk(page, { more: 1 });
  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');

  await page.locator('.pay-row', { hasText: 'Account number' }).getByRole('button', { name: 'Copy' }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '0012345678');
  await page.locator('.pay-row', { hasText: 'Amount' }).getByRole('button', { name: 'Copy' }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '110');
  await page.locator('.pay-row', { hasText: 'Reference' }).getByRole('button', { name: 'Copy' }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'SJ-0001');

  await page.click('#copy-invoice');
  const invoice = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
  assert.match(invoice, /^SUPA JUICE\nInvoice SJ-0001\nDate: 28 Oct 2026\n/);
  assert.match(invoice, /2 x Running gel sachet @ R40 = R80\nFlavours: 2 Orange\nDelivery: R30\nTotal due: R110/);
  assert.match(invoice, /Account number: 0012345678\n/);
  assert.match(invoice, /Reference: SJ-0001\n/);
  assert.equal(await text(page, '#copy-invoice'), 'Copied');
});

test('order page: the confirmation survives a reload, and Place another order starts fresh', async (t) => {
  const { page } = await openKiosk(t, { mode: 'ready' });
  await fillKiosk(page);
  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');

  await page.reload();
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(await text(page, '#done-title'), 'Your last order');
  assert.equal(await text(page, '#bib .bib-number'), 'SJ-0001');

  await page.click('#new-order');
  await page.waitForSelector('#order-form:not([hidden])');
  assert.equal(await page.inputValue('#qty-orange'), '0');
  await page.reload();
  await page.waitForSelector('#order-form:not([hidden])');
});

test('order page: missing details are caught before anything is sent', async (t) => {
  const { dev, page } = await openKiosk(t, { mode: 'ready' });
  // Checkout only opens with gels in the bag.
  await page.waitForSelector('#order-form:not([hidden])');
  assert.equal(await page.locator('#to-checkout').isDisabled(), true);
  await toCheckout(page, { cranberry: 1 });
  await choose(page, 'deliver');
  const before = dev.calls.length;

  // Delivery first: the address.
  await submitKiosk(page);
  assert.match(await formError(page), /delivery address/);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'address');
  assert.equal(await page.locator('#area-ok').count(), 0, 'there is no delivery-area tick box');
  await page.fill('#address', '12 Beach Rd, Sea Point');

  // Then the details, one at a time.
  await submitKiosk(page);
  assert.match(await formError(page), /Enter your name/);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'name');

  await page.fill('#name', 'Jane');
  await submitKiosk(page);
  assert.match(await formError(page), /Enter your email address/);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'email');

  await page.fill('#email', 'jane@example');
  await submitKiosk(page);
  assert.match(await formError(page), /Check your email address/);

  await page.fill('#email', 'jane@example.com');
  await submitKiosk(page);
  assert.match(await formError(page), /Enter your phone number/);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'contact');

  await page.fill('#contact', '@jane.runs');
  await submitKiosk(page);
  assert.match(await formError(page), /Check your phone number/);

  assert.equal(dev.calls.length, before, 'nothing was sent');
  assert.equal(orderRows(dev).length, 0);
});

test('order page: a collection also needs a phone number', async (t) => {
  const { dev, page } = await openKiosk(t, { mode: 'ready' });
  await fillKiosk(page, { collect: true, contact: '' });
  const before = dev.calls.length;
  await submitKiosk(page);
  assert.match(await formError(page), /Enter your phone number/);
  assert.equal(dev.calls.length, before, 'nothing was sent');
});

test('order page: with Pudo on, door and locker fees follow the number of sachets', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready', pudo: true });
  await toCheckout(page, { orange: 1 });
  assert.equal(await page.locator('#choose-locker').isVisible(), true);
  assert.equal(await text(page, '#choose-deliver-sub'), 'From R90');
  assert.equal(await text(page, '#choose-locker-sub'), 'From R55');
  assert.equal(await text(page, '#choose-collect-sub'), 'From Sea Point', 'the box is not mentioned on collection');
  assert.equal(await text(page, '#choose-collect-title'), 'Collect', 'not called free when the box is charged for');

  await page.click('#choose-deliver');
  assert.equal(await text(page, '#chosen-text'), 'Deliver to your door');
  await showBag(page);
  assert.match(await text(page, '#summary'), /Delivery\s+R90/);
  await rebag(page, { orange: 13 }, 'deliver');
  await showBag(page);
  assert.match(await text(page, '#summary'), /Delivery\s+R99/, '13 sachets need the Small box');

  await page.click('#choose-change');
  await page.click('#choose-locker');
  assert.equal(await page.locator('#address-field').isVisible(), true);
  assert.match(await text(page, '#summary'), /Delivery to a Pudo locker\s+R74/);

  await setField(page, 'name', 'Jane Doe');
  await setField(page, 'email', 'jane@example.com');
  await setField(page, 'contact', '082 123 4567');
  await submitKiosk(page);
  assert.match(await formError(page), /Enter your address so we can pick the Pudo locker nearest to you/);
  await page.fill('#address', '12 Main Rd, Sea Point');
  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');
  const row = orderRows(dev)[0];
  assert.equal(row.Address, 'Pudo locker near: 12 Main Rd, Sea Point');
  assert.equal(row['Delivery fee'], 74);
  assert.equal(row.Total, 13 * 40 + 74);
  noErrors(errors);
});

test('order page: with Pudo on, a collection pays for its box', async (t) => {
  const { dev, page } = await openKiosk(t, { mode: 'ready', pudo: true });
  await fillKiosk(page, { collect: true });
  await showBag(page);
  assert.match(await text(page, '#summary'), /Collection\s+R6/);
  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(orderRows(dev)[0]['Delivery fee'], 6);
});

// Paystack's page is stood in for: the test pays the fake transaction, then comes back.
async function fakePaystackPage(page) {
  await page.route('https://checkout.paystack.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<h1>Paystack test page</h1>' }));
}

test('order page: a collection is paid by card, and coming back from Paystack shows it paid', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready', cardPay: true });
  await fakePaystackPage(page);
  await fillKiosk(page, { collect: true });
  await submitKiosk(page, { pay: false });
  // Before paying: the ways to pay, one Pay button. With card payments on: no bank transfer, no instant EFT.
  assert.equal(await page.locator('#pay-with').isVisible(), true);
  assert.equal(await page.locator('#pay-with .paymarks').isVisible(), true, 'the cards and wallets it takes are shown');
  assert.equal(await text(page, '#submit'), 'Pay R40 securely');
  assert.match(await text(page, '#next-note'), /order number comes once the payment goes through/);
  assert.doesNotMatch(await text(page, '#step-pay'), /EFT|bank transfer/i);

  // Pay goes straight to Paystack: no invoice page in between.
  await page.click('#submit');
  await page.waitForURL(/checkout\.paystack\.com/);
  const tx = dev.gas.paystack.last();
  assert.equal(tx.amount, 4000);
  assert.equal(tx.callback_url, dev.siteUrl + '/checkout/', 'Paystack sends them back to checkout');

  dev.gas.paystack.pay(tx.reference);
  await page.goto(dev.siteUrl + '/checkout/?trxref=' + tx.reference + '&reference=' + tx.reference);
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(await text(page, '#done-title'), 'Paid, thank you');
  assert.match(await text(page, '#done-sub'), /We have received your payment of R40\. Your paid invoice is on its way to jane@example\.com/);
  assert.match(await text(page, '#done-collect'), /The address and calendar invite are in your email/);
  assert.equal(await text(page, '#bib .bib-number'), 'SJ-0001', 'the order number shows once paid');
  assert.equal(await page.locator('#pay-section').isHidden(), true);
  assert.equal(await page.locator('#card-section').isHidden(), true);
  assert.equal(new URL(page.url()).search, '', 'the reference is taken off the address');
  assert.equal(orderRows(dev)[0].Status, 'Paid');

  // Reloading later still shows it paid.
  await page.reload();
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(await text(page, '#done-title'), 'Paid, thank you');
  noErrors(errors);
});

test('order page: a Pudo locker order can be paid by card, on the page or from the invoice email link', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready', quote: true, cardPay: true, lockerFees: '15 90, 40 120' });
  await fakePaystackPage(page);
  await fillKiosk(page, { locker: true });
  await submitKiosk(page, { pay: false });
  assert.equal(await text(page, '#submit'), 'Pay R130 securely');
  await page.click('#submit');
  await page.waitForURL(/checkout\.paystack\.com/);
  assert.equal(dev.gas.paystack.last().amount, 13000);

  // The link in the invoice email goes straight to Paystack, and the email leaves the address.
  await page.goto(dev.siteUrl + '/?pay=SJ-0001#jane%40example.com');
  await page.waitForURL(/checkout\.paystack\.com/);
  const tx = dev.gas.paystack.last();
  assert.equal(tx.amount, 13000);
  assert.equal(tx.metadata.invoice, 'SJ-0001');

  // The wrong email does not open a payment.
  await page.goto(dev.siteUrl + '/?pay=SJ-0001#someone%40else.com');
  await page.waitForSelector('#view-closed:not([hidden])');
  assert.match(await text(page, '#closed-text'), /could not find that order/);
  assert.equal(new URL(page.url()).hash, '', 'the email is taken off the address');
  noErrors(errors);
});

test('order page: a card payment that did not go through can be tried again', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready', cardPay: true });
  await fakePaystackPage(page);
  await fillKiosk(page, { collect: true });
  await submitKiosk(page);
  await page.waitForURL(/checkout\.paystack\.com/);
  const tx = dev.gas.paystack.last();
  // Back from Paystack without paying: no order number, only what is owed and Pay again.
  await page.goto(dev.siteUrl + '/checkout/?reference=' + tx.reference);
  await page.waitForSelector('#card-error:not([hidden])');
  assert.equal(await text(page, '#done-title'), 'Payment not completed');
  assert.match(await text(page, '#done-sub'), /Nothing was charged\. Pay R40 below/);
  assert.match(await text(page, '#card-error'), /did not go through, so nothing was charged/);
  assert.equal(await page.locator('#bib').isVisible(), false, 'no order number until it is paid');
  assert.equal(await page.locator('#pay-card').isEnabled(), true);
  assert.equal(await page.locator('#pay-section').isVisible(), false, 'still no bank transfer: they try the card again');
  assert.equal(orderRows(dev)[0].Status, 'Awaiting payment');

  // Paying again works.
  await page.click('#pay-card');
  await page.waitForURL(/checkout\.paystack\.com/);
  const again = dev.gas.paystack.last();
  dev.gas.paystack.pay(again.reference);
  await page.goto(dev.siteUrl + '/checkout/?reference=' + again.reference);
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(await text(page, '#done-title'), 'Paid, thank you');
  noErrors(errors);
});

test('order page: card payment is offered for door delivery too, and only once it is switched on', async (t) => {
  const { page } = await openKiosk(t, { mode: 'ready', cardPay: true });
  await fakePaystackPage(page);
  await fillKiosk(page, {});
  await submitKiosk(page, { pay: false });
  assert.equal(await page.locator('#pay-with').isVisible(), true, 'the ways to pay show before ordering');
  assert.equal(await text(page, '#submit'), 'Pay R70 securely', 'a door delivery can be paid by card');
  await page.click('#submit');
  await page.waitForURL(/checkout\.paystack\.com/);

  const off = await openKiosk(t, { mode: 'ready' });
  await fillKiosk(off.page, { collect: true });
  await submitKiosk(off.page);
  await off.page.waitForSelector('#view-done:not([hidden])');
  assert.equal(await off.page.locator('#card-section').isHidden(), true, 'no Paystack key, no card button');
  assert.equal(await text(off.page, '#pay-title'), 'Pay by bank transfer');
  assert.equal(await off.page.locator('#pay').isVisible(), true, 'the bank details are open');
});

test('order page: a double tap places one order', async (t) => {
  const { dev, page } = await openKiosk(t, { mode: 'ready', latency: 400 });
  await fillKiosk(page);
  await submitKiosk(page, { pay: false });
  await page.dblclick('#submit');
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(orderRows(dev).length, 1);
});

test('order page: a dropped connection after the order was saved does not create a second order', async (t) => {
  const { dev, page } = await openKiosk(t, { mode: 'ready' });
  await fillKiosk(page, { more: 1 });

  // The first attempt reaches the service and is saved, but the reply never arrives.
  let dropped = false;
  await page.route('**/exec', async (route) => {
    if (!dropped && route.request().method() === 'POST' && route.request().postData().includes('"action":"order"')) {
      dropped = true;
      await route.fetch();
      await route.abort('failed');
      return;
    }
    await route.continue();
  });

  await submitKiosk(page);
  await waitFormError(page);
  assert.match(await formError(page), /Could not reach the order service/);
  assert.match(await formError(page), /Your details are still here/);
  assert.equal(await page.inputValue('#name'), 'Jane Doe');
  assert.equal(orderRows(dev).length, 1, 'the first attempt was saved');

  // Trying again sends the same request id, so the service hands back that order.
  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(await text(page, '#bib .bib-number'), 'SJ-0001');
  assert.equal(orderRows(dev).length, 1, 'still one order');
});

test('shop page: reviews show one at a time, with previous and next', async (t) => {
  const { dev, page, errors } = await open(t, { mode: 'ready' });
  const feed = (reviews) => page.route('**/macros/s/**action=reviews', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, reviews }) }));
  await feed([
    { stars: 5, text: 'Best gels I have had.', flavour: 'Orange', used: 'Road running' },
    { stars: 4, text: 'Easy on the stomach.', flavour: 'Cranberry', used: 'Trail running' },
    { stars: 5, text: 'No more sticky fingers.', flavour: '', used: '' }
  ]);
  await page.goto(dev.siteUrl + '/');
  await page.waitForSelector('#reviews:not([hidden])');
  const shown = () => page.locator('#revs-list .rev:not(.is-off) .rev-text').allTextContents();
  // Each review once, one at a time.
  assert.equal(await page.locator('#revs-list .rev').count(), 3);
  assert.deepEqual(await shown(), ['“Best gels I have had.”']);
  assert.equal(await text(page, '#revs-count'), '1 of 3');
  await page.click('#revs-next');
  assert.deepEqual(await shown(), ['“Easy on the stomach.”']);
  assert.equal(await text(page, '#revs-count'), '2 of 3');
  await page.click('#revs-prev');
  await page.click('#revs-prev'); // from the first, back to the last
  assert.deepEqual(await shown(), ['“No more sticky fingers.”']);
  await page.keyboard.press('ArrowRight'); // the arrow keys work while a button has focus
  assert.equal(await text(page, '#revs-count'), '1 of 3');
  // No scrolling strip: the section is no wider than the screen.
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  assert.deepEqual(errors, []);

  // One review: no buttons, no count.
  await page.unrouteAll();
  await feed([{ stars: 5, text: 'Only one.', flavour: 'Orange', used: '' }]);
  await page.reload();
  await page.waitForSelector('#reviews:not([hidden])');
  assert.deepEqual(await shown(), ['“Only one.”']);
  assert.equal(await page.isHidden('#revs-prev'), true);
  assert.equal(await page.isHidden('#revs-next'), true);
  assert.equal(await page.isHidden('#revs-count'), true);

  // None approved: the section stays hidden.
  await page.unrouteAll();
  await feed([]);
  await page.reload();
  await page.waitForSelector('#order-form:not([hidden])');
  assert.equal(await page.isHidden('#reviews'), true);
});

test('trial page: links to the reviews site, in the header (also on a phone) and the footer', async (t) => {
  const { dev, page } = await open(t, { mode: 'ready' });
  await page.goto(dev.siteUrl + '/orderstrialpage/');
  await page.waitForSelector('#order-form:not([hidden])');
  assert.equal(await page.isVisible('.bar-link--reviews'), true);
  assert.equal(await page.isVisible('.bar-link[href="#how"]'), false, 'How to use makes room on a phone');
  assert.equal(await page.locator('.bar-link--reviews').getAttribute('href'), 'https://supajuice.co.za/feedback/');
  assert.deepEqual(await page.locator('.foot-feedback a').evaluateAll((as) => as.map((a) => a.getAttribute('href'))),
    ['https://supajuice.co.za/feedback/', 'https://supajuice.co.za/feedback/#suggest']);
});

test('trial page: a demo copy of the order page that orders, sends and saves nothing', async (t) => {
  const { dev, page, errors } = await open(t, { mode: 'ready', cardPay: true });
  await page.goto(dev.siteUrl + '/orderstrialpage/');
  assert.equal(await page.title(), 'Supa Juice (trial)');
  assert.equal(await page.locator('meta[name="robots"]').getAttribute('content'), 'noindex, nofollow');
  assert.equal(await text(page, '.demo-tag'), 'Demo page: nothing is ordered or saved');
  const mailBefore = dev.gas.mail.length;

  // The mountain photos come from the main site's image folder.
  const photos = page.locator('.trail-photo img');
  assert.equal(await photos.count(), 2);
  await photos.first().scrollIntoViewIfNeeded();
  await photos.last().scrollIntoViewIfNeeded();
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.trail-photo img')).every((i) => i.complete && i.naturalWidth > 0));

  // Tapping a flavour card shows its ingredients, and tapping again hides them.
  const more = page.locator('.flav-card--orange .flav-more');
  const ingredients = page.locator('#ingr-orange');
  await more.click();
  assert.equal(await more.getAttribute('aria-expanded'), 'true');
  await page.waitForFunction(() => getComputedStyle(document.getElementById('ingr-orange')).opacity === '1');
  assert.match(await ingredients.innerText(), /Orange juice/);
  await more.click();
  assert.equal(await more.getAttribute('aria-expanded'), 'false');

  // The bag first: choose the gels, then Checkout. Checkout is closed until there are gels.
  assert.equal(await page.isVisible('#checkout-step'), false);
  assert.equal(await page.isDisabled('#to-checkout'), true);
  await setFlavours(page, { orange: 2 });
  assert.match(await text(page, '#bag-total'), /2 gels · R80/);
  assert.equal(await page.isVisible('#bag-panel'), false, 'the landing looks like the live page: no bag panel yet');
  await page.click('#to-checkout');
  // Checkout is its own page, with its own address and a quiet header.
  await page.waitForURL(/\/orderstrialpage\/checkout\/$/);
  await page.waitForSelector('#checkout-step:not([hidden])');
  assert.equal(await page.title(), 'Checkout · Supa Juice (trial)');
  assert.equal(await page.isVisible('#bag-step'), false);
  assert.equal(await page.locator('#co-back').getAttribute('href'), '../#order');
  // On a phone the bag is a "Show order summary" bar at the top of checkout, which opens on tap.
  assert.match(await text(page, '#bag-toggle'), /Show order summary\s+R/);
  await page.click('#bag-toggle');
  assert.match(await text(page, '#bag-panel'), /Your bag \(2\)[\s\S]*2 × Orange\s+R80/, 'the bag shows at checkout');
  await page.click('#bag-toggle');

  // Checkout in parts: delivery first. Details and payment are locked (blurred) until reached.
  const states = () => page.$$eval('.cstep', (els) => els.map((e) => e.dataset.state).join(' '));
  assert.equal(await states(), 'open locked locked');
  assert.equal(await page.locator('#step-pay-body').getAttribute('inert'), '', 'the locked Pay button cannot be used');
  await page.click('#step-delivery-next');
  assert.match(await text(page, '#step-delivery-error'), /Choose how you would like your order/);
  await choose(page, 'deliver');
  await page.fill('#address', '12 Beach Rd, Sea Point');
  await page.click('#step-delivery-next');
  assert.equal(await states(), 'done open locked');
  assert.match(await text(page, '#step-delivery-done'), /12 Beach Rd, Sea Point/);
  await page.click('#step-details-next');
  assert.match(await text(page, '#step-details-error'), /Enter your name/);
  await page.fill('#name', 'Jane Doe');
  assert.equal(await page.isVisible('#step-details-error'), false, 'the error goes once the customer fixes it');
  await page.fill('#email', 'jane@example.com');
  await page.fill('#contact', '082 123 4567');
  await page.click('#step-details-next');
  assert.equal(await states(), 'done done open');
  assert.match(await text(page, '#step-details-done'), /Jane Doe · jane@example\.com · 082 123 4567/);
  assert.equal(await text(page, '#submit'), 'Pay R110 securely', '2 x R40 + R30 delivery');
  // Change reopens a part; payment waits until it is finished again.
  await page.click('#step-details-change');
  assert.equal(await states(), 'done open locked');
  await page.click('#step-details-next');
  assert.equal(await states(), 'done done open');
  assert.match(await text(page, '#next-note'), /order number comes once the payment goes through/);

  // Cancelling the payment goes back to checkout: no order number, everything still filled in.
  await submitKiosk(page);
  await page.waitForSelector('.demo-pay');
  await page.click('#demo-pay-cancel');
  await waitFormError(page);
  assert.match(await formError(page), /Payment cancelled\. Nothing was charged/);
  assert.equal(await page.isVisible('#view-done'), false, 'no order number shown');
  assert.equal(await page.inputValue('#name'), 'Jane Doe');

  // Paying shows the order number, for the first time, as paid.
  await submitKiosk(page);
  await page.waitForSelector('.demo-pay');
  await page.click('#demo-pay-ok');
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(await text(page, '#done-title'), 'Paid, thank you');
  assert.match(await text(page, '#bib .bib-number'), /^DEMO-\d+$/);
  assert.equal(await page.isVisible('#card-section'), false, 'nothing left to pay');
  assert.equal(orderRows(dev).length, 0, 'no order in the Sheet');
  assert.equal(dev.gas.mail.length, mailBefore, 'no email');
  assert.ok(!dev.calls.some((c) => c.action === 'order' || c.action === 'startPayment'), 'nothing was sent to place or pay an order');
  assert.equal(dev.gas.paystack.requests.length, 0, 'Paystack is never asked');
  assert.ok(dev.calls.some((c) => c.action === 'config'), 'the live prices and times are read');

  // Another order starts again on the landing, with an empty bag.
  await page.click('#new-order');
  await page.waitForURL(/\/orderstrialpage\/#order$/);
  await page.waitForSelector('#bag-step:not([hidden])');
  assert.equal(await page.isVisible('#checkout-step'), false);
  assert.match(await text(page, '#bag-total'), /empty/);

  // Checkout without a bag goes back to the landing to choose gels.
  await page.goto(dev.siteUrl + '/orderstrialpage/checkout/');
  await page.waitForURL(/\/orderstrialpage\/#order$/);

  // The shared images and fonts load from the main site.
  await page.waitForFunction(() => document.querySelector('#ig-float img') && document.querySelector('#ig-float img').naturalWidth > 0);
  assert.ok(await page.evaluate(() => document.fonts.check('900 italic 16px "Barlow Condensed"') || document.fonts.check('16px "Public Sans"')));
  // The Instagram button is blue over light parts of the page and yellow over the dark footer.
  const onDark = () => page.evaluate(() => document.getElementById('ig-float').classList.contains('ig-float--on-dark'));
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await page.waitForFunction(() => !document.getElementById('ig-float').classList.contains('ig-float--on-dark'));
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
  await page.waitForFunction(() => document.getElementById('ig-float').classList.contains('ig-float--on-dark'));
  assert.equal(await onDark(), true);
  // Nothing is kept in the browser, so a reload starts afresh and the real page is untouched.
  assert.deepEqual(await page.evaluate(() => Object.keys(localStorage)), []);
  await page.reload();
  await page.waitForSelector('#order-form:not([hidden])');
  await page.goto(kioskUrl(dev));
  await page.waitForSelector('#order-form:not([hidden])');
  assert.deepEqual(errors, []);
});

test('trial page: a payment window, and what happens to a payment that comes in late', async (t) => {
  const { dev, page } = await open(t, { mode: 'ready', cardPay: true });
  const toPay = async (query) => {
    await page.goto(dev.siteUrl + '/orderstrialpage/' + query);
    await page.waitForSelector('#order-form:not([hidden])');
    await setFlavours(page, { orange: 2 });
    await page.click('#to-checkout');
    await page.waitForURL(/\/checkout\//);
    await trialCheckout(page);
  };

  // A normal window: 15 minutes, shown on the page and on the payment sheet.
  await toPay('');
  assert.match(await text(page, '#pay-with .paywith-note'), /You have 15 minutes to complete it/);
  await submitKiosk(page);
  await page.waitForSelector('.demo-pay');
  assert.match(await text(page, '#pay-window'), /Complete your payment within 1[45]:\d\d/);
  assert.match(await text(page, '#demo-pay-timer'), /Time left to pay: 1[45]:\d\d/);
  await page.click('#demo-pay-ok');
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(await page.isVisible('#pay-window'), false, 'the countdown stops once paid');

  // Time runs out: the payment closes and nothing is charged. A late payment that can still be honoured goes through.
  await toPay('?window=5');
  assert.equal(new URL(page.url()).search, '?window=5', 'the trial setting travels to checkout');
  await submitKiosk(page);
  await page.waitForSelector('.demo-pay');
  await page.waitForSelector('#pay-expired:not([hidden])', { timeout: 15000 });
  assert.equal(await page.locator('.demo-pay').count(), 0, 'the payment sheet closed');
  assert.match(await text(page, '#pay-expired'), /payment window has closed[\s\S]*nothing was charged/i);
  await page.click('#late-same');
  await page.waitForSelector('#view-done:not([hidden])');
  assert.match(await text(page, '#done-sub'), /came in after the payment window closed, but nothing had changed/);

  // A late payment that can't be honoured is refunded.
  await toPay('?window=5');
  await submitKiosk(page);
  await page.waitForSelector('#pay-expired:not([hidden])', { timeout: 15000 });
  await page.click('#late-changed');
  await page.waitForSelector('#view-closed:not([hidden])');
  assert.equal(await text(page, '#closed-title'), 'Your payment was refunded');
  assert.match(await text(page, '#closed-text'), /collection time had been taken/);

  // The strict setting refunds every late payment.
  await toPay('?window=5&late=refund');
  await submitKiosk(page);
  await page.waitForSelector('#pay-expired:not([hidden])', { timeout: 15000 });
  await page.click('#late-same');
  await page.waitForSelector('#view-closed:not([hidden])');
  assert.equal(await text(page, '#closed-title'), 'Your payment was refunded');
  assert.ok(!dev.calls.some((c) => c.action === 'order' || c.action === 'startPayment'), 'all in the demo: nothing sent');
});

test('trial page: without demo mode it refuses to place anything', async (t) => {
  const { dev, page } = await open(t, { mode: 'ready', cardPay: true });
  await page.route(/demo\.js/, (route) => route.fulfill({ status: 404, body: '' }));
  await page.goto(dev.siteUrl + '/orderstrialpage/');
  await page.waitForSelector('#order-form:not([hidden])');
  await setFlavours(page, { orange: 2 });
  await page.click('#to-checkout');
  await trialCheckout(page);
  await submitKiosk(page);
  await waitFormError(page);
  assert.match(await formError(page), /not in demo mode/);
  assert.ok(!dev.calls.some((c) => c.action === 'order' || c.action === 'startPayment'));
  assert.equal(orderRows(dev).length, 0);
});

test('order page: a failed connection keeps the details and offers a DM', async (t) => {
  const { page } = await openKiosk(t, { mode: 'ready' });
  await fillKiosk(page);
  await page.route('**/exec', (route) => (route.request().method() === 'POST' ? route.abort('failed') : route.continue()));
  await submitKiosk(page);
  await waitFormError(page);
  const link = page.locator('#form-error a');
  assert.equal(await link.getAttribute('href'), 'https://www.instagram.com/supajuice.co/');
  assert.equal(await page.inputValue('#address'), '12 Beach Rd, Sea Point');
  assert.equal(await page.locator('#submit').isDisabled(), false);
});

test('order page: an unexpected reply from the service is explained', async (t) => {
  const { page } = await openKiosk(t, { mode: 'ready' });
  await fillKiosk(page);
  await page.route('**/exec', (route) => (route.request().method() === 'POST'
    ? route.fulfill({ status: 200, contentType: 'text/html', body: '<html>Please sign in</html>' })
    : route.continue()));
  await submitKiosk(page);
  await waitFormError(page);
  assert.match(await formError(page), /sent back something unexpected/);
});

test('order page: if the price changed while the form was open, the customer sees the new total first', async (t) => {
  const { dev, page } = await openKiosk(t, { mode: 'ready' });
  await fillKiosk(page, { more: 1 });
  assert.equal(await text(page, '#submit'), 'Place order for R110');

  dev.gas.call({ action: 'saveSettings', key: dev.key, values: { price: '50' } });

  await submitKiosk(page);
  await waitFormError(page);
  assert.match(await formError(page), /price has just changed/);
  assert.equal(await text(page, '#submit'), 'Place order for R130');
  assert.equal(orderRows(dev).length, 0, 'nothing was ordered at the old price');

  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');
  assert.match(await text(page, '#done-sub'), /Pay R130/);
  assert.equal(orderRows(dev)[0].Total, 130);
});

test('order page: ordering is closed until the price and bank details are set', async (t) => {
  const { page, errors } = await openKiosk(t, { mode: 'empty' });
  await page.waitForSelector('#view-closed:not([hidden])');
  assert.equal(await text(page, '#closed-title'), 'Ordering opens soon');
  assert.equal(await page.locator('#order-form').isHidden(), true);
  assert.equal(await page.locator('#lede').isHidden(), true);
  assert.equal(await page.locator('#closed-dm a').getAttribute('href'), 'https://www.instagram.com/supajuice.co/');
  noErrors(errors);
});

test('order page: a page that is not connected yet says what to do', async (t) => {
  const { dev, page } = await open(t, { mode: 'ready' });
  dev.setEndpoint('PASTE_THE_WEB_APP_ADDRESS_HERE');
  await page.goto(kioskUrl(dev));
  await page.waitForSelector('#view-closed:not([hidden])');
  assert.equal(await text(page, '#closed-title'), 'We could not load the order form');
  assert.match(await text(page, '#closed-text'), /config\.js/);
  assert.equal(await page.locator('#closed-retry').isVisible(), true);
});

test('order page: when the service is down the page can be retried', async (t) => {
  const { dev, page } = await open(t, { mode: 'ready' });
  let down = true;
  await page.route('**/exec**', (route) => (down ? route.abort('failed') : route.continue()));
  await page.goto(kioskUrl(dev));
  await page.waitForSelector('#view-closed:not([hidden])');
  assert.equal(await text(page, '#closed-title'), 'We could not load the order form');
  assert.match(await text(page, '#closed-text'), /Could not reach the order service/);
  down = false;
  await page.click('#closed-retry');
  await page.waitForSelector('#order-form:not([hidden])');
  await toCheckout(page, { orange: 1 });
  await choose(page, 'deliver');
  assert.equal(await text(page, '#submit'), 'Place order for R70');
});

test('order page: a bot that fills the hidden field is turned away', async (t) => {
  const { dev, page } = await openKiosk(t, { mode: 'ready' });
  await fillKiosk(page);
  await page.evaluate(() => { document.getElementById('website').value = 'http://spam.example'; });
  await submitKiosk(page);
  await waitFormError(page);
  assert.match(await formError(page), /Could not place the order/);
  assert.equal(orderRows(dev).length, 0);
});

// ---------------------------------------------------------------------------
// Greg's page
// ---------------------------------------------------------------------------

const store = (page, key) => page.evaluate((k) => {
  const v = window.localStorage.getItem(k);
  return v === null ? null : JSON.parse(v);
}, key);

// Windows hands back copied line breaks as \r\n.
const clipboard = (page) => page.evaluate(() => navigator.clipboard.readText()).then((s) => s.replace(/\r\n/g, '\n'));

// The Settings tab, with every folded section opened.
async function openSettings(page) {
  await page.click('.tab[data-tab="settings"]');
  await page.waitForSelector('#settings-form');
  const closed = page.locator('details.group:not([open]) > summary');
  while (await closed.count()) await closed.first().click();
}

// The DM form, like the order page, starts with Collect or Get delivered.
// Opens the DM form. Like a quick DM order, it starts with 1 Orange unless flavours are given
// (or some are already chosen); pass { flavours: false } to leave nothing chosen.
async function openNew(page, what, opts) {
  opts = opts || {};
  await page.click('.tab[data-tab="new"]');
  if (await page.locator('#n-choose').isVisible()) await page.click(what === 'collect' ? '#n-choose-collect' : '#n-choose-deliver');
  await page.waitForSelector('#n-rest:not([hidden])');
  if (opts.flavours === false) return;
  if (opts.flavours) await setFlavours(page, opts.flavours, 'n-qty');
  else if (await flavourTotal(page, 'n-qty') === 0) await setFlavours(page, { orange: 1 }, 'n-qty');
}

async function chip(page, id) {
  await page.click('[data-role="chip-' + id + '"]');
  assert.equal(await page.getAttribute('[data-role="chip-' + id + '"]', 'aria-pressed'), 'true');
}

async function more(page, invoice, label) {
  await card(page, invoice).locator('details.more > summary').click();
  await card(page, invoice).getByRole('button', { name: label }).click();
}

// Toasts replace one another, so wait for the one that is expected rather than the first one seen.
async function toast(page, expected) {
  await page.waitForFunction((want) => {
    const n = document.getElementById('toast');
    return !!n && !n.hidden && (want instanceof Object ? new RegExp(want.source).test(n.textContent) : n.textContent === want);
  }, typeof expected === 'string' ? expected : { source: expected.source });
}

// The status chips. Collections and Gels per week are views across statuses and have their own tests.
const chipCounts = (page) => page.evaluate(() => {
  const out = {};
  document.querySelectorAll('.chip:not([data-role="chip-collections"]):not([data-role="chip-weeks"])').forEach((c) => {
    out[c.getAttribute('data-role').replace('chip-', '')] = Number(c.querySelector('.chip-count').textContent);
  });
  return out;
});

const serverStatus = (dev, invoice) => orderRows(dev).find((r) => r.Invoice === invoice);

test('admin: asks for the key, refuses a wrong one, accepts the right one, and can be locked', async (t) => {
  const { dev, page, errors } = await open(t);
  await page.goto(dev.siteUrl + '/admin.html');
  await page.waitForSelector('#login:not([hidden])');
  assert.equal(await page.locator('#topbar').isHidden(), true);

  await page.fill('#key', 'this-is-not-the-key-0123456789');
  await page.click('#login-form button[type=submit]');
  await page.waitForSelector('#login-error:not([hidden])');
  assert.equal(await text(page, '#login-error'), 'That admin key is not right.');
  assert.equal(await store(page, 'sj_admin_key'), null);
  assert.equal(await page.locator('#topbar').isHidden(), true);

  await page.fill('#key', dev.key);
  await page.click('#login-form button[type=submit]');
  await page.waitForSelector('.order');
  assert.equal(await page.locator('#topbar').isVisible(), true);
  assert.equal(await store(page, 'sj_admin_key'), dev.key);

  // Opening the page again later needs no key.
  await page.goto(dev.siteUrl + '/admin.html');
  await page.waitForSelector('.order');

  await page.click('#lock');
  await page.waitForSelector('#login:not([hidden])');
  assert.equal(await store(page, 'sj_admin_key'), null);
  assert.equal(await page.locator('.order').count(), 0, 'orders are cleared from the page');
  noErrors(errors.filter((e) => !/401|403/.test(e)));
});

test('admin: the private link signs in and is then removed from the address bar', async (t) => {
  const { dev, page } = await open(t);
  await page.goto(dev.adminUrl());
  await page.waitForSelector('.order');
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await store(page, 'sj_admin_key'), dev.key);

  // Same with the k= form of the link.
  await page.evaluate(() => window.localStorage.clear());
  await page.goto('about:blank');
  await page.goto(dev.siteUrl + '/admin.html#k=' + dev.key);
  await page.waitForSelector('.order');
  assert.equal(new URL(page.url()).hash, '');
});

test('admin: opening the private link on the login screen of the same tab works', async (t) => {
  const { dev, page } = await open(t);
  await page.goto(dev.siteUrl + '/admin.html');
  await page.waitForSelector('#login:not([hidden])');
  await page.evaluate((k) => { window.location.hash = k; }, dev.key);
  await page.waitForSelector('.order');
});

test('admin: a bad link falls back to the login screen', async (t) => {
  const { dev, page } = await open(t);
  await page.goto(dev.adminUrl('wrongwrongwrongwrong1234'));
  await page.waitForSelector('#login:not([hidden])');
  assert.match(await text(page, '#login-error'), /not right/);
});

test('admin: shows the orders that need attention first, newest on top, with the facts Greg needs', async (t) => {
  const { page, errors } = await openAdmin(t);
  await page.waitForSelector('.order');

  assert.deepEqual(await chipCounts(page), { awaiting: 2, paid: 1, delivered: 1, cancelled: 1 });
  assert.equal(await page.getAttribute('[data-role="chip-awaiting"]', 'aria-pressed'), 'true');
  assert.equal(await text(page, '.list-total'), '2 orders waiting for payment, R340 in total.');

  const invoices = await page.locator('article.order .badge').allInnerTexts();
  assert.deepEqual(invoices, ['SJ-0005', 'SJ-0004']);

  const c5 = card(page, 'SJ-0005');
  const t5 = await c5.innerText();
  assert.match(t5, /R230/);
  assert.match(t5, /Pieter van der Merwe/);
  assert.match(t5, /Awaiting payment/);
  assert.match(t5, /5 x Running gel sachet at R40, delivery R30/);
  assert.match(t5, /Look for R230 with reference SJ-0005 on your bank statement\./);
  assert.match(t5, /Gate code 4412\. Please call on arrival\./);
  assert.match(t5, /Ordered Wed 28 Oct, 07:30/);
  assert.match(t5, /From the order page/);
  assert.equal(await c5.locator('a', { hasText: '0719876543' }).getAttribute('href'), 'tel:0719876543');
  assert.equal(
    await c5.locator('a', { hasText: '22 Main Rd' }).getAttribute('href'),
    'https://www.google.com/maps/search/?api=1&query=22%20Main%20Rd%2C%20Claremont%2C%20South%20Africa'
  );

  const c4 = card(page, 'SJ-0004');
  assert.match(await c4.innerText(), /DM order/);
  assert.equal(await c4.locator('a', { hasText: '@ayesha_trails' }).getAttribute('href'), 'https://www.instagram.com/ayesha_trails/');

  // The yellow badge marks orders waiting for payment, and only those.
  assert.equal(await c5.locator('.badge--attention').count(), 1);
  await chip(page, 'paid');
  assert.equal(await page.locator('.badge--attention').count(), 0);
  assert.equal(await text(page, '.list-total'), '1 paid order to deliver, R70 in total.');
  assert.equal(await card(page, 'SJ-0003').locator('a', { hasText: '082 555 0147' }).getAttribute('href'), 'tel:0825550147');
  noErrors(errors);
});

test('admin: with no unpaid orders it opens on the paid ones, and empty lists say so', async (t) => {
  const { dev, page } = await open(t);
  dev.gas.call({ action: 'setStatus', key: dev.key, invoice: 'SJ-0004', status: 'Cancelled' });
  dev.gas.call({ action: 'setStatus', key: dev.key, invoice: 'SJ-0005', status: 'Cancelled' });
  await page.goto(dev.adminUrl());
  await page.waitForSelector('.order');
  assert.equal(await page.getAttribute('[data-role="chip-paid"]', 'aria-pressed'), 'true');
  await chip(page, 'awaiting');
  assert.match(await text(page, '.empty'), /Nothing is waiting for payment/);
});

test('admin: a brand new shop shows an empty list with a way to add the first order', async (t) => {
  const { page } = await openAdmin(t, { mode: 'ready' });
  assert.match(await text(page, '.empty'), /No orders yet/);
  await page.getByRole('button', { name: 'New order' }).first().click();
  await page.waitForSelector('#panel-new:not([hidden])');
});

test('admin: marking an order paid asks first, then moves it to Paid, ready to copy', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  await page.waitForSelector('.order');
  const c5 = card(page, 'SJ-0005');

  await c5.locator('[data-role="mark-paid"]').click();
  assert.match(await c5.locator('.confirm-row').innerText(), /Is R230 with reference SJ-0005 in your account\?/);
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-role')), 'confirm');
  assert.equal(serverStatus(dev, 'SJ-0005').Status, 'Awaiting payment', 'nothing saved yet');

  await c5.getByRole('button', { name: 'Not yet' }).click();
  assert.equal(await c5.locator('.confirm-row').count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-role')), 'mark-paid');

  await c5.locator('[data-role="mark-paid"]').click();
  await c5.getByRole('button', { name: 'Yes, mark paid' }).click();
  await toast(page, 'SJ-0005 marked paid. The paid invoice was emailed to pieter@example.com.');

  // Greg lands on the Paid list with the order highlighted and the Copy button ready.
  assert.equal(await page.getAttribute('[data-role="chip-paid"]', 'aria-pressed'), 'true');
  const paid = card(page, 'SJ-0005');
  await paid.waitFor();
  assert.equal(await paid.evaluate((n) => n.classList.contains('order--flash')), true);
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-role')), 'copy');
  assert.match(await paid.innerText(), /Paid/);
  assert.match(await paid.innerText(), /Paid Wed 28 Oct, 15:41/);
  assert.equal(await paid.locator('.badge--attention').count(), 0);
  assert.deepEqual(await chipCounts(page), { awaiting: 1, paid: 2, delivered: 1, cancelled: 1 });

  const row = serverStatus(dev, 'SJ-0005');
  assert.equal(row.Status, 'Paid');
  assert.equal(row['Paid on'], '2026-10-28 15:41');
  noErrors(errors);
});

test('admin: the paid invoice and the unpaid invoice copy as the text Greg pastes into a DM', async (t) => {
  const { page } = await openAdmin(t);
  await page.waitForSelector('.order');

  await card(page, 'SJ-0005').locator('[data-role="copy"]').click();
  assert.equal(await clipboard(page), [
    'SUPA JUICE',
    'Invoice SJ-0005',
    'Date: 28 Oct 2026',
    '',
    'For: Pieter van der Merwe',
    '5 x Running gel sachet @ R40 = R200',
    'Flavours: 3 Orange, 2 Cranberry',
    'Delivery: R30',
    'Total due: R230',
    '',
    'Pay by bank transfer',
    'Bank: Test Bank',
    'Account holder: G Bolus',
    'Account number: 0012345678',
    'Branch code: 250655',
    'Account type: Cheque',
    'Amount: R230',
    'Reference: SJ-0005',
    '',
    'We will confirm once your payment reflects in our account, then deliver.'
  ].join('\n'));
  assert.equal(await card(page, 'SJ-0005').locator('[data-role="copy"]').innerText(), 'Copied');

  await chip(page, 'paid');
  await card(page, 'SJ-0003').locator('[data-role="copy"]').click();
  assert.equal(await clipboard(page), [
    'SUPA JUICE',
    'Invoice SJ-0003 (PAID)',
    'Date: 27 Oct 2026',
    'Paid: 27 Oct 2026',
    '',
    'For: Liam Peters',
    '1 x Running gel sachet @ R40 = R40',
    'Flavours: 1 Cranberry',
    'Delivery: R30',
    'Total paid: R70',
    '',
    'Thank you for your order.'
  ].join('\n'));
});

test('admin: where copying is blocked the invoice text is shown to select by hand', async (t) => {
  const { page } = await openAdmin(t, {
    init: () => {
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
      document.execCommand = () => false;
    }
  });
  await page.waitForSelector('.order');
  await card(page, 'SJ-0005').locator('[data-role="copy"]').click();
  const preview = card(page, 'SJ-0005').locator('.preview');
  await preview.waitFor();
  assert.match(await preview.innerText(), /Invoice SJ-0005\nDate: 28 Oct 2026/);
  assert.match(await preview.innerText(), /Reference: SJ-0005/);
  assert.match(await text(page, 'article.order[aria-label="Order SJ-0005"]'), /Copying is blocked here/);
  await card(page, 'SJ-0005').getByRole('button', { name: 'Close' }).click();
  assert.equal(await page.locator('.preview').count(), 0);
});

test('admin: delivering, undoing, cancelling and reopening update the order and the counts', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  await page.waitForSelector('.order');

  // Paid -> Delivered
  await chip(page, 'paid');
  await card(page, 'SJ-0003').locator('[data-role="mark-delivered"]').click();
  await toast(page, 'SJ-0003 marked delivered.');
  assert.equal(await page.locator('article.order').count(), 0);
  assert.match(await text(page, '.empty'), /No paid orders are waiting for delivery/);
  assert.equal(serverStatus(dev, 'SJ-0003').Status, 'Delivered');
  assert.equal(serverStatus(dev, 'SJ-0003')['Delivered on'], '2026-10-28 15:41');
  assert.deepEqual(await chipCounts(page), { awaiting: 2, paid: 0, delivered: 2, cancelled: 1 });

  // Delivered -> back to Paid keeps the original paid date
  await chip(page, 'delivered');
  await more(page, 'SJ-0001', 'Undo delivered');
  await toast(page, 'SJ-0001 is back under Paid.');
  assert.equal(serverStatus(dev, 'SJ-0001').Status, 'Paid');
  assert.equal(serverStatus(dev, 'SJ-0001')['Paid on'], '2026-10-26 10:03');
  assert.equal(serverStatus(dev, 'SJ-0001')['Delivered on'], '');

  // Paid -> back to Awaiting payment clears the paid date
  await chip(page, 'paid');
  await more(page, 'SJ-0001', 'Undo paid');
  assert.equal(serverStatus(dev, 'SJ-0001').Status, 'Awaiting payment');
  assert.equal(serverStatus(dev, 'SJ-0001')['Paid on'], '');

  // Awaiting -> Cancelled, after a confirmation
  await chip(page, 'awaiting');
  await more(page, 'SJ-0004', 'Cancel order');
  assert.match(await card(page, 'SJ-0004').locator('.confirm-row').innerText(), /Cancel SJ-0004 for Ayesha Davids\?/);
  await card(page, 'SJ-0004').getByRole('button', { name: 'Keep order' }).click();
  assert.equal(serverStatus(dev, 'SJ-0004').Status, 'Awaiting payment');
  await more(page, 'SJ-0004', 'Cancel order');
  await card(page, 'SJ-0004').getByRole('button', { name: 'Yes, cancel order' }).click();
  await toast(page, 'SJ-0004 cancelled.');
  assert.equal(serverStatus(dev, 'SJ-0004').Status, 'Cancelled');

  // Cancelled -> reopened
  await chip(page, 'cancelled');
  await card(page, 'SJ-0002').locator('[data-role="reopen"]').click();
  await toast(page, 'SJ-0002 is waiting for payment again.');
  assert.equal(serverStatus(dev, 'SJ-0002').Status, 'Awaiting payment');
  assert.deepEqual(await chipCounts(page), { awaiting: 3, paid: 0, delivered: 1, cancelled: 1 });
  noErrors(errors);
});

test('admin: a change made on another phone is explained and the list catches up', async (t) => {
  const { dev, page } = await openAdmin(t);
  await page.waitForSelector('.order');
  // Someone cancels SJ-0005 elsewhere while this page still shows it as waiting.
  dev.gas.call({ action: 'setStatus', key: dev.key, invoice: 'SJ-0005', status: 'Cancelled' });

  await card(page, 'SJ-0005').locator('[data-role="mark-paid"]').click();
  await card(page, 'SJ-0005').getByRole('button', { name: 'Yes, mark paid' }).click();
  await toast(page, /An order that is Cancelled cannot be changed to Paid/);
  await page.waitForFunction(() => document.querySelectorAll('article.order').length === 1);
  assert.deepEqual(await chipCounts(page), { awaiting: 1, paid: 1, delivered: 1, cancelled: 2 });
  assert.equal(serverStatus(dev, 'SJ-0005').Status, 'Cancelled');
});

test('admin: Refresh and coming back to the page pick up new orders', async (t) => {
  const { dev, page } = await openAdmin(t);
  await page.waitForSelector('.order');
  const place = (name) => dev.gas.call({
    action: 'order', email: 'buyer@example.com', name, contact: '@x_' + name.toLowerCase(), address: '1 Test St', notes: '', qty: 1,
    areaConfirmed: true, requestId: 'req' + name + '0123456789', expectedTotal: 70, website: ''
  });

  assert.equal(place('Sipho').ok, true);
  assert.deepEqual((await chipCounts(page)).awaiting, 2, 'not seen yet');
  await page.click('[data-role="refresh"]');
  await page.waitForFunction(() => document.querySelectorAll('article.order').length === 3);
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-role')), 'refresh');

  // Returning to the tab after a while refreshes without a tap.
  assert.equal(place('Thabo').ok, true);
  await page.evaluate(() => {
    const real = Date.now;
    Date.now = () => real() + 120000;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForFunction(() => document.querySelectorAll('article.order').length === 4);
});

test('admin: when the key stops working the page locks itself', async (t) => {
  const { dev, page } = await openAdmin(t);
  await page.waitForSelector('.order');
  dev.gas.run('rotateAdminKey()');
  await page.click('[data-role="refresh"]');
  await page.waitForSelector('#login:not([hidden])');
  assert.match(await text(page, '#login-error'), /not right/);
  assert.equal(await store(page, 'sj_admin_key'), null);
  assert.equal(await page.locator('.order').count(), 0);
});

test('admin: the page says when it cannot reach the service, and can try again', async (t) => {
  const { dev, page } = await open(t);
  let down = true;
  await page.route('**/exec**', (route) => (down ? route.abort('failed') : route.continue()));
  await page.goto(dev.adminUrl());
  await page.waitForSelector('#load-error:not([hidden])');
  assert.match(await text(page, '#load-error-text'), /Could not reach the order service/);
  down = false;
  await page.click('#load-retry');
  await page.waitForSelector('.order');
  assert.equal(await store(page, 'sj_admin_key'), dev.key, 'the key was kept while the service was down');
});

test('admin: a page that is not connected yet says what to do', async (t) => {
  const { dev, page } = await open(t);
  dev.setEndpoint('PASTE_THE_WEB_APP_ADDRESS_HERE');
  await page.goto(dev.adminUrl());
  await page.waitForSelector('#load-error:not([hidden])');
  assert.match(await text(page, '#load-error-text'), /config\.js/);
});

test('admin: customer text is shown as plain text, never as page code', async (t) => {
  const { dev, page } = await open(t);
  const evil = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script>';
  const res = dev.gas.call({
    action: 'order', email: 'buyer@example.com', name: evil, contact: '@evil_one', address: '<b>1 Test St</b>', notes: evil, qty: 1,
    areaConfirmed: true, requestId: 'evilrequest0123456', expectedTotal: 70, website: ''
  });
  assert.equal(res.ok, true);
  await page.goto(dev.adminUrl());
  await page.waitForSelector('.order');
  const c = card(page, res.order.invoice);
  assert.ok((await c.locator('.order-name').innerText()).includes('<img src=x'), 'shown literally');
  assert.equal(await c.locator('img, script, b').count(), 0, 'no elements were created from it');
  assert.equal(await page.evaluate(() => window.__pwned), undefined);
  await c.locator('[data-role="copy"]').click();
  assert.ok((await clipboard(page)).includes('For: ' + evil));
});

// --- New order from a DM ---

test('admin: a DM order is created, shows the invoice to send, and appears in the list', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  const mailBefore = dev.gas.mail.length;
  await openNew(page);
  await page.waitForSelector('#panel-new:not([hidden])');
  assert.equal(await page.evaluate(() => document.querySelector('.tab[aria-current="page"]').dataset.tab), 'new');
  assert.match(await text(page, '#n-summary'), /Total\s+R70/);

  await page.click('[aria-label="One more Orange"]');
  await page.click('[aria-label="One more Orange"]');
  assert.match(await text(page, '#n-summary'), /Total\s+R150/);
  await page.fill('#n-name', 'Zanele Dlamini');
  await page.fill('#n-contact', '@zanele_d');
  await page.fill('#n-notes', 'Collect Friday');
  await page.click('#n-submit');
  await page.waitForSelector('#new-result:not([hidden])');

  assert.equal(await text(page, '#created-title'), 'SJ-0006 created');
  const shown = await text(page, '#new-result .preview');
  assert.match(shown, /^SUPA JUICE\nInvoice SJ-0006\nDate: 28 Oct 2026\n/);
  assert.match(shown, /For: Zanele Dlamini\n3 x Running gel sachet @ R40 = R120\nFlavours: 3 Orange\nDelivery: R30\nTotal due: R150/);
  assert.match(shown, /Account number: 0012345678/);
  assert.match(shown, /Reference: SJ-0006/);

  await page.click('#new-result .btn-primary');
  assert.equal(await clipboard(page), shown);

  const row = serverStatus(dev, 'SJ-0006');
  assert.equal(row.Source, 'dm');
  assert.equal(row.Name, 'Zanele Dlamini');
  assert.equal(row.Total, 150);
  assert.equal(row.Status, 'Awaiting payment');
  assert.equal(dev.gas.mail.length, mailBefore, 'no alert email for orders Greg adds himself');

  await page.getByRole('button', { name: 'Back to orders' }).click();
  await page.waitForSelector('#panel-orders:not([hidden])');
  const c = card(page, 'SJ-0006');
  await c.waitFor();
  assert.equal(await c.evaluate((n) => n.classList.contains('order--flash')), true);
  assert.deepEqual((await chipCounts(page)).awaiting, 3);
  assert.match(await c.innerText(), /DM order/);

  // And another order can be started with a clean form.
  await openNew(page);
  await page.getByRole('button', { name: 'New order' }).last().click();
  assert.equal(await page.inputValue('#n-name'), '');
  assert.equal(await page.inputValue('#n-qty-orange'), '1');
  noErrors(errors);
});

test('admin: a DM order with an email gets the invoice PDF, and a bad address is caught first', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  await page.waitForSelector('.order');
  await openNew(page);
  await page.fill('#n-name', 'Zanele Dlamini');
  await page.fill('#n-email', 'zanele@example');
  await page.click('#n-submit');
  assert.match(await text(page, '#n-error'), /Check the email address/);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'n-email');

  const mailBefore = dev.gas.mail.length;
  await page.fill('#n-email', 'zanele@example.com');
  await page.click('#n-submit');
  await page.waitForSelector('#new-result:not([hidden])');
  assert.match(await text(page, '#new-result'), /The invoice PDF was also emailed to zanele@example.com/);
  assert.equal(dev.gas.mail.length, mailBefore + 1);
  assert.equal(dev.gas.mail[mailBefore].to, 'zanele@example.com');
  assert.equal(serverStatus(dev, 'SJ-0006').Email, 'zanele@example.com');
  noErrors(errors);
});

test('admin: an order shows its email and when the invoice was emailed, and can email it again', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  await page.waitForSelector('.order');
  const c5 = card(page, 'SJ-0005');
  const link = c5.getByRole('link', { name: 'pieter@example.com' });
  assert.equal(await link.getAttribute('href'), 'mailto:pieter@example.com');
  assert.match(await c5.innerText(), /Invoice emailed Wed 28 Oct, 07:30/);

  // The DM order without an email has nothing to resend.
  await card(page, 'SJ-0004').locator('details.more > summary').click();
  assert.equal(await card(page, 'SJ-0004').locator('[data-role="email"]').count(), 0);

  const mailBefore = dev.gas.mail.length;
  await more(page, 'SJ-0005', 'Email invoice');
  await toast(page, 'Invoice SJ-0005 emailed to pieter@example.com.');
  assert.equal(dev.gas.mail.length, mailBefore + 1);
  assert.match(await card(page, 'SJ-0005').innerText(), /Invoice emailed Wed 28 Oct, 15:41/);

  // When sending fails, Greg is told and the order is unchanged.
  dev.gas.mailQuota.left = 0;
  await more(page, 'SJ-0005', 'Email invoice');
  await toast(page, /could not be sent/);
  assert.equal(serverStatus(dev, 'SJ-0005').Status, 'Awaiting payment');
  noErrors(errors);
});

test('admin: Greg sets a minimum order and the DM form starts from it', async (t) => {
  const { page, errors } = await openAdmin(t);
  await page.waitForSelector('.order');
  await openSettings(page);
  await page.waitForSelector('#settings-form');
  assert.equal(await page.inputValue('#s-min_quantity'), '1');

  await page.fill('#s-min_quantity', '30');
  await page.click('#settings-save');
  await page.waitForFunction(() => /cannot be more than/.test(document.getElementById('settings-error').textContent));

  await page.fill('#s-min_quantity', '2');
  await page.click('#settings-save');
  await toast(page, 'Settings saved.');

  await openNew(page, 'deliver', { flavours: false });
  assert.match(await text(page, '.flavours-item'), /Minimum order 2\./);
  await page.click('#panel-new [aria-label="One more Orange"]');
  await page.fill('#n-name', 'Min Order');
  await page.click('#n-submit');
  assert.match(await text(page, '#n-error'), /at least 2 gels/);
  await page.click('#panel-new [aria-label="One more Cranberry"]');
  assert.match(await text(page, '#n-summary'), /Total\s+R110/);
  noErrors(errors);
});

// --- Order page photo ---

// A real 2400 x 1600 PNG, drawn in the browser, bigger than the admin page sends.
const bigPng = (page) => page.evaluate(() => {
  const c = document.createElement('canvas');
  c.width = 2400;
  c.height = 1600;
  const x = c.getContext('2d');
  const g = x.createLinearGradient(0, 0, 2400, 1600);
  g.addColorStop(0, '#222');
  g.addColorStop(1, '#ddd');
  x.fillStyle = g;
  x.fillRect(0, 0, 2400, 1600);
  for (let i = 0; i < 400; i++) {
    x.fillStyle = 'rgb(' + (i * 37 % 255) + ',' + (i * 91 % 255) + ',' + (i * 53 % 255) + ')';
    x.fillRect(i * 97 % 2400, i * 61 % 1600, 40 + i % 90, 30 + i % 70);
  }
  return c.toDataURL('image/png').split(',')[1];
}).then((b64) => Buffer.from(b64, 'base64'));

const photoCalls = (dev) => dev.calls.filter((c) => c.action === 'photo').length;

async function openPhotoSettings(page) {
  await openSettings(page);
  await page.waitForSelector('#photo-section #photo-pick');
}

test('admin: Greg adds a photo, it is made smaller on the phone, and the order page shows it', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  await page.waitForSelector('.order');
  await openPhotoSettings(page);
  assert.equal(await page.locator('#photo-pick').innerText(), 'Add photo');
  assert.equal(await page.locator('#photo-preview').count(), 0);

  await page.fill('#photo-alt', 'Gel sachets on a trail run');
  await page.setInputFiles('#photo-file', { name: 'trail.png', mimeType: 'image/png', buffer: await bigPng(page) });
  await toast(page, 'Photo saved. It now shows on your order page.');
  assert.equal(await page.locator('#photo-pick').innerText(), 'Replace photo');
  await page.waitForFunction(() => {
    const img = document.getElementById('photo-preview');
    return img && img.complete && img.naturalWidth > 0;
  });

  // What reached the sheet: a JPEG no wider than 1600 px and under 350 KB.
  const stored = dev.gas.call({ action: 'photo' }).photo;
  assert.equal(stored.type, 'image/jpeg');
  assert.ok(stored.data.length * 3 / 4 <= 350 * 1024, 'about ' + Math.round(stored.data.length * 3 / 4 / 1024) + ' KB');
  const cfg = dev.gas.call({ action: 'config' }).config.photo;
  assert.deepEqual([cfg.width, cfg.height, cfg.alt], [1600, 1067, 'Gel sachets on a trail run']);

  // The customer sees it above the form, with the space kept free while it loads.
  const callsBefore = photoCalls(dev);
  const customer = await page.context().newPage();
  await customer.goto(kioskUrl(dev));
  await customer.waitForSelector('#order-form:not([hidden])');
  await customer.waitForFunction(() => {
    const img = document.getElementById('photo-img');
    return !document.getElementById('photo').hidden && img.complete && img.naturalWidth === 1600;
  });
  assert.equal(await customer.getAttribute('#photo-img', 'alt'), 'Gel sachets on a trail run');
  assert.equal(await customer.evaluate(() => document.getElementById('photo').style.aspectRatio), '1600 / 1067');
  assert.equal(photoCalls(dev), callsBefore + 1);

  // A second visit uses the copy saved on the phone.
  await customer.reload();
  await customer.waitForFunction(() => document.getElementById('photo-img').naturalWidth === 1600);
  assert.equal(photoCalls(dev), callsBefore + 1, 'not downloaded again');

  // The photo belongs to the form: it is not shown with the order confirmation.
  await fillKiosk(customer);
  await submitKiosk(customer);
  await customer.waitForSelector('#view-done:not([hidden])');
  assert.equal(await customer.locator('#photo').isHidden(), true);
  noErrors(errors);
});

test('admin: the photo description can be changed, and the photo removed', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  await page.waitForSelector('.order');
  await openPhotoSettings(page);
  await page.setInputFiles('#photo-file', { name: 'trail.png', mimeType: 'image/png', buffer: await bigPng(page) });
  await toast(page, 'Photo saved. It now shows on your order page.');
  const version = dev.gas.call({ action: 'config' }).config.photo.version;

  await page.fill('#photo-alt', 'Sachets lined up at a race');
  await page.click('[data-role="photo-alt-save"]');
  await toast(page, 'Photo description saved.');
  const after = dev.gas.call({ action: 'config' }).config.photo;
  assert.equal(after.alt, 'Sachets lined up at a race');
  assert.equal(after.version, version, 'same picture, so phones keep their copy');

  const customer = await page.context().newPage();
  await customer.goto(kioskUrl(dev));
  await customer.waitForFunction(() => document.getElementById('photo-img').naturalWidth > 0);
  assert.equal(await customer.getAttribute('#photo-img', 'alt'), 'Sachets lined up at a race');

  await page.click('[data-role="photo-remove"]');
  await toast(page, 'Photo removed from your order page.');
  assert.equal(await page.locator('#photo-pick').innerText(), 'Add photo');
  assert.equal(dev.gas.call({ action: 'config' }).config.photo, null);

  await customer.reload();
  await customer.waitForSelector('#order-form:not([hidden])');
  await customer.waitForFunction(() => document.getElementById('photo').hidden && !document.getElementById('photo-img').getAttribute('src'));
  assert.equal(await customer.evaluate(() => window.localStorage.getItem('sj_photo')), null, 'the saved copy is cleared');
  noErrors(errors);
});

test('admin: a file that is not a picture is refused and nothing changes', async (t) => {
  const { dev, page } = await openAdmin(t);
  await page.waitForSelector('.order');
  await openPhotoSettings(page);
  await page.setInputFiles('#photo-file', { name: 'notes.png', mimeType: 'image/png', buffer: Buffer.from('these are not pixels') });
  await toast(page, 'The photo was not changed.');
  assert.match(await text(page, '#photo-status'), /could not be opened here/);
  assert.equal(await page.locator('#photo-pick').isDisabled(), false, 'Greg can try again');
  assert.equal(dev.gas.call({ action: 'config' }).config.photo, null);
  assert.equal(dev.gas.sheet('Photo'), null);
});

// --- Collection and editing on Greg's page ---

test('admin: Greg edits an unpaid order completely, and the customer gets the new invoice', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  await page.waitForSelector('.order');
  const c5 = card(page, 'SJ-0005');
  await c5.locator('[data-role="edit"]').click();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'e-name', 'the form opens ready to type');
  assert.equal(await page.inputValue('#e-qty'), '5');
  assert.equal(await page.inputValue('#e-price'), '40');
  assert.equal(await page.inputValue('#e-fee'), '30');
  assert.match(await c5.innerText(), /New total: R230/);
  assert.equal(await page.isChecked('#e-send'), true, 'emailing the new invoice is ticked');
  assert.match(await c5.innerText(), /Email the updated invoice to pieter@example\.com/);

  assert.equal(await page.inputValue('#e-fl_orange'), '3');
  assert.equal(await page.inputValue('#e-fl_cranberry'), '2');
  await page.fill('#e-qty', '6');
  // The flavours must still add up: Greg is told before anything is sent.
  await c5.locator('[data-role="edit-save"]').click();
  await page.waitForSelector('article.order[aria-label="Order SJ-0005"] .alert-bad');
  assert.match(await c5.locator('.alert-bad').innerText(), /flavours add up to 5 but the quantity is 6/);
  await page.fill('#e-fl_orange', '4');
  await page.fill('#e-price', '35');
  await page.check('#e-collect');
  assert.equal(await page.locator('#e-fee').isHidden(), true);
  assert.equal(await page.locator('#e-address').isHidden(), true);
  assert.match(await c5.innerText(), /New total: R210/);
  await page.fill('#e-notes', 'Collecting Saturday');

  const mailBefore = dev.gas.mail.length;
  await c5.locator('[data-role="edit-save"]').click();
  await toast(page, 'SJ-0005 updated. The new invoice was emailed to pieter@example.com.');
  const after = card(page, 'SJ-0005');
  assert.match(await after.innerText(), /6 x Running gel sachet at R35, collection/);
  assert.match(await after.innerText(), /R210/);
  assert.match(await after.innerText(), /The customer collects this order/);
  assert.match(await after.innerText(), /Edited Wed 28 Oct, 15:41/);
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-role')), 'edit');

  const row = serverStatus(dev, 'SJ-0005');
  assert.deepEqual([row.Qty, row['Unit price'], row['Delivery fee'], row.Total, row.Collect, row.Notes], [6, 35, 0, 210, 'yes', 'Collecting Saturday']);
  assert.deepEqual([row.Orange, row.Cranberry], [4, 2]);
  assert.match(await after.innerText(), /Flavours4 Orange, 2 Cranberry|Flavours\s*4 Orange, 2 Cranberry/);
  assert.equal(dev.gas.mail.length, mailBefore + 1);
  assert.match(dev.gas.mail[mailBefore].body, /6 x Running gel sachet @ R35 = R210\nFlavours: 4 Orange, 2 Cranberry\nCollection: free\nTotal due: R210/);

  // Once paid, the next step reads "Mark collected", and editing is no longer offered.
  await after.locator('[data-role="mark-paid"]').click();
  await after.getByRole('button', { name: 'Yes, mark paid' }).click();
  await toast(page, /SJ-0005 marked paid/);
  const paid = card(page, 'SJ-0005');
  assert.equal(await paid.locator('[data-role="mark-delivered"]').innerText(), 'Mark collected');
  assert.equal(await paid.locator('[data-role="edit"]').count(), 0);
  await paid.locator('[data-role="mark-delivered"]').click();
  await toast(page, 'SJ-0005 marked collected.');
  noErrors(errors);
});

test('admin: an edit can be cancelled, a mistake is explained, and unticking skips the email', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  await page.waitForSelector('.order');
  const c5 = card(page, 'SJ-0005');
  await c5.locator('[data-role="edit"]').click();
  await page.fill('#e-name', 'Somebody Else');
  await c5.locator('[data-role="edit-cancel"]').click();
  assert.match(await c5.innerText(), /Pieter van der Merwe/);
  assert.equal(serverStatus(dev, 'SJ-0005').Name, 'Pieter van der Merwe');

  await c5.locator('[data-role="edit"]').click();
  assert.equal(await page.inputValue('#e-name'), 'Pieter van der Merwe', 'a cancelled draft is not kept');
  await page.fill('#e-qty', '0');
  assert.match(await c5.innerText(), /Check the quantity and prices/);
  await c5.locator('[data-role="edit-save"]').click();
  await page.waitForSelector('article.order[aria-label="Order SJ-0005"] .alert-bad');
  assert.match(await c5.locator('.alert-bad').innerText(), /quantity/);
  assert.equal(await page.inputValue('#e-qty'), '0', 'what Greg typed is still there');
  assert.equal(serverStatus(dev, 'SJ-0005').Qty, 5);

  const mailBefore = dev.gas.mail.length;
  await page.fill('#e-qty', '7');
  await page.fill('#e-fl_orange', '5');
  await page.uncheck('#e-send');
  await c5.locator('[data-role="edit-save"]').click();
  await toast(page, 'SJ-0005 updated.');
  assert.equal(serverStatus(dev, 'SJ-0005').Qty, 7);
  assert.equal(dev.gas.mail.length, mailBefore, 'no email when unticked');
  noErrors(errors);
});

test('admin: an order paid on another phone while being edited is not overwritten', async (t) => {
  const { dev, page } = await openAdmin(t);
  await page.waitForSelector('.order');
  const c5 = card(page, 'SJ-0005');
  await c5.locator('[data-role="edit"]').click();
  await page.fill('#e-qty', '9');
  await page.fill('#e-fl_orange', '7');
  dev.gas.call({ action: 'setStatus', key: dev.key, invoice: 'SJ-0005', status: 'Paid' });
  await c5.locator('[data-role="edit-save"]').click();
  await toast(page, /SJ-0005 is Paid\. Only new requests and orders waiting for payment can be edited/);
  assert.equal(serverStatus(dev, 'SJ-0005').Qty, 5);
});

test('admin: a DM order can be a collection, with no delivery fee', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  await page.waitForSelector('.order');
  await page.click('.tab[data-tab="new"]');
  // Like the order page: only the two choices until Greg picks one.
  assert.equal(await page.locator('#n-rest').isHidden(), true);
  assert.equal(await text(page, '#n-choose-collect'), 'Collect\nFree · Sea Point');
  assert.equal(await text(page, '#n-choose-deliver'), 'Get delivered\nUsual fee R30');
  await page.click('#n-choose-collect');
  assert.equal(await text(page, '#n-chosen-text'), 'Collect from Sea Point');
  await page.fill('#n-name', 'Lerato Collect');
  assert.equal(await page.locator('#n-address-field').isHidden(), true);
  assert.equal(await page.locator('#n-fee-field').isHidden(), true);

  // Every time on the collection dates, with full ones marked. Greg may still book them.
  assert.equal(await page.inputValue('#n-collect-day'), '', 'no time yet');
  await page.selectOption('#n-collect-day', '2026-10-31');
  await page.click('#n-submit');
  assert.equal(await text(page, '#n-error'), 'Pick a time to collect, or set the day back to No time yet.');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'n-collect-hour');
  await page.selectOption('#n-collect-hour', '17:30');
  await page.click('#n-submit');
  assert.equal(await text(page, '#n-error'), 'Choose the flavours: at least 1 gel.');
  await page.click('#panel-new [aria-label="One more Cranberry"]');
  assert.match(await text(page, '#n-summary'), /Collection\s+Free/);
  assert.match(await text(page, '#n-summary'), /Total\s+R40/);
  await page.click('#n-submit');
  await page.waitForSelector('#new-result:not([hidden])');
  assert.match(await text(page, '#new-result .preview'), /Collection: free\nTotal due: R40/);
  assert.match(await text(page, '#new-result .preview'), /Collecting: Sat 31 Oct, 17:30, Sea Point/);
  const row = serverStatus(dev, 'SJ-0006');
  assert.equal(row.Collect, 'yes');
  assert.equal(row['Collect at'], '2026-10-31 17:30');
  assert.equal(row.Total, 40);

  await page.getByRole('button', { name: 'New order' }).last().click();
  assert.equal(await page.locator('#n-choose').isVisible(), true, 'the next order starts with the choice');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'n-choose-collect');
  await page.click('#n-choose-collect');
  assert.equal(await page.inputValue('#n-collect-day'), '');
  // The time just booked now shows as full.
  await page.selectOption('#n-collect-day', '2026-10-31');
  await page.waitForFunction(() => Array.from(document.querySelectorAll('#n-collect-hour option')).some((o) => o.textContent === '17:30 (full)'));
  noErrors(errors);
});

// --- Several orders at once ---

const pick = (page, invoice) => card(page, invoice).locator('[data-role="pick"]').check();

test('admin: Greg ticks orders and marks them paid together, after a check', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  await page.waitForSelector('.order');
  // Awaiting payment: SJ-0005 (R230, has an email) and SJ-0004 (R110, a DM order without one).
  assert.equal(await page.locator('.bulk-bar').count(), 0, 'no bar until something is ticked');
  await pick(page, 'SJ-0005');
  assert.equal(await text(page, '.bulk-count'), '1 order selected · R230');
  await page.check('#select-all');
  assert.equal(await text(page, '.bulk-count'), '2 orders selected · R340');
  assert.equal(await page.isChecked('[data-role="pick"] >> nth=1'), true);

  dev.gas.mail.length = 0;
  await page.click('[data-role="bulk-paid"]');
  assert.match(await text(page, '.bulk-bar'), /Mark 2 orders paid \(R340\)\? 1 customer with an email gets the paid invoice\./);
  assert.match(await text(page, '.bulk-bar'), /1 email to send\. \d+ left today\./);
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-role')), 'bulk-confirm');

  // Back changes nothing.
  await page.click('[data-role="bulk-back"]');
  assert.equal(serverStatus(dev, 'SJ-0005').Status, 'Awaiting payment');
  await page.click('[data-role="bulk-paid"]');
  await page.click('[data-role="bulk-confirm"]');
  await toast(page, '2 orders marked paid. 1 paid invoice emailed.');
  assert.equal(serverStatus(dev, 'SJ-0004').Status, 'Paid');
  assert.equal(serverStatus(dev, 'SJ-0005').Status, 'Paid');
  assert.equal(dev.gas.mail.filter((m) => /\(paid\)/.test(m.subject)).length, 1);
  assert.equal(await page.locator('.bulk-bar').count(), 0, 'the ticks are cleared');
  assert.match(await text(page, '.empty'), /Nothing is waiting for payment/);
  noErrors(errors);
});

test('admin: orders a bulk action cannot change stay ticked with the reason', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  await page.waitForSelector('.order');
  await page.check('#select-all');
  await page.click('[data-role="bulk-cancel"]');
  assert.match(await text(page, '.bulk-bar'), /Cancel 2 orders \(R340\)\?/);
  // Meanwhile SJ-0005 is cancelled on another phone and reopened... then delivered is impossible:
  // simplest real case: it was already marked paid and then delivered elsewhere.
  dev.gas.call({ action: 'setStatus', key: dev.key, invoice: 'SJ-0005', status: 'Paid' });
  dev.gas.call({ action: 'setStatus', key: dev.key, invoice: 'SJ-0005', status: 'Delivered' });
  await page.click('[data-role="bulk-confirm"]');
  await toast(page, '1 order cancelled. 1 order could not be changed.');
  assert.equal(serverStatus(dev, 'SJ-0004').Status, 'Cancelled');
  assert.match(await text(page, '.bulk-bar'), /These were not changed and are still ticked:\s*SJ-0005: An order that is Delivered cannot be changed to Cancelled\./);
  await page.click('[data-role="bulk-clear"]');
  assert.equal(await page.locator('.bulk-bar').count(), 0);
  noErrors(errors);
});

test('admin: Greg emails his own message to ticked customers', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  await page.waitForSelector('.order');
  await page.check('#select-all');
  await page.click('[data-role="bulk-message"]');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'bulk-message');
  assert.match(await text(page, '.bulk-bar'), /Email your own message to 1 customer\. .* 1 selected order with no email address is left out\./);
  assert.equal(await page.inputValue('#bulk-subject'), 'Supa Juice update');
  await page.click('[data-role="bulk-confirm"]');
  assert.match(await text(page, '.bulk-bar'), /Write the message to send\./);
  await page.fill('#bulk-subject', 'Deliveries tomorrow');
  await page.fill('#bulk-message', 'Deliveries are a day late this week.\nSorry!');
  dev.gas.mail.length = 0;
  await page.click('[data-role="bulk-confirm"]');
  await toast(page, '1 customer sent your message.');
  assert.equal(dev.gas.mail.length, 1);
  assert.equal(dev.gas.mail[0].to, 'pieter@example.com');
  assert.equal(dev.gas.mail[0].subject, 'Deliveries tomorrow');
  assert.match(dev.gas.mail[0].body, /^Hi Pieter van der Merwe,\n\nDeliveries are a day late this week\.\nSorry!/);
  assert.equal(serverStatus(dev, 'SJ-0005').Status, 'Awaiting payment', 'a message changes nothing');
  noErrors(errors);
});

test('admin: with few emails left Greg is warned, and a bulk action that needs more is held back', async (t) => {
  const { dev, page } = await open(t);
  dev.gas.call({ action: 'order', name: 'Extra', email: 'extra@example.com', address: '1 Long St', qty: 1, notes: '', website: '', requestId: 'extra_0000001', expectedTotal: 70 });
  dev.gas.mailQuota.left = 1;
  await page.goto(dev.adminUrl());
  await page.waitForSelector('.order');
  assert.match(await text(page, '#panel-orders .alert-wait'), /Only 1 email can be sent today/);
  await page.check('#select-all');
  await page.click('[data-role="bulk-paid"]');
  assert.match(await text(page, '.bulk-bar'), /This sends 2 emails, but only 1 can be sent today\./);
  assert.equal(await page.locator('[data-role="bulk-confirm"]').isDisabled(), true);
});

test('admin: a hand-over list of ticked paid orders is copied for a driver', async (t) => {
  const { page, errors } = await openAdmin(t, { collections: true });
  await page.waitForSelector('.order');
  await chip(page, 'paid');
  await page.check('#select-all');
  assert.equal(await text(page, '[data-role="bulk-delivered"]'), 'Mark delivered or collected');
  await page.click('[data-role="bulk-copy"]');
  await toast(page, 'Hand-over list copied: 2 orders.');
  assert.equal(await clipboard(page), [
    'SUPA JUICE: 2 orders to hand over',
    '',
    '1. Liam Peters (SJ-0003)',
    '   1 x Running gel sachet: 1 Cranberry',
    '   Deliver to: 3 Kloof Nek Rd, Tamboerskloof',
    '   Contact: 082 555 0147',
    '   Note: Leave with the guard',
    '',
    '2. Jess Adams (SJ-0007)',
    '   2 x Running gel sachet: 1 Orange, 1 Cranberry',
    '   Collecting: Thu 29 Oct, 18:00',
    '   Contact: @jessruns'
  ].join('\n'));
  noErrors(errors);
});

test('admin: search finds orders by name, invoice, phone or email across every section', async (t) => {
  const { page, errors } = await openAdmin(t);
  await page.waitForSelector('.order');
  await page.fill('#order-search', 'thandi');
  assert.equal(await text(page, '.list-total'), '1 order matches “thandi”.'.replace('matches', 'match'));
  assert.equal(await page.locator('article.order').count(), 1);
  assert.equal(await page.locator('[data-role="pick"]').count(), 0, 'no ticking across sections');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'order-search', 'typing carries on');
  await page.fill('#order-search', '071 987');
  assert.equal(await page.locator('article.order[aria-label="Order SJ-0005"]').count(), 1, 'phone digits match with spaces');
  await page.fill('#order-search', 'sj-0002');
  assert.equal(await page.locator('article.order[aria-label="Order SJ-0002"]').count(), 1, 'a cancelled order is found too');
  await page.fill('#order-search', 'nobody here');
  assert.match(await text(page, '.empty'), /No orders match/);
  await page.click('[data-role="clear-search"]');
  assert.equal(await page.inputValue('#order-search'), '');
  assert.equal(await page.locator('article.order').count(), 2, 'back to Awaiting payment');
  noErrors(errors);
});

test('admin: the Collections view lists collections still to hand over, by day and time', async (t) => {
  const { dev, page, errors } = await open(t, { collections: true });
  await page.clock.setFixedTime(new Date('2026-10-28T15:41:00+02:00'));
  dev.gas.call({ action: 'create', key: dev.key, name: 'Later Pal', qty: 1, collect: true, collectAt: '2026-10-30 09:00', requestId: 'later_000001' });
  dev.gas.call({ action: 'create', key: dev.key, name: 'Open Time', qty: 1, collect: true, requestId: 'open_0000001' });
  await page.goto(dev.adminUrl());
  await page.waitForSelector('.order');
  assert.equal(await text(page, '[data-role="chip-collections"] .chip-count'), '4');
  await chip(page, 'collections');
  assert.equal(await text(page, '.list-total'), '4 collections to hand over.');
  assert.deepEqual(await page.locator('.collect-day').allInnerTexts(), ['Tomorrow, Thu 29 Oct', 'Fri 30 Oct', 'No time yet']);
  assert.deepEqual(await page.locator('article.order').evaluateAll((ns) => ns.map((n) => n.getAttribute('aria-label'))),
    ['Order SJ-0006', 'Order SJ-0007', 'Order SJ-0008', 'Order SJ-0009'], 'by time, the open one last');
  assert.equal(await page.locator('[data-role="pick"]').count(), 0);
  // Marked collected, it leaves the list.
  await card(page, 'SJ-0007').locator('[data-role="mark-delivered"]').click();
  await toast(page, 'SJ-0007 marked collected.');
  assert.equal(await page.locator('article.order').count(), 3);
  noErrors(errors);
});

// --- Collection times ---

test('admin: collection orders show their time, and a paid one can be moved with a new invite emailed', async (t) => {
  const { dev, page, errors } = await openAdmin(t, { collections: true });
  await page.waitForSelector('.order');
  assert.match(await card(page, 'SJ-0006').innerText(), /Collect\s*Thu 29 Oct, 17:00/);
  await chip(page, 'paid');
  const c7 = card(page, 'SJ-0007');
  assert.match(await c7.innerText(), /Collect\s*Thu 29 Oct, 18:00/);
  dev.gas.mail.length = 0;

  await more(page, 'SJ-0007', 'Change collection time');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'move-date');
  assert.equal(await page.inputValue('#move-date'), '2026-10-29');
  assert.equal(await page.inputValue('#move-time'), '18:00');
  assert.match(await c7.innerText(), /Jess Adams is emailed an updated calendar invite/);

  await page.fill('#move-date', '');
  await c7.locator('[data-role="move-save"]').click();
  assert.match(await c7.innerText(), /Pick a date and a time\./);
  assert.equal(dev.gas.mail.length, 0, 'nothing sent');

  await page.fill('#move-date', '2026-10-30');
  await page.fill('#move-time', '17:30');
  await c7.locator('[data-role="move-save"]').click();
  await toast(page, 'SJ-0007 moved to Fri 30 Oct, 17:30. Jess Adams was emailed the new invite.');
  assert.equal(serverStatus(dev, 'SJ-0007')['Collect at'], '2026-10-30 17:30');
  assert.equal(dev.gas.mail.length, 1);
  assert.equal(dev.gas.mail[0].subject, 'Supa Juice new collection time: SJ-0007');
  assert.match(await c7.innerText(), /Collect\s*Fri 30 Oct, 17:30/);

  // Keep time closes the form without a change.
  await more(page, 'SJ-0007', 'Change collection time');
  await c7.locator('[data-role="back"]').click();
  assert.equal(await page.locator('#move-date').count(), 0);
  noErrors(errors);
});

test('admin: the edit form changes the collection time, and Greg can pick any time', async (t) => {
  const { dev, page, errors } = await openAdmin(t, { collections: true });
  await page.waitForSelector('.order');
  const c6 = card(page, 'SJ-0006');
  await c6.locator('[data-role="edit"]').click();
  assert.equal(await page.inputValue('#edit-collect-date'), '2026-10-29');
  assert.equal(await page.inputValue('#edit-collect-time'), '17:00');

  await page.fill('#edit-collect-time', '');
  await c6.locator('[data-role="edit-save"]').click();
  assert.match(await c6.innerText(), /Pick both a date and a time to collect, or leave both empty/);

  await page.fill('#edit-collect-time', '19:15');
  await c6.locator('[data-role="edit-save"]').click();
  await toast(page, /^SJ-0006 updated/);
  assert.equal(serverStatus(dev, 'SJ-0006')['Collect at'], '2026-10-29 19:15', 'outside the hours customers see');
  assert.match(await c6.innerText(), /Collect\s*Thu 29 Oct, 19:15/);

  // Unticking collection hides the time, and the saved order has none.
  await c6.locator('[data-role="edit"]').click();
  await page.uncheck('#e-collect');
  assert.equal(await page.locator('#edit-collect-date').isVisible(), false);
  await page.fill('#e-address', '1 Long St');
  await c6.locator('[data-role="edit-save"]').click();
  await toast(page, /^SJ-0006 updated/);
  assert.equal(serverStatus(dev, 'SJ-0006')['Collect at'], '');
  noErrors(errors);
});

// Dates are tapped on the calendar: the tick box itself is hidden inside its square.
const dateBox = (page, date) => page.locator('button.cal-day[data-date="' + date + '"]');
const datesOn = (page) => page.locator('.cal-day--on').evaluateAll((ns) => ns.map((n) => n.getAttribute('data-date')));

test('admin: each collection date gets its own From-To times in Settings, and the order page follows them', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  await page.waitForSelector('.order');
  await openSettings(page);

  // A calendar of the next 30 days, Monday first: 29 Oct is a Thursday, so three blanks come first.
  assert.equal(await page.locator('.cal-day').count(), 30);
  assert.equal(await page.locator('.cal-blank').count(), 3);
  assert.equal(await dateBox(page, '2026-10-29').innerText(), 'Oct\n29');
  assert.equal(await dateBox(page, '2026-11-01').innerText(), 'Nov\n1');
  assert.equal((await datesOn(page)).length, 26, 'Monday to Saturday until Greg picks');
  assert.equal(await dateBox(page, '2026-10-29').getAttribute('aria-label'), 'Thu 29 Oct, 17:00 to 19:00');
  assert.equal(await dateBox(page, '2026-11-01').getAttribute('aria-label'), 'Sun 1 Nov, no times');

  // The first date's times are open below the calendar: the usual times.
  assert.equal(await text(page, '#times-title'), 'Times on Thu 29 Oct');
  assert.match(await text(page, '#times-editor'), /Your usual times/);
  assert.equal(await page.inputValue('#range-from-0'), '17:00');
  assert.equal(await page.inputValue('#range-to-0'), '19:00');
  assert.equal(await text(page, '#times-preview'), 'Customers can pick 17:00, 17:30, 18:00, 18:30.');

  // Nothing at all is refused: collection is always on.
  await page.getByRole('button', { name: 'Clear all' }).click();
  assert.deepEqual(await datesOn(page), []);
  await page.click('#settings-save');
  await page.waitForSelector('#settings-error:not([hidden])');
  assert.equal(await text(page, '#settings-error'), 'Pick at least one collection date and time.');

  // Sunday 1 Nov: a morning time and an evening time, an hour each.
  await page.selectOption('#s-collection_slot_minutes', '60');
  await page.fill('#s-collection_per_slot', '2');
  await dateBox(page, '2026-11-01').click();
  assert.equal(await dateBox(page, '2026-11-01').getAttribute('aria-pressed'), 'true');
  assert.equal(await text(page, '#times-title'), 'Times on Sun 1 Nov');
  await page.click('#range-add');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'range-from-0', 'the new time is ready to change');
  await page.fill('#range-from-0', '07:00');
  await page.fill('#range-to-0', '09:00');
  await page.click('#range-add');
  assert.equal(await page.inputValue('#range-from-1'), '09:00', 'the next time starts where the last ends');
  await page.fill('#range-from-1', '17:00');
  await page.fill('#range-to-1', '18:00');
  assert.equal(await text(page, '#times-preview'), 'Customers can pick 07:00, 08:00, 17:00.');
  assert.equal(await dateBox(page, '2026-11-01').getAttribute('aria-label'), 'Sun 1 Nov, 07:00 to 09:00, 17:00 to 18:00');
  assert.deepEqual(await datesOn(page), ['2026-11-01']);

  // Use the same times on Sunday 8 Nov, then make 8 Nov different.
  await dateBox(page, '2026-11-08').click();
  await page.click('#range-add');
  await page.getByRole('button', { name: 'Use on all dates with times' }).click();
  await dateBox(page, '2026-11-01').click();
  assert.equal(await page.locator('.range-row').count(), 1, 'copied from 8 Nov');
  await page.fill('#range-from-0', '07:00');
  await page.fill('#range-to-0', '09:00');
  await page.click('#range-add');
  await page.fill('#range-from-1', '17:00');
  await page.fill('#range-to-1', '18:00');
  await dateBox(page, '2026-11-08').click();
  await page.fill('#range-from-0', '09:00');
  await page.fill('#range-to-0', '10:00');
  await page.click('#range-add');
  await page.locator('[data-role="range-remove"]').nth(1).click();
  assert.equal(await page.locator('.range-row').count(), 1, 'removed again');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'range-add');

  await page.click('#settings-save');
  await toast(page, 'Settings saved.');
  const saved = dev.gas.call({ action: 'getSettings', key: dev.key }).values;
  assert.deepEqual(
    [saved.collection_dates, saved.collection_hours, saved.collection_slot_minutes, saved.collection_per_slot],
    ['2026-11-01 07:00-09:00 17:00-18:00,2026-11-08 09:00-10:00', '17:00-19:00', '60', '2']);
  assert.deepEqual(await datesOn(page), ['2026-11-01', '2026-11-08'], 'shown the way it was saved');

  // A time that ends before it starts is explained.
  await dateBox(page, '2026-11-08').click();
  await page.fill('#range-to-0', '08:00');
  await page.click('#settings-save');
  await page.waitForSelector('#settings-error:not([hidden])');
  assert.match(await text(page, '#settings-error'), /each ending after it starts/);
  await page.fill('#range-to-0', '10:00');
  await page.click('#settings-save');
  await toast(page, 'Settings saved.');

  // With only two dates left, the Orders tab says when they run out.
  await page.click('.tab[data-tab="orders"]');
  assert.match(await text(page, '#panel-orders .alert'), /Collection dates run out after 8 Nov 2026\. Tick more dates in Settings\./);

  const customer = await page.context().newPage();
  await customer.goto(kioskUrl(dev));
  await choose(customer, 'collect');
  assert.deepEqual(await customer.locator('#collect-day option').allInnerTexts(), ['Choose a day', 'Sun 1 Nov', 'Sun 8 Nov']);
  await customer.selectOption('#collect-day', '2026-11-01');
  assert.deepEqual(await customer.locator('#collect-hour option').allInnerTexts(), ['Choose a time', '07:00', '08:00', '17:00']);
  await customer.selectOption('#collect-day', '2026-11-08');
  assert.deepEqual(await customer.locator('#collect-hour option').allInnerTexts(), ['Choose a time', '09:00']);
  noErrors(errors);
});

test('admin: the photo preview loads when the section opens, and says so when it cannot', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  const tiny = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  dev.gas.call({ action: 'setPhoto', key: dev.key, type: 'image/png', data: tiny, width: 300, height: 200, alt: 'Gels' });
  await page.reload();
  await page.waitForSelector('.order');

  // The photo cannot be fetched at first. Once the connection is back, Try again works.
  let fail = true;
  let fetches = 0;
  await page.route('**/exec', async (route) => {
    if (route.request().method() === 'POST' && route.request().postData().includes('"action":"photo"')) fetches++;
    if (fail && route.request().method() === 'POST' && route.request().postData().includes('"action":"photo"')) {
      await route.abort('failed');
      return;
    }
    await route.continue();
  });
  await page.click('.tab[data-tab="settings"]');
  await page.waitForSelector('#settings-form');
  assert.equal(fetches, 0, 'nothing is downloaded while the photo section is folded');
  await page.click('#group-photo > summary');
  await page.waitForFunction(() => /The preview could not load/.test((document.querySelector('#photo-section .photo-note') || {}).textContent || ''));
  assert.equal(fetches, 1, 'one fetch when the section opens');
  assert.equal(await page.locator('#photo-section figure').getAttribute('style'), 'aspect-ratio: 300 / 200', 'the space is kept');
  fail = false;
  await page.click('[data-role="photo-retry"]');
  await page.waitForSelector('#photo-preview');
  assert.match(await page.getAttribute('#photo-preview', 'src'), /^data:image\/png;base64,/);
  assert.equal(await page.getAttribute('#photo-preview', 'alt'), 'Gels');
  noErrors(errors.filter((e) => !/Failed to load resource/.test(e)));
});

// --- New requests ---

test('admin: Greg sets the delivery fee on a request and accepts it, and the customer gets the invoice', async (t) => {
  const { dev, page, errors } = await openAdmin(t, { quote: true });
  await page.waitForSelector('.order');
  // The page opens on what needs Greg first.
  assert.equal(await page.getAttribute('[data-role="chip-requests"]', 'aria-pressed'), 'true');
  assert.match(await text(page, '.list-head .list-total'), /1 new request to set a delivery fee for and accept/);
  const c6 = card(page, 'SJ-0006');
  assert.match(await c6.innerText(), /4 x Running gel sachet at R40, delivery fee to be set/);
  assert.match(await c6.innerText(), /5 Ou Kaapse Weg, Noordhoek/);
  assert.equal(await c6.locator('[data-role="mark-paid"]').count(), 0);
  assert.equal(await c6.locator('[data-role="copy"]').count(), 0, 'no invoice to copy yet');
  assert.equal(await page.inputValue('#fee-SJ-0006'), '30', 'the usual fee is the starting point');
  assert.match(await c6.innerText(), /Total with delivery: R190/);

  await page.fill('#fee-SJ-0006', '65');
  assert.match(await c6.innerText(), /Total with delivery: R225/);
  const mailBefore = dev.gas.mail.length;
  await c6.locator('[data-role="accept"]').click();
  await toast(page, 'SJ-0006 accepted. The invoice was emailed to megan@example.com.');

  // It now waits for payment, with its invoice ready to copy.
  assert.equal(await page.getAttribute('[data-role="chip-awaiting"]', 'aria-pressed'), 'true');
  const accepted = card(page, 'SJ-0006');
  assert.match(await accepted.innerText(), /delivery R65/);
  assert.match(await accepted.innerText(), /R225/);
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('data-role')), 'copy');
  const row = serverStatus(dev, 'SJ-0006');
  assert.deepEqual([row.Status, row['Delivery fee'], row.Total], ['Awaiting payment', 65, 225]);
  const mail = dev.gas.mail[mailBefore];
  assert.equal(mail.to, 'megan@example.com');
  assert.match(mail.body, /Delivery: R65\nTotal due: R225/);
  assert.equal(await page.locator('[data-role="chip-requests"] .chip-count').innerText(), '0');
  noErrors(errors);
});

test('admin: accepting needs a fee, and a request can be edited first', async (t) => {
  const { dev, page, errors } = await openAdmin(t, { quote: true });
  await page.waitForSelector('.order');
  const c6 = card(page, 'SJ-0006');
  await page.fill('#fee-SJ-0006', '');
  assert.match(await c6.innerText(), /Enter the delivery fee for this address/);
  await c6.locator('[data-role="accept"]').click();
  await toast(page, 'Enter the delivery fee first.');
  assert.equal(serverStatus(dev, 'SJ-0006').Status, 'New request');

  await c6.locator('[data-role="edit"]').click();
  assert.equal(await page.locator('#e-fee').isHidden(), true, 'the fee is set when accepting');
  assert.equal(await page.locator('#e-send').isHidden(), true, 'no invoice is sent for a request');
  await page.fill('#e-qty', '6');
  assert.match(await c6.innerText(), /Total before delivery: R240/);
  await c6.locator('[data-role="edit-save"]').click();
  await toast(page, 'SJ-0006 updated.');
  assert.equal(serverStatus(dev, 'SJ-0006').Status, 'New request');
  assert.equal(serverStatus(dev, 'SJ-0006').Qty, 6);
  assert.match(await card(page, 'SJ-0006').innerText(), /Total with delivery|Enter the delivery fee/);
  noErrors(errors);
});

test('admin: declining a request cancels it and emails the customer the reason', async (t) => {
  const { dev, page, errors } = await openAdmin(t, { quote: true });
  await page.waitForSelector('.order');
  await more(page, 'SJ-0006', 'Decline');
  const c6 = card(page, 'SJ-0006');
  assert.match(await c6.innerText(), /Decline SJ-0006 for Megan Fourie\? The order is cancelled\./);
  assert.match(await c6.innerText(), /Reason \(optional, emailed to megan@example\.com\)/);
  await page.fill('#decline-reason', 'Noordhoek is outside our delivery area for now. You are welcome to collect in Sea Point.');
  const mailBefore = dev.gas.mail.length;
  await c6.getByRole('button', { name: 'Yes, decline' }).click();
  await toast(page, 'SJ-0006 declined. The customer was emailed.');
  assert.equal(serverStatus(dev, 'SJ-0006').Status, 'Cancelled');
  assert.match(dev.gas.mail[mailBefore].body, /Noordhoek is outside our delivery area/);
  assert.equal(await page.locator('[data-role="chip-cancelled"] .chip-count').innerText(), '2');
  noErrors(errors);
});

test('admin: a DM order can have its own delivery fee', async (t) => {
  const { dev, page, errors } = await openAdmin(t, { quote: true });
  await page.waitForSelector('.order');
  await openNew(page);
  assert.equal(await page.inputValue('#n-fee'), '30');
  await page.fill('#n-name', 'Far Away Friend');
  await page.fill('#n-fee', '80');
  assert.match(await text(page, '#n-summary'), /Delivery\s+R80/);
  assert.match(await text(page, '#n-summary'), /Total\s+R120/);
  await page.click('#n-choose-change');
  await page.click('#n-choose-collect');
  assert.equal(await page.locator('#n-fee-field').isHidden(), true);
  await page.click('#n-choose-change');
  await page.click('#n-choose-deliver');
  assert.equal(await page.inputValue('#n-name'), 'Far Away Friend', 'what was typed stays');
  await page.click('#n-submit');
  await page.waitForSelector('#new-result:not([hidden])');
  const row = serverStatus(dev, 'SJ-0007');
  assert.deepEqual([row.Status, row['Delivery fee'], row.Total], ['Awaiting payment', 80, 120]);
  await page.getByRole('button', { name: 'New order' }).last().click();
  assert.equal(await page.inputValue('#n-fee'), '30', 'the next order starts at the usual fee');
  noErrors(errors);
});

test('admin: unticking "Confirm the delivery fee" charges the fee straight away again', async (t) => {
  const { dev, page, errors } = await openAdmin(t, { quote: true });
  await page.waitForSelector('.order');
  await openSettings(page);
  await page.waitForSelector('#settings-form');
  assert.equal(await page.isChecked('#s-delivery_quote'), true);
  await page.uncheck('#s-delivery_quote');
  await page.click('#settings-save');
  await toast(page, 'Settings saved.');
  assert.equal(dev.gas.call({ action: 'config' }).config.quote, false);
  assert.equal(await page.isChecked('#s-delivery_quote'), false);

  const customer = await page.context().newPage();
  await customer.goto(kioskUrl(dev));
  await toCheckout(customer, { orange: 1 });
  assert.equal(await customer.locator('#choose-deliver-sub').innerText(), 'R30');
  await choose(customer, 'deliver');
  assert.equal(await customer.locator('#submit').innerText(), 'Place order for R70');
  noErrors(errors);
});

test('admin: a DM order needs a name, and a double tap makes one order', async (t) => {
  const { dev, page } = await openAdmin(t, { latency: 400 });
  await page.waitForSelector('.order');
  await openNew(page);
  const before = orderRows(dev).length;
  await page.click('#n-submit');
  assert.equal(await text(page, '#n-error'), 'Enter the name of the customer.');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'n-name');
  assert.equal(orderRows(dev).length, before);

  await page.fill('#n-name', 'Double Tap');
  await page.dblclick('#n-submit');
  await page.waitForSelector('#new-result:not([hidden])');
  assert.equal(orderRows(dev).length, before + 1);
});

test('admin: a dropped connection while creating a DM order does not create it twice', async (t) => {
  const { dev, page } = await openAdmin(t);
  await page.waitForSelector('.order');
  await openNew(page);
  await page.fill('#n-name', 'Retry Person');
  const before = orderRows(dev).length;

  let dropped = false;
  await page.route('**/exec', async (route) => {
    if (!dropped && route.request().method() === 'POST' && route.request().postData().includes('"action":"create"')) {
      dropped = true;
      await route.fetch();
      await route.abort('failed');
      return;
    }
    await route.continue();
  });
  await page.click('#n-submit');
  await page.waitForSelector('#n-error:not([hidden])');
  assert.match(await text(page, '#n-error'), /Could not reach the order service.*Your details are still here/);
  assert.equal(orderRows(dev).length, before + 1);

  await page.click('#n-submit');
  await page.waitForSelector('#new-result:not([hidden])');
  assert.equal(orderRows(dev).length, before + 1, 'the retry returned the same order');
});

// --- Settings ---

test('admin: settings show the current values and the order page link', async (t) => {
  const { dev, page } = await openAdmin(t);
  await openSettings(page);
  await page.waitForSelector('#settings-form');
  const values = await page.evaluate(() => {
    const out = {};
    document.querySelectorAll('#settings-form [name]').forEach((n) => { out[n.name] = n.value; });
    return out;
  });
  assert.deepEqual(values, {
    price: '40', delivery_fee: '30', delivery_quote: 'on',
    locker_fees: '', free_delivery_from: '0', min_quantity: '1', max_quantity: '20',
    courier_from: '', courier_extra: '0',
    collection_note: 'Sea Point', collection_address: '', collection_slot_minutes: '30', collection_per_slot: '1', collection_reminders: 'on',
    bank_name: 'Test Bank', account_holder: 'G Bolus', account_number: '0012345678', branch_code: '250655',
    account_type: 'Cheque', payment_note: 'We will confirm once your payment reflects in our account, then deliver.',
    brand_name: 'Supa Juice', product_name: 'Running gel sachet', currency_symbol: 'R', invoice_prefix: 'SJ',
    alert_email: 'greg@example.com',
    pudo_shipping: 'on', pudo_collection_box: 'on', sachet_grams: '130', sub_plans: '10 22, 15 21, 25 20, 40 19',
    pudo_xs_holds: '12', pudo_xs_box: '6', pudo_xs_locker: '49', pudo_xs_door: '83.94',
    pudo_s_holds: '24', pudo_s_box: '15', pudo_s_locker: '59', pudo_s_door: '83.94',
    pudo_m_holds: '72', pudo_m_box: '18', pudo_m_locker: '69', pudo_m_door: '115.81'
  });
  assert.equal(await page.locator('[name=pudo_shipping]').isChecked(), false, 'Pudo is off in this sample shop');
  // Collection dates are a calendar and the hours are two times.
  const dates = await datesOn(page);
  assert.equal(dates.length, 26);
  assert.equal(dates[0], '2026-10-29');
  assert.equal(await page.inputValue('#s-collection_hours-from'), '17:00');
  assert.equal(await page.inputValue('#s-collection_hours-until'), '19:00');
  assert.equal(await text(page, '.pay-value'), dev.siteUrl + '/');
  await page.locator('.pay-row').getByRole('button', { name: 'Copy' }).click();
  assert.equal(await clipboard(page), dev.siteUrl + '/');
});

test('admin: saving settings changes what customers see and what the invoices say', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  await openSettings(page);
  await page.waitForSelector('#settings-form');
  await page.fill('#s-price', '45');
  await page.fill('#s-delivery_fee', '0');
  await page.fill('#s-brand_name', 'Supa Juice Co');
  await page.fill('#s-invoice_prefix', 'gel');
  await page.click('#settings-save');
  await toast(page, 'Settings saved.');
  assert.equal(await page.inputValue('#s-invoice_prefix'), 'GEL', 'shown the way it was saved');
  assert.equal(await text(page, '#brand'), 'Supa Juice Co');

  // The service has the new values.
  const saved = dev.gas.rows('Settings');
  const val = (k) => saved.find((r) => r.Key === k).Value;
  assert.equal(val('price'), '45');
  assert.equal(val('delivery_fee'), '0');
  assert.equal(val('invoice_prefix'), 'GEL');

  // The DM form uses them.
  await openNew(page);
  assert.match(await text(page, '.flavours-item'), /R45 each/);
  await page.fill('#n-name', 'New Price');
  await page.click('#n-submit');
  await page.waitForSelector('#new-result:not([hidden])');
  assert.equal(await text(page, '#created-title'), 'GEL-0006 created');
  assert.match(await text(page, '#new-result .preview'), /Delivery: free\nTotal due: R45/);

  // So does the customer page.
  const customer = await page.context().newPage();
  await customer.goto(dev.siteUrl + '/');
  await customer.waitForSelector('#order-form:not([hidden])');
  assert.equal(await customer.locator('#brand').textContent(), 'Supa Juice Co');
  assert.equal(await page.locator('#s-delivery_area').count(), 0, 'there is no area for Maps any more');
  await toCheckout(customer, { orange: 1 });
  await choose(customer, 'deliver');
  assert.equal(await customer.locator('#submit').innerText(), 'Place order for R45');
  noErrors(errors);
});

test('admin: settings that make no sense are refused with a reason, and nothing is saved', async (t) => {
  const { dev, page } = await openAdmin(t);
  await openSettings(page);
  await page.waitForSelector('#settings-form');

  await page.fill('#s-price', 'abc');
  await page.click('#settings-save');
  await page.waitForSelector('#settings-error:not([hidden])');
  assert.equal(await text(page, '#settings-error'), 'Price must be a number, for example 40.');
  assert.equal(await page.locator('#settings-save').isDisabled(), false);

  await page.fill('#s-price', '40');
  await page.fill('#s-alert_email', 'not-an-email');
  await page.click('#settings-save');
  await page.waitForFunction(() => /email address/.test(document.getElementById('settings-error').textContent));

  await page.fill('#s-alert_email', 'greg@example.com');
  await page.fill('#s-max_quantity', '0');
  await page.click('#settings-save');
  await page.waitForFunction(() => /whole number/.test(document.getElementById('settings-error').textContent));

  assert.equal(dev.gas.rows('Settings').find((r) => r.Key === 'price').Value, '40');
});

test('admin: before the shop is set up Greg is told, and filling in the details opens the order page', async (t) => {
  const { dev, page } = await openAdmin(t, { mode: 'empty' });
  await page.waitForSelector('.alert-wait');
  assert.match(await text(page, '#panel-orders .alert-wait'), /closed until you add the price and your bank details/);

  await openNew(page);
  assert.match(await text(page, '#new-warning'), /Add the price and your bank details in Settings before you create orders/);
  await page.fill('#n-name', 'Too Early');
  await page.click('#n-submit');
  await page.waitForSelector('#n-error:not([hidden])');
  assert.match(await text(page, '#n-error'), /Add the price and your bank details in Settings first/);

  await page.getByRole('button', { name: 'Open settings' }).click();
  await page.waitForSelector('#settings-form');
  await page.fill('#s-price', '40');
  await page.fill('#s-bank_name', 'Test Bank');
  await page.fill('#s-account_holder', 'G Bolus');
  await page.fill('#s-account_number', '0012345678');
  await page.click('#settings-save');
  await toast(page, 'Settings saved. Your order page is open.');
  assert.equal(await page.locator('.alert-wait').count(), 0);

  const customer = await page.context().newPage();
  await customer.goto(dev.siteUrl + '/');
  await customer.waitForSelector('#order-form:not([hidden])');
});

// Some in-app browsers refuse to let a page use browser storage at all.
const NO_STORAGE = () => {
  Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } });
};

test('storage blocked: the order page still takes an order', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready', init: NO_STORAGE });
  await fillKiosk(page);
  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(await text(page, '#bib .bib-number'), 'SJ-0001');
  assert.equal(orderRows(dev).length, 1);
  noErrors(errors);
});

test('storage blocked: Greg can still sign in with his link and work through the orders', async (t) => {
  const { page, errors } = await openAdmin(t, { init: NO_STORAGE });
  await page.waitForSelector('.order');
  await card(page, 'SJ-0005').locator('[data-role="mark-paid"]').click();
  await card(page, 'SJ-0005').getByRole('button', { name: 'Yes, mark paid' }).click();
  await toast(page, 'SJ-0005 marked paid. The paid invoice was emailed to pieter@example.com.');
  noErrors(errors);
});

// ---------------------------------------------------------------------------
// Looks and accessibility
// ---------------------------------------------------------------------------

// Walks every visible piece of text and checks its contrast against the colour behind it.
function contrastFailures() {
  function parse(c) {
    const m = /rgba?\(([^)]+)\)/.exec(c);
    if (!m) return null;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  }
  function over(top, bottom) {
    return {
      r: top.r * top.a + bottom.r * (1 - top.a),
      g: top.g * top.a + bottom.g * (1 - top.a),
      b: top.b * top.a + bottom.b * (1 - top.a),
      a: 1
    };
  }
  function lum(c) {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  }
  function ratio(a, b) {
    const l1 = lum(a);
    const l2 = lum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }
  function backgroundOf(node) {
    const chain = [];
    for (let n = node; n; n = n.parentElement) chain.unshift(n);
    let bg = { r: 255, g: 255, b: 255, a: 1 };
    chain.forEach((n) => {
      const c = parse(getComputedStyle(n).backgroundColor);
      if (c && c.a > 0) bg = over(c, bg);
    });
    return bg;
  }
  function opacityOf(node) {
    let o = 1;
    for (let n = node; n; n = n.parentElement) o *= parseFloat(getComputedStyle(n).opacity);
    return o;
  }
  const out = [];
  document.querySelectorAll('body *').forEach((node) => {
    if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'OPTION'].indexOf(node.tagName) !== -1) return;
    const cs = getComputedStyle(node);
    if (cs.visibility === 'hidden' || cs.display === 'none') return;
    if (node.closest('[hidden], .hp, .sr-only') || !node.getClientRects().length) return;
    if (node.disabled || node.closest('button:disabled')) return; // inactive controls are exempt
    const hasText = Array.prototype.some.call(node.childNodes, (c) => c.nodeType === 3 && c.textContent.trim());
    const isField = (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA') && node.value;
    if (!hasText && !isField) return;
    const bg = backgroundOf(node);
    const fg0 = parse(cs.color);
    const fg = over({ r: fg0.r, g: fg0.g, b: fg0.b, a: fg0.a * opacityOf(node) }, bg);
    const size = parseFloat(cs.fontSize);
    const large = size >= 24 || (size >= 18.66 && parseInt(cs.fontWeight, 10) >= 700);
    const need = large ? 3 : 4.5;
    const got = ratio(fg, bg);
    if (got < need) {
      out.push({
        tag: node.tagName.toLowerCase(), cls: String(node.className).slice(0, 40),
        text: (node.textContent || node.value || '').trim().slice(0, 40), ratio: Math.round(got * 100) / 100, need
      });
    }
  });
  return out;
}

function tapTargetFailures() {
  const out = [];
  document.querySelectorAll('button, summary, input, select, textarea, a.btn').forEach((n) => {
    if (n.type === 'hidden' || n.closest('[hidden], .hp')) return;
    const cs = getComputedStyle(n);
    if (cs.display === 'none' || cs.visibility === 'hidden') return;
    let rect = n.getBoundingClientRect();
    // A tick box or radio button inside its label can be tapped anywhere on the label.
    if ((n.type === 'checkbox' || n.type === 'radio') && n.closest('label')) rect = n.closest('label').getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    if (rect.height < 40 || rect.width < 40) {
      out.push({ tag: n.tagName.toLowerCase(), text: (n.textContent || n.value || n.id || '').trim().slice(0, 30), w: Math.round(rect.width), h: Math.round(rect.height) });
    }
  });
  return out;
}

function unnamedControls() {
  const out = [];
  document.querySelectorAll('input, textarea, select').forEach((n) => {
    if (n.type === 'hidden' || n.closest('[hidden], .hp')) return;
    if (!(n.labels && n.labels.length) && !n.getAttribute('aria-label') && !n.getAttribute('aria-labelledby')) out.push(n.id || n.name || n.tagName);
  });
  document.querySelectorAll('button, summary, a').forEach((n) => {
    if (n.closest('[hidden]')) return;
    if (!(n.textContent || '').trim() && !n.getAttribute('aria-label')) out.push(n.tagName.toLowerCase() + '#' + n.id);
  });
  return out;
}

// Steps through every screen of both pages and runs a check on each.
async function everyScreen(t, scheme, check) {
  const found = [];
  const run = async (page, name) => {
    const bad = await page.evaluate(check);
    if (bad.length) found.push({ screen: name, scheme, bad });
  };

  const k = await openKiosk(t, { mode: 'ready', scheme });
  await k.page.waitForSelector('#order-form:not([hidden])');
  await run(k.page, 'order page: form');
  await fillKiosk(k.page, { more: 1 });
  await submitKiosk(k.page);
  await k.page.waitForSelector('#view-done:not([hidden])');
  await k.page.waitForTimeout(600);
  await run(k.page, 'order page: confirmation');

  const c = await open(t, { mode: 'empty', scheme });
  await c.page.goto(kioskUrl(c.dev));
  await c.page.waitForSelector('#view-closed:not([hidden])');
  await run(c.page, 'order page: closed');

  const a = await open(t, { mode: 'seeded', scheme });
  await a.page.goto(a.dev.siteUrl + '/admin.html');
  await a.page.waitForSelector('#login:not([hidden])');
  await a.page.fill('#key', 'wrong-key-wrong-key-wrong');
  await a.page.click('#login-form button[type=submit]');
  await a.page.waitForSelector('#login-error:not([hidden])');
  await run(a.page, 'admin: login with an error');

  await a.page.goto(a.dev.adminUrl());
  await a.page.waitForSelector('.order');
  for (const f of ['awaiting', 'paid', 'delivered', 'cancelled']) {
    await a.page.click('[data-role="chip-' + f + '"]');
    await run(a.page, 'admin: ' + f + ' list');
  }
  await a.page.click('[data-role="chip-awaiting"]');
  await card(a.page, 'SJ-0005').locator('[data-role="mark-paid"]').click();
  await run(a.page, 'admin: confirm paid');
  await card(a.page, 'SJ-0005').getByRole('button', { name: 'Not yet' }).click();
  await a.page.locator('details.more > summary').first().click();
  await run(a.page, 'admin: more menu');
  await a.page.click('.tab[data-tab="new"]');
  await run(a.page, 'admin: new order');
  await openNew(a.page);
  await run(a.page, 'admin: new order form');
  await a.page.fill('#n-name', 'Contrast Check');
  await a.page.click('#n-submit');
  await a.page.waitForSelector('#new-result:not([hidden])');
  await run(a.page, 'admin: order created');
  await a.page.click('.tab[data-tab="settings"]');
  await a.page.waitForSelector('#settings-form');
  await run(a.page, 'admin: settings, folded');
  await openSettings(a.page);
  await run(a.page, 'admin: settings');
  await a.page.fill('#s-price', 'abc');
  await a.page.click('#settings-save');
  await a.page.waitForSelector('#settings-error:not([hidden])');
  await run(a.page, 'admin: settings error');
  await a.page.waitForSelector('#toast:not([hidden])');
  await run(a.page, 'admin: toast');

  const e = await open(t, { mode: 'empty', scheme });
  await e.page.goto(e.dev.adminUrl());
  await e.page.waitForSelector('.alert-wait');
  await run(e.page, 'admin: set-up banner');
  return found;
}

for (const scheme of ['light', 'dark']) {
  test('looks: text has enough contrast on every screen (' + scheme + ')', async (t) => {
    const found = await everyScreen(t, scheme, contrastFailures);
    assert.deepEqual(found, [], JSON.stringify(found, null, 1));
  });
}

test('looks: every button and field is big enough to tap', async (t) => {
  const found = await everyScreen(t, 'light', tapTargetFailures);
  assert.deepEqual(found, [], JSON.stringify(found, null, 1));
});

test('looks: every field and button has a name a screen reader can read', async (t) => {
  const found = await everyScreen(t, 'light', unnamedControls);
  assert.deepEqual(found, [], JSON.stringify(found, null, 1));
});

for (const width of [320, 390, 768, 1280]) {
  test('looks: nothing scrolls sideways at ' + width + 'px wide', async (t) => {
    const over = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const bad = [];

    const k = await openKiosk(t, { mode: 'ready', width, mobile: width < 768 });
    await k.page.waitForSelector('#order-form:not([hidden])');
    bad.push(['form', await over(k.page)]);
    await fillKiosk(k.page, { name: 'A Very Long Name That Keeps Going And Going Without Any Break', address: 'Unit 1204, The Extraordinarily Long Building Name, 123456789 Very Long Street Name' });
    await submitKiosk(k.page);
    await k.page.waitForSelector('#view-done:not([hidden])');
    bad.push(['confirmation', await over(k.page)]);

    const a = await open(t, { mode: 'seeded', width, mobile: width < 768 });
    a.dev.gas.call({
      action: 'order', email: 'buyer@example.com', name: 'Averyveryveryveryverylongnamewithoutanybreakswhatsoever Surname', contact: '@a_really_long_handle_that_goes_on',
      address: 'Unit1204TheExtraordinarilyLongBuildingNameWithoutSpaces 123456789 Street', notes: 'x'.repeat(250), qty: 20,
      areaConfirmed: true, requestId: 'longrequest0123456789', expectedTotal: 830, website: ''
    });
    await a.page.goto(a.dev.adminUrl());
    await a.page.waitForSelector('.order');
    bad.push(['orders', await over(a.page)]);
    await a.page.click('.tab[data-tab="new"]');
    bad.push(['new order', await over(a.page)]);
    await openNew(a.page, 'collect');
    bad.push(['new order, collect', await over(a.page)]);
    await openSettings(a.page);
    bad.push(['settings', await over(a.page)]);

    assert.deepEqual(bad.filter((b) => b[1] > 0), [], 'screens that scroll sideways');
  });
}

// ---------------------------------------------------------------------------
// Discount codes
// ---------------------------------------------------------------------------

async function withCodes(dev, page, codes) {
  dev.gas.call({ action: 'saveSettings', key: dev.key, values: { discount_codes: codes } });
  await page.reload();
}

test('order page: no code box until a code is live', async (t) => {
  const { dev, page } = await openKiosk(t, { mode: 'ready' });
  await choose(page, 'deliver');
  assert.equal(await page.locator('#code-field').isHidden(), true);
  await withCodes(dev, page, 'OLD 20 off');
  await choose(page, 'deliver');
  assert.equal(await page.locator('#code-field').isHidden(), true, 'a code that is not live does not count');
});

test('order page: a percent code comes off the sachets and is saved on the order', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready' });
  await withCodes(dev, page, 'RUN10 10 on, OLD20 20 off');
  await fillKiosk(page, { more: 2 }); // 3 sachets
  await toDetails(page);
  assert.equal(await page.locator('#code-field').isVisible(), true);
  await showBag(page);

  await page.fill('#code', 'old20');
  await page.click('#code-apply');
  await page.waitForFunction(() => /not valid/.test(document.getElementById('code-msg').textContent));
  assert.match(await text(page, '#summary'), /Total\s+R150/, 'nothing off for a code that is not live');

  await page.fill('#code', 'run10');
  await page.press('#code', 'Enter');
  await page.waitForSelector('#code-remove');
  assert.match(await text(page, '#code-msg'), /RUN10: 10% off your sachets/);
  assert.match(await text(page, '#summary'), /Discount \(RUN10, 10% off\)\s+-R12/);
  assert.match(await text(page, '#summary'), /Total\s+R138/);
  assert.equal(await text(page, '#submit'), 'Place order for R138');

  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');
  const row = orderRows(dev)[0];
  assert.equal(row['Discount code'], 'RUN10');
  assert.equal(row.Total, 138);
  noErrors(errors);
});

test('order page: a typed code is checked when ordering, and Remove takes it off', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready' });
  await withCodes(dev, page, 'FREESHIP delivery on');
  await fillKiosk(page);
  await toDetails(page);
  await showBag(page);
  await page.fill('#code', 'nope');
  await submitKiosk(page);
  await waitFormError(page);
  assert.match(await formError(page), /Check your discount code/);
  assert.equal(orderRows(dev).length, 0);

  await page.fill('#code', 'freeship');
  await page.click('#code-apply');
  await page.waitForSelector('#code-remove');
  assert.match(await text(page, '#summary'), /Delivery\s+Free \(FREESHIP\)/);
  await page.click('#code-remove');
  assert.match(await text(page, '#summary'), /Delivery\s+R30/);
  assert.equal(await page.inputValue('#code'), '');

  await page.fill('#code', 'FREESHIP');
  await submitKiosk(page); // applied on the way
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(orderRows(dev)[0]['Delivery fee'], 0);
  assert.equal(orderRows(dev)[0]['Free delivery'], 'yes');
  noErrors(errors);
});

test('admin: add a discount code, switch it off and remove it', async (t) => {
  const { dev, page, errors } = await openAdmin(t);
  await openSettings(page);
  assert.match(await text(page, '#codes-list'), /No codes yet/);

  await page.fill('#code-new', 'r');
  await page.click('#code-add');
  assert.match(await text(page, '#code-add-error'), /3 to 20 letters or digits/);
  await page.fill('#code-new', 'run10');
  await page.fill('#code-pct', '10');
  await page.click('#code-add');
  await page.fill('#code-new', 'freeship');
  await page.selectOption('#code-kind', 'delivery');
  assert.equal(await page.locator('#code-pct').isHidden(), true);
  await page.press('#code-new', 'Enter');
  assert.match(await text(page, '#codes-list'), /RUN10\s+10% off sachets/);
  assert.match(await text(page, '#codes-list'), /FREESHIP\s+Free delivery/);

  await page.uncheck('#code-live-FREESHIP');
  await page.click('#settings-save');
  await page.waitForFunction(() => document.getElementById('settings-save').textContent === 'Save settings');
  const saved = () => dev.gas.call({ action: 'getSettings', key: dev.key }).values.discount_codes;
  assert.equal(saved(), 'RUN10 10 on, FREESHIP delivery off');
  assert.match(await text(page, '#codes-list'), /Not live/);

  await page.click('#code-remove-RUN10');
  await page.click('#settings-save');
  await page.waitForFunction(() => document.getElementById('settings-save').textContent === 'Save settings');
  assert.equal(saved(), 'FREESHIP delivery off');
  noErrors(errors);
});

test('admin: an order shows its code, and editing it keeps the discount in the new total', async (t) => {
  const { dev, page, errors } = await openAdmin(t, { mode: 'ready' });
  dev.gas.call({ action: 'saveSettings', key: dev.key, values: { discount_codes: 'HALF 50 on' } });
  const r = dev.gas.call({ action: 'order', name: 'Jane Doe', email: 'jane@example.com', contact: '082 123 4567', address: '12 Beach Rd',
    qty: 2, code: 'HALF', requestId: 'req_code_000001', expectedTotal: 70, website: '' });
  assert.equal(r.ok, true, JSON.stringify(r));
  await page.reload();
  await page.waitForSelector('.tabs');
  const c = card(page, r.order.invoice);
  await c.waitFor();
  assert.match(await c.innerText(), /HALF, 50% off \(-R40/);
  await c.locator('[data-role=edit]').click();
  await page.fill('#e-price', '30');
  assert.match(await card(page, r.order.invoice).locator('.list-total').innerText(), /New total: R60, after HALF \(50% off\)/);
  noErrors(errors);
});

// ---------------------------------------------------------------------------
// Gels per week
// ---------------------------------------------------------------------------

test('admin: gels per week, by pickup week for collections and order week for deliveries', async (t) => {
  const { dev, page, errors } = await open(t, { collections: true });
  await page.clock.setFixedTime(new Date('2026-10-28T12:00:00+02:00')); // week 44: 26 Oct to 1 Nov
  // A collection picked up next week, and a cancelled order that must not count.
  dev.gas.call({ action: 'create', key: dev.key, name: 'Next Week', contact: '', address: '', notes: '', qty: 5, collect: true, collectAt: '2026-11-03 17:00', requestId: 'req_week_00001' });
  dev.gas.call({ action: 'create', key: dev.key, name: 'Gone', contact: '', address: '1 Road', notes: '', qty: 7, fee: '30', requestId: 'req_week_00002' });
  const gone = dev.gas.rows('Orders').find((r) => r.Name === 'Gone').Invoice;
  dev.gas.call({ action: 'setStatus', key: dev.key, invoice: gone, status: 'Cancelled' });

  // What the sheet says should be made in week 44.
  const rows = dev.gas.rows('Orders').filter((r) => r.Status !== 'Cancelled' && r.Name !== 'Next Week');
  const sum = (list) => list.reduce((n, r) => n + Number(r.Qty), 0);
  const all = sum(rows);
  const collect = sum(rows.filter((r) => r.Collect === 'yes'));

  await page.goto(dev.adminUrl());
  await page.waitForSelector('.tabs');
  assert.equal(await text(page, '[data-role=chip-weeks] .chip-count'), String(all), 'the chip shows this week');
  await page.click('[data-role=chip-weeks]');

  const thisWeek = page.locator('.week--now');
  assert.match(await thisWeek.innerText(), /This week · Week 44\s+26 – 1 Nov|This week · Week 44\s+26 Oct – 1 Nov/);
  assert.match(await thisWeek.locator('.week-gels').innerText(), new RegExp('^' + all + ' gels'));
  const next = page.locator('[data-role="week-2026-45"]');
  assert.match(await next.innerText(), /Week 45\s+2 – 8 Nov\s+5 gels/);

  await page.click('[data-role=week-kind-collect]');
  assert.match(await page.locator('.week--now .week-gels').innerText(), new RegExp('^' + collect + ' gels'));
  await page.click('[data-role=week-kind-deliver]');
  assert.match(await page.locator('.week--now .week-gels').innerText(), new RegExp('^' + (all - collect) + ' gels'));
  assert.equal(await page.locator('[data-role="week-2026-45"]').count(), 0, 'the collection is not a delivery');

  // Opening a week lists its orders.
  await page.click('[data-role=week-kind-all]');
  await page.click('[data-role="week-2026-45"]');
  assert.match(await page.locator('.week-orders').innerText(), /5\s+Next Week · SJ-\d+\s+Collect Tue 3 Nov, 17:00/);
  noErrors(errors);
});

test('send by: Pudo locker, door and collection each list the paid orders still to send', async (t) => {
  const { dev, page, errors } = await open(t, { quote: false, collections: true });
  const kiosk = (over) => {
    const r = dev.gas.call(Object.assign({
      action: 'order', areaConfirmed: true, notes: '', website: '', contact: '', email: 'pudo@example.com',
      requestId: 'req_' + Math.random().toString(36).slice(2).padEnd(12, '0')
    }, over, { expectedTotal: over.qty * 40 + 30 }));
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.order.invoice;
  };
  const paid = (invoice) => dev.gas.call({ action: 'setStatus', key: dev.key, invoice, status: 'Paid' });
  const lockerA = kiosk({ name: 'Locker Paid', ship: 'locker', address: '9 Long St, Cape Town', qty: 5 });
  const lockerB = kiosk({ name: 'Locker Unpaid', ship: 'locker', address: '1 Bree St, Cape Town', qty: 6 });
  const door = kiosk({ name: 'Door Paid', ship: 'door', address: '4 Regent Rd, Sea Point', qty: 5 });
  paid(lockerA);
  paid(door);
  const rows = dev.gas.rows('Orders');
  const isLocker = (r) => /^Pudo locker/.test(r.Address);
  const paidRows = rows.filter((r) => r.Status === 'Paid');
  const paidDoor = paidRows.filter((r) => r.Collect !== 'yes' && !isLocker(r)).length;
  const paidCollect = paidRows.filter((r) => r.Collect === 'yes').length;

  await page.goto(dev.adminUrl());
  await page.waitForSelector('.tabs');
  const count = (id) => text(page, '[data-role="method-' + id + '"] .seg-count');
  assert.equal(await count('all'), String(paidRows.length));
  assert.equal(await count('locker'), '1');
  assert.equal(await count('door'), String(paidDoor));
  assert.equal(await count('collect'), String(paidCollect));

  // Pudo opens its paid orders: only the paid locker order, ready to mark delivered.
  await page.click('[data-role="method-locker"]');
  assert.equal(await page.getAttribute('[data-role="chip-paid"]', 'aria-pressed'), 'true');
  assert.equal(await text(page, '[data-role="chip-paid"] .chip-count'), '1');
  assert.equal(await page.locator('[data-role="chip-collections"]').count(), 0, 'no collections chip for Pudo');
  assert.deepEqual(await page.locator('.order-name').allInnerTexts(), ['Locker Paid']);
  assert.match(await text(page, '.list-total'), /1 paid order to send to a Pudo locker/);
  assert.equal(await text(page, '.order [data-role="method-tag"]'), 'Pudo locker');

  // Awaiting payment narrows to Pudo too.
  await page.click('[data-role="chip-awaiting"]');
  assert.deepEqual(await page.locator('.order-name').allInnerTexts(), ['Locker Unpaid']);

  // To the door leaves out lockers and collections.
  await page.click('[data-role="method-door"]');
  const names = await page.locator('.order-name').allInnerTexts();
  assert.ok(names.includes('Door Paid') && !names.includes('Locker Paid'), names.join(', '));
  assert.equal(names.length, paidDoor);

  // Marking it delivered takes it off the door count.
  await page.locator('.order', { hasText: 'Door Paid' }).locator('[data-role="mark-delivered"]').click();
  const confirm = page.locator('.order', { hasText: 'Door Paid' }).locator('[data-role="confirm"]');
  if (await confirm.count()) await confirm.click();
  await page.waitForFunction((n) => document.querySelector('[data-role="method-door"] .seg-count').textContent === String(n), paidDoor - 1);

  // All shows every status list as before.
  await page.click('[data-role="method-all"]');
  assert.equal(await page.locator('[data-role="chip-collections"]').count(), 1);
  noErrors(errors);
});

test('admin: the Reviews tab sorts buyers, previews and sends the review email with a code per person', async (t) => {
  // Sample orders: Liam has paid and not been asked; Thandi has already reviewed (pretend Feedback Sheet).
  const { dev, page, errors } = await openAdmin(t, { mode: 'seeded' });
  await page.click('.tab[data-tab="reviews"]');
  await page.waitForSelector('[data-role="rv-list"]');
  assert.equal(await text(page, '[data-role="rv-chip-not_asked"] .chip-count'), '1');
  assert.equal(await text(page, '[data-role="rv-chip-reviewed"] .chip-count'), '1');
  assert.equal(await page.isHidden('[data-role="rv-not-connected"]'), true, 'the Feedback Sheet is connected');
  assert.deepEqual(await page.locator('[data-role="rv-list"] [data-email]').evaluateAll((a) => a.map((x) => x.getAttribute('data-email'))), ['liam@example.com']);

  // Reviewed people can't be ticked.
  await page.click('[data-role="rv-chip-reviewed"]');
  await page.waitForSelector('[data-email="thandi@example.com"]');
  assert.match(await text(page, '[data-email="thandi@example.com"] [data-role="rv-line"]'), /Reviewed .* ★★★★★/);
  assert.equal(await page.locator('[data-email="thandi@example.com"] [data-role="rv-pick"]').count(), 0);

  // Tick Liam, give him his own code, preview, send.
  await page.click('[data-role="rv-chip-not_asked"]');
  await page.check('[data-email="liam@example.com"] [data-role="rv-pick"]');
  await page.click('[data-role="rv-mode-each"]');
  await page.fill('[data-email="liam@example.com"] [data-role="rv-code"]', 'thanks25');
  const mailsBefore = dev.gas.mail.length;
  await page.click('[data-role="rv-preview"]');
  await page.waitForSelector('[data-role="rv-preview-frame"]');
  const preview = await page.locator('[data-role="rv-preview-frame"]').getAttribute('srcdoc');
  assert.match(preview, /How were your gels\?/);
  assert.match(preview, /THANKS25/);
  assert.equal(dev.gas.mail.length, mailsBefore, 'the preview sends nothing');

  await page.click('[data-role="rv-send"]');
  assert.match(await text(page, '[data-role="rv-confirm-text"]'), /Send the review email to 1 person\?/);
  await page.click('[data-role="rv-send-yes"]');
  await page.waitForSelector('[data-role="rv-result"]');
  assert.match(await text(page, '[data-role="rv-result"]'), /1 email sent/);
  const sent = dev.gas.mail[dev.gas.mail.length - 1];
  assert.equal(sent.to, 'liam@example.com');
  assert.match(sent.htmlBody, /THANKS25/);
  assert.equal(await text(page, '[data-role="rv-chip-not_asked"] .chip-count'), '0');
  assert.equal(await text(page, '[data-role="rv-chip-asked"] .chip-count'), '1');
  await page.click('[data-role="rv-chip-asked"]');
  assert.match(await text(page, '[data-email="liam@example.com"] [data-role="rv-line"]'), /Asked .* code THANKS25/);
  assert.equal(dev.gas.rows('Review requests')[0].Code, 'THANKS25');
  assert.deepEqual(errors, []);
});

test('admin: the review email words can be changed, are remembered, and can be reset', async (t) => {
  const { dev, page, errors } = await openAdmin(t, { mode: 'seeded' });
  await page.click('.tab[data-tab="reviews"]');
  await page.waitForSelector('[data-role="rv-list"]');
  assert.equal(await page.locator('[data-role="rv-words"]').count(), 0, 'the words show once someone is ticked');
  await page.check('[data-email="liam@example.com"] [data-role="rv-pick"]');
  assert.equal(await page.inputValue('#rv-word-heading'), 'How were your gels?');
  await page.fill('#rv-word-subject', 'Quick one, {name}?');
  await page.fill('#rv-word-heading', 'Tell us straight');
  await page.fill('#rv-word-message', 'Hi {name},\n\nWe made these by hand.');
  await page.click('[data-role="rv-preview"]');
  await page.waitForSelector('[data-role="rv-preview-frame"]');
  const html = await page.locator('[data-role="rv-preview-frame"]').getAttribute('srcdoc');
  assert.match(html, /Tell us straight/);
  assert.match(html, /Hi Liam,<\/p>.*We made these by hand\./s);
  assert.match(await text(page, '[data-role="rv-preview-box"]'), /Subject: Quick one, Liam\?/);
  // Changing the words again says the preview is out of date.
  await page.fill('#rv-word-heading', 'Tell us straight, please');
  assert.equal(await page.isVisible('[data-role="rv-preview-stale"]'), true);

  // Remembered on this phone after a reload.
  await page.reload();
  await page.waitForSelector('.tabs');
  await page.click('.tab[data-tab="reviews"]');
  await page.waitForSelector('[data-role="rv-list"]');
  await page.check('[data-email="liam@example.com"] [data-role="rv-pick"]');
  assert.equal(await page.inputValue('#rv-word-heading'), 'Tell us straight, please');

  await page.click('[data-role="rv-send"]');
  await page.click('[data-role="rv-send-yes"]');
  await page.waitForSelector('[data-role="rv-result"]');
  const sent = dev.gas.mail[dev.gas.mail.length - 1];
  assert.equal(sent.subject, 'Quick one, Liam?');
  assert.match(sent.htmlBody, /Tell us straight, please/);

  // Reset puts the usual words back.
  await page.click('[data-role="rv-chip-asked"]');
  await page.check('[data-email="liam@example.com"] [data-role="rv-pick"]');
  await page.click('[data-role="rv-words-reset"]');
  assert.equal(await page.inputValue('#rv-word-heading'), 'How were your gels?');
  assert.equal(await page.locator('[data-role="rv-words-reset"]').count(), 0);
  assert.deepEqual(errors, []);
});

// ---------------------------------------------------------------------------
// Door delivery priced by The Courier Guy
// ---------------------------------------------------------------------------

async function fillDoor(page, over) {
  const d = Object.assign({ street: '12 Beach Rd', unit: '', suburb: 'Sea Point', city: 'Cape Town', code: '8005', province: 'Western Cape' }, over);
  if (!d.kind) d.kind = d.unit ? 'flat' : 'house';
  await page.check('#door-kind-' + d.kind);
  await page.fill('#door-street', d.street);
  if (d.kind !== 'house') await page.fill('#door-unit', d.unit);
  await page.fill('#door-suburb', d.suburb);
  await page.fill('#door-city', d.city);
  await page.fill('#door-code', d.code);
  await page.selectOption('#door-province', d.province);
  await page.locator('#door-province').blur();
}

async function fillCourier(page, over) {
  await fillKiosk(page, { address: '' });
  await fillDoor(page, over);
}

test('order page: the door price comes from The Courier Guy for the address, and is paid on the page', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready', cardPay: true, courier: true });
  await fakePaystackPage(page);
  await toCheckout(page, { orange: 1 });
  await choose(page, 'deliver');
  assert.match(await text(page, '#chosen-text'), /Deliver to your door/);
  assert.equal(await page.locator('#door-fields').isVisible(), true, 'the address in parts');
  assert.equal(await page.locator('#address-field').isHidden(), true);
  assert.match(await text(page, '#ship-sub'), /Enter your address to see the delivery price/);
  assert.equal(await text(page, '#submit'), 'Place order for R40 + delivery');

  await fillDoor(page, { unit: 'Flat 4' });
  await page.waitForSelector('.ship-card--ok');
  assert.equal(await text(page, '#ship-name'), 'The Courier Guy · Economy');
  assert.equal(await text(page, '#ship-sub'), 'To your door in 3 to 5 working days', 'a range, never an exact date');
  assert.equal(await text(page, '#ship-fee'), 'R90');
  await showBag(page);
  assert.match(await text(page, '#summary'), /Delivery to your door\s+R90/);
  assert.equal(await text(page, '#submit'), 'Pay R130 securely');

  // More gels go in a bigger box, so the price is asked for again. The address is remembered.
  await rebag(page, { orange: 2 });
  assert.equal(await page.inputValue('#door-street'), '12 Beach Rd', 'what was typed is still there');
  await page.waitForSelector('.ship-card--ok');
  assert.equal(dev.gas.courier.requests.length, 2);

  await setField(page, 'name', 'Jane Doe');
  await setField(page, 'email', 'jane@example.com');
  await setField(page, 'contact', '082 123 4567');
  await submitKiosk(page, { pay: false });
  assert.match(await text(page, '#step-delivery-done'), /Flat 4, 12 Beach Rd, Sea Point, Cape Town, 8005 · R90/);
  await page.click('#submit');
  await page.waitForURL(/checkout\.paystack\.com/);
  const row = orderRows(dev)[0];
  assert.equal(row.Status, 'Awaiting payment', 'no waiting for a fee');
  assert.equal(row.Address, 'Flat 4, 12 Beach Rd, Sea Point, Cape Town, 8005');
  assert.equal(row['Delivery fee'], 90);
  assert.equal(row.Total, 170);
  assert.equal(dev.gas.paystack.last().amount, 17000);
  noErrors(errors);
});

test('order page: a door address The Courier Guy cannot price is sent for Greg to set the fee', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready', cardPay: true, courier: true });
  await fillCourier(page, { code: '0000' });
  await page.waitForSelector('.ship-card--error');
  assert.match(await text(page, '#ship-sub'), /Check the suburb and postal code\. You can still order: we will email you the delivery fee/);
  assert.equal(await page.locator('#ship-retry').isVisible(), true);
  assert.equal(await text(page, '#submit'), 'Send order for R40 + delivery');
  assert.equal(await page.locator('#pay-with').isHidden(), true, 'nothing to pay yet');
  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(orderRows(dev)[0].Status, 'New request');

  // A corrected address gets a price.
  await page.click('#new-order');
  await page.waitForSelector('#bag-step:not([hidden])');
  await toCheckout(page, { orange: 2 });
  await choose(page, 'deliver');
  assert.match(await text(page, '#ship-sub'), /Enter your address to see the delivery price/, 'a new order starts afresh');
  await fillDoor(page, { code: '8005' });
  await page.waitForSelector('.ship-card--ok');
  noErrors(errors);
});

test('order page: the whole door address is needed, and an order placed while it is priced waits for the price', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready', courier: true });
  await fillKiosk(page, { address: '' });
  assert.equal(await page.inputValue('#door-province'), '', 'the province is chosen, not assumed');
  const tries = async (message, focus) => {
    await submitKiosk(page);
    assert.match(await formError(page), message);
    assert.equal(await page.evaluate(() => document.activeElement.id), focus);
  };
  await tries(/type of address/, 'door-kind-house');
  await page.check('#door-kind-flat');
  assert.equal(await page.locator('#door-unit-field').isVisible(), true, 'a flat needs its unit and complex');
  await tries(/street number and street name/, 'door-street');
  await page.fill('#door-street', 'Beach Road');
  await tries(/for example 12 Beach Road/, 'door-street');
  await page.fill('#door-street', '12 Beach Rd');
  await tries(/unit number and the name of your complex/, 'door-unit');
  await page.fill('#door-unit', 'Unit 4, Ocean View');
  await tries(/Enter your suburb/, 'door-suburb');
  await page.fill('#door-suburb', 'Sea Point');
  await page.fill('#door-city', 'Cape Town');
  await page.fill('#door-code', '80');
  await tries(/4-digit postal code/, 'door-code');
  await page.fill('#door-code', '8005');
  await tries(/Choose your province/, 'door-province');
  // A business asks for the business name instead; a house needs no unit.
  await page.check('#door-kind-business');
  assert.equal(await text(page, '#door-unit-label'), 'Business name, floor or unit');
  await page.check('#door-kind-house');
  assert.equal(await page.locator('#door-unit-field').isHidden(), true);
  assert.equal(dev.gas.rows('Orders').length, 0);
  await page.fill('#door-code', '80');
  await page.selectOption('#door-province', 'Western Cape');

  // Typed quickly and continued straight away: Delivery waits for the price, so it is shown before paying.
  dev.setLatency(300);
  await page.fill('#door-code', '8005');
  await submitKiosk(page, { pay: false });
  await page.waitForSelector('.ship-card--ok', { state: 'attached' }); // folded away with Delivery, once done
  assert.match(await text(page, '#step-delivery-done'), /· R90/);
  assert.equal(await text(page, '#submit'), 'Place order for R130');
  assert.equal(dev.gas.rows('Orders').length, 0);
  await page.click('#submit');
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(orderRows(dev)[0]['Delivery fee'], 90);
  noErrors(errors);
});

test('order page: a Courier Guy price that changed before ordering is shown before anything is charged', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready', courier: true });
  await fillCourier(page);
  await page.waitForSelector('.ship-card--ok');
  // The courier's price goes up, and the kept price runs out.
  dev.gas.courier.rates = () => [{ rate: 99.2, service_level: { name: 'Economy' } }];
  dev.gas.cacheStore.clear();
  await submitKiosk(page);
  await waitFormError(page);
  assert.match(await formError(page), /now R100/);
  assert.equal(await text(page, '#ship-fee'), 'R100');
  assert.equal(await text(page, '#submit'), 'Place order for R140');
  assert.equal(dev.gas.rows('Orders').length, 0);
  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');
  assert.equal(orderRows(dev)[0].Total, 140);
  noErrors(errors);
});

test('order page: with card payments, Greg is not emailed until it is paid, and there is no bank transfer to pick', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready', cardPay: true });
  await fakePaystackPage(page);
  await fillKiosk(page, {});
  assert.doesNotMatch(await text(page, '#pay-with'), /EFT|bank transfer/i);
  await submitKiosk(page);
  await page.waitForURL(/checkout\.paystack\.com/);
  const toGreg = () => dev.gas.mail.filter((m) => m.to === 'greg@example.com');
  assert.equal(toGreg().length, 0, 'not paid yet: nothing to pack');
  noErrors(errors);
});


test('order page: delivery is free from 20 gels, and the bag says how many more to add', async (t) => {
  const { dev, page, errors } = await openKiosk(t, { mode: 'ready', freeFrom: 20 });
  await page.waitForSelector('#order-form:not([hidden])');
  await setBag(page, { orange: 16 });
  assert.equal(await text(page, '#free-nudge'), 'Add 4 more gels for free delivery');
  await setBag(page, { orange: 19 });
  assert.equal(await text(page, '#free-nudge'), 'Add 1 more gel for free delivery');
  await setBag(page, { orange: 12, cranberry: 8 });
  assert.equal(await text(page, '#free-nudge'), 'You get free delivery 🎉');
  await toCheckout(page, { orange: 12, cranberry: 8 });
  await choose(page, 'deliver');
  await showBag(page);
  assert.match(await text(page, '#summary'), /Delivery\s+Free \(20\+ gels\)/);
  assert.equal(await text(page, '#submit'), 'Place order for R800');
  await fillKiosk(page, {});
  await submitKiosk(page);
  await page.waitForSelector('#view-done:not([hidden])');
  const row = orderRows(dev).slice(-1)[0];
  assert.deepEqual([row.Status, row['Delivery fee'], row.Total, row.Qty], ['Awaiting payment', 0, 800, 20]);
  noErrors(errors);
});

test('order page: with free delivery on, the door and locker buttons say so', async (t) => {
  const { page } = await openKiosk(t, { mode: 'ready', freeFrom: 20 });
  await toCheckout(page, { orange: 5 });
  assert.equal(await text(page, '#choose-deliver-sub'), 'R30 · free on 20+');
  await choose(page, 'deliver');
  await showBag(page);
  assert.equal(await text(page, '#free-nudge-summary'), 'Add 15 more gels for free delivery');
  assert.match(await text(page, '#summary'), /Delivery\s+R30/);
});

// ---------- Subscriptions (subscribe.html) ----------

test('subscribe page: the answers suggest a box, and subscribing pays the first box on Paystack', async (t) => {
  const { dev, page, errors } = await open(t, { mode: 'ready', cardPay: true, lockerFees: '14 90, 29 120, 500 150', freeFrom: 20 });
  await page.goto(dev.siteUrl + '/subscribe.html');
  await page.waitForFunction(() => document.getElementById('sb-go').textContent === 'Choose Supa 10');
  // A marathon two to four months out, three long sessions, the longest 2.5 to 4 hours, 1 to 2 gels an hour.
  await page.click('.pl-card:has(input[value="mid"])');
  await page.click('.pl-seg-opt:has(input[name="sessions"][value="3"])');
  await page.click('.pl-seg-opt:has(input[name="longest"][value="3"])');
  await page.click('.sb-chip:has(input[value="more"])');
  assert.equal(await page.textContent('#sb-plan-title'), 'Supa 25');
  assert.equal(await page.textContent('#sb-month-unit'), 'free delivery');
  // A smaller box, picked by hand, then set up with a Pudo locker.
  await page.click('#sb-plans .sb-plan-btn:has-text("15")');
  assert.equal(await page.textContent('#sb-plan-title'), 'Supa 15');
  await page.click('#sb-go');
  await page.fill('#sb-address', '12 Beach Rd, Sea Point');
  await page.fill('#sb-name', 'Jane Doe');
  await page.fill('#sb-email', 'jane@example.com');
  assert.equal(await page.textContent('#sb-total-sum'), 'R435');
  await page.route('https://checkout.paystack.com/**', (r) => r.fulfill({ status: 200, body: 'paystack' }));
  await Promise.all([page.waitForURL(/checkout\.paystack\.com/), page.click('#sb-submit')]);
  const sub = dev.gas.rows('Subscriptions')[0];
  assert.equal(sub.Gels, 15);
  assert.match(sub.Answers, /Running · event 2-5h 2-4 months out/);
  assert.equal(dev.gas.rows('Orders')[0]['Unit price'], 21);
  assert.deepEqual(errors.filter((e) => !/ERR_TUNNEL|ERR_NAME|paystack/i.test(e)), []);
});

test('subscribe page: the manage link pays, switches box for race month and pauses', async (t) => {
  const { dev, page } = await open(t, { mode: 'ready', cardPay: true, lockerFees: '14 90, 29 120, 500 150', freeFrom: 20 });
  const r = dev.gas.call({
    action: 'subscribe', plan: 15, name: 'Sam Runner', email: 'sam@example.com', ship: 'locker', address: '1 Main Rd',
    flavours: { orange: 10, cranberry: 5 }, requestId: 'browser_sub_0001', expectedTotal: 435
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  await page.goto(dev.siteUrl + '/subscribe.html#manage=' + r.token + '&plan=25');
  await page.waitForSelector('#sb-offer:not([hidden])');
  assert.equal(await page.isHidden('#sb-quiz'), true);
  assert.match(await page.getAttribute('#sb-due-pay', 'href'), /index\.html\?pay=SJ-0001#sam%40example\.com/);
  assert.doesNotMatch(page.url(), /manage=/, 'the token is taken out of the address bar');
  await page.click('#sb-offer-yes');
  await page.waitForSelector('#sb-m-msg:not([hidden])');
  assert.match(await page.textContent('#sb-due-text'), /SJ-0002 \(25 gels\) is ready: R500/);
  await page.click('#sb-m-pause [data-months="1"]');
  await page.waitForFunction(() => /Paused until/.test(document.getElementById('sb-status').textContent));
  assert.equal(dev.gas.rows('Subscriptions')[0].Status, 'Paused');
});
