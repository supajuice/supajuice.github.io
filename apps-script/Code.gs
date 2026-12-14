/**
 * Supa Juice orders: Google Apps Script backend.
 *
 * Lives in a Google Sheet (Extensions > Apps Script) and is deployed as a web
 * app (Execute as: Me, Who has access: Anyone). The Sheet is the database:
 *
 *   Orders    one row per order
 *   Settings  key / value / note, editable here or from the admin page
 *
 * The pages call this with POST requests. The body is JSON sent as text/plain,
 * which avoids a CORS preflight request (Apps Script cannot answer one).
 *
 * Public actions   config, order, photo, startPayment, confirmPayment,
 *                  subscribe, subView, subChange (monthly subscriptions, see "Subscriptions")
 * Admin actions    list, create, editOrder, acceptOrder, declineOrder, setStatus, sendInvoice,
 *                  courier, setCollectTime, bulk, getSettings, saveSettings,
 *                  setPhoto, removePhoto
 *                  (all need the admin key kept in Script properties)
 *
 * Customers with an email address get their invoice as a PDF: the unpaid one
 * when the order is placed, the paid one when it is marked paid.
 *
 * When delivery fees are confirmed per order (the default), a delivery order from
 * the order page starts as a "New request". Greg sets the fee and accepts it, and
 * only then is the invoice with the bank details sent. Collection orders skip this.
 *
 * Customers who collect pick a time slot from the collection hours in Settings. When
 * the order is marked paid, the paid invoice email carries a calendar invite (.ics).
 * Moving the time or cancelling a paid order emails an update to that invite.
 *
 * When Greg drops a paid delivery order at the courier (or a Pudo locker) and taps
 * "Dropped at courier", the customer is emailed that their parcel is on its way.
 * At about 17:00 the day before, each customer collecting tomorrow is emailed a reminder
 * (sendCollectionReminders, a daily trigger made by setup). Replies go to Greg.
 *
 * Orders can be paid by card through Paystack when PAYSTACK_SECRET_KEY is
 * set in Script properties.
 *
 * Door delivery is priced live by The Courier Guy (its Ship Logic API) when COURIER_API_KEY is
 * set in Script properties: the customer types their address, sees the price and pays on the page. The order is marked paid only after this script asks
 * Paystack itself that the payment went through, so a faked message changes nothing.
 *
 * Run setup() once after pasting this in. See README.md.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const ORDERS_TAB = 'Orders';
const SETTINGS_TAB = 'Settings';

// Orders from the public page are capped per clock hour, so a bot cannot
// flood the Sheet or use up the daily email quota. Orders Greg enters are not capped.
const MAX_KIOSK_ORDERS_PER_HOUR = 12;

// How many of the newest rows the admin page loads.
const MAX_ORDERS_LISTED = 500;

// The flavours customers choose from. Each has its own column in the Orders tab with how
// many of that flavour the order has. To add a flavour later, add it at the END of this list
// and run setup again: it adds the column. Blank in every flavour column: none was chosen
// (orders from before flavours, or a DM order where Greg left them out).
const FLAVOURS = [
  { key: 'orange', name: 'Orange' },
  { key: 'cranberry', name: 'Cranberry' }
];

// New columns go at the end, so rows written by an older version still line up.
const COL = {
  INVOICE: 0, CREATED: 1, SOURCE: 2, NAME: 3, CONTACT: 4, ADDRESS: 5, NOTES: 6,
  QTY: 7, PRICE: 8, FEE: 9, TOTAL: 10, STATUS: 11, PAID: 12, DELIVERED: 13, REQUEST: 14,
  EMAIL: 15, EMAILED: 16, COLLECT: 17, EDITED: 18, COLLECT_AT: 19,
  CODE: 20, DISCOUNT: 21, FREE_DELIVERY: 22,
  FLAVOUR: 23, // the first flavour column (Orange, then Cranberry)
  COURIER: 25 // when the parcel was dropped at the courier. Flavours added later go after this.
};

// Where flavour number i (in the order of FLAVOURS) is kept. The first two came before the
// courier column, so any later flavour skips over it.
function flavourCol_(i) {
  const c = COL.FLAVOUR + i;
  return c >= COL.COURIER ? c + 1 : c;
}

// A full row: the fixed columns, the flavour counts, and the courier date in their places.
function layout_(fixed, flavours, courier) {
  const row = fixed.slice();
  FLAVOURS.forEach(function (f, i) { row[flavourCol_(i)] = flavours[i]; });
  row[COL.COURIER] = courier;
  for (let i = 0; i < row.length; i++) if (row[i] === undefined) row[i] = '';
  return row;
}

const HEADERS = layout_([
  'Invoice', 'Created', 'Source', 'Name', 'Contact', 'Address', 'Notes',
  'Qty', 'Unit price', 'Delivery fee', 'Total', 'Status', 'Paid on', 'Delivered on', 'Request ID',
  'Email', 'Invoice emailed', 'Collect', 'Edited on', 'Collect at',
  'Discount code', 'Discount %', 'Free delivery'
], FLAVOURS.map(function (f) { return f.name; }), 'At courier on');
// Text columns are stored as plain text so Sheets never turns input into a formula or a date.
const FORMATS = layout_(['@', '@', '@', '@', '@', '@', '@', '0', '0.00', '0.00', '0.00', '@', '@', '@', '@', '@', '@', '@', '@', '@', '@', '0', '@'],
  FLAVOURS.map(function () { return '0'; }), '@');

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const STATUS = {
  REQUESTED: 'New request',
  AWAITING: 'Awaiting payment',
  PAID: 'Paid',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled'
};
// Which status can follow which. Includes the "undo" moves.
// A new request becomes "Awaiting payment" only through acceptOrder, which sets the delivery fee.
const TRANSITIONS = {
  'New request': ['Cancelled'],
  'Awaiting payment': ['Paid', 'Cancelled'],
  'Paid': ['Delivered', 'Awaiting payment', 'Cancelled'],
  'Delivered': ['Paid'],
  'Cancelled': ['Awaiting payment']
};

const SETTING_DEFS = [
  { key: 'brand_name', value: 'Supa Juice', note: 'Shown at the top of the order page and on invoices.' },
  { key: 'product_name', value: 'Running gel sachet', note: 'Shown on the order page and on invoices.' },
  { key: 'price', value: '', note: 'REQUIRED. Price of one sachet, as a number (for example 40).' },
  { key: 'delivery_fee', value: '0', note: 'Delivery fee per order. 0 means free delivery. When fees are confirmed per order, customers see it as "from" and it is suggested when you accept a request.' },
  { key: 'delivery_quote', value: 'yes', note: 'yes: delivery orders from the order page wait for you to set the fee and accept them. no: the delivery fee above is charged straight away.' },
  { key: 'locker_fees', value: '', note: 'Fixed prices for delivery to a Pudo locker: the most sachets, then the price, separated by commas. For example "15 90, 40 120": up to 15 sachets R90, up to 40 R120. These are charged straight away. Bigger orders wait for you to set the fee. Blank: lockers work like door delivery.' },
  { key: 'free_delivery_from', value: '20', note: 'Free delivery (to the door or a Pudo locker) for orders of this many sachets or more. The order page tells customers how many more to add. 0 means no free delivery.' },
  { key: 'currency_symbol', value: 'R', note: 'Shown before amounts.' },
  { key: 'collection_note', value: 'Sea Point', note: 'REQUIRED. Where customers collect, for example "Sea Point". Shown on the order page. Collection is free.' },
  { key: 'collection_address', value: '', note: 'Optional. The full street address for collections. Kept off the order page: customers get it once they place an order, on their invoice email and calendar invite. Blank: the collection place above is used.' },
  { key: 'collection_dates', value: '', note: 'Dates and times customers can collect, for example "2026-11-03 07:00-08:00 17:00-19:00, 2026-11-04". A date on its own uses the usual times. Set them on the admin page, which shows the next 30 days.' },
  { key: 'collection_hours', value: '17:00-19:00', note: 'The usual collection times, for example 17:00-19:00. New dates start with these, and each date can have its own.' },
  { key: 'collection_slot_minutes', value: '30', note: 'Length of one collection time in minutes: 15, 30 or 60.' },
  { key: 'collection_per_slot', value: '1', note: 'How many customers can book the same collection time.' },
  { key: 'collection_reminders', value: 'yes', note: 'yes: at about 17:00 the day before, everyone collecting tomorrow is emailed a reminder of when, where and what. Replies come to the alert email. no: no reminders.' },
  { key: 'pudo_shipping', value: 'yes', note: 'yes: the delivery fee is worked out from the box and Pudo price for the number of sachets, to the door or to a Pudo locker. no: use the delivery fee above.' },
  { key: 'courier_from', value: '', note: 'Door delivery with The Courier Guy: the address parcels leave from, as street, suburb, city, postal code. For example "267 High Level Road, Sea Point, Cape Town, 8005". Blank: the collection address is used. Needs COURIER_API_KEY in Script properties.' },
  { key: 'courier_extra', value: '0', note: 'Added to every Courier Guy price, in rand, for example the box and packing. 0 means the customer pays exactly what The Courier Guy charges.' },
  { key: 'pudo_collection_box', value: 'yes', note: 'yes: collection orders pay for their box too (shown as the collection fee). no: collection is free.' },
  { key: 'sachet_grams', value: '130', note: 'Weight of one full sachet in grams. A box is never filled past its Pudo weight limit.' },
  { key: 'pudo_xs_holds', value: '12', note: 'Sachets that fit an Extra Small box (60x17x8 cm, Pudo limit 2 kg). 0 means never use it.' },
  { key: 'pudo_xs_box', value: '6', note: 'What one Extra Small box costs you.' },
  { key: 'pudo_xs_locker', value: '49', note: 'Pudo Extra Small, locker to locker.' },
  { key: 'pudo_xs_door', value: '83.94', note: 'Pudo Extra Small, locker to door.' },
  { key: 'pudo_s_holds', value: '24', note: 'Sachets that fit a Small box (60x41x8 cm, Pudo limit 5 kg). 0 means never use it.' },
  { key: 'pudo_s_box', value: '15', note: 'What one Small box costs you.' },
  { key: 'pudo_s_locker', value: '59', note: 'Pudo Small, locker to locker.' },
  { key: 'pudo_s_door', value: '83.94', note: 'Pudo Small, locker to door.' },
  { key: 'pudo_m_holds', value: '72', note: 'Sachets that fit a Medium box (60x41x19 cm, Pudo limit 10 kg). 0 means never use it.' },
  { key: 'pudo_m_box', value: '18', note: 'What one Medium box costs you.' },
  { key: 'pudo_m_locker', value: '69', note: 'Pudo Medium, locker to locker.' },
  { key: 'pudo_m_door', value: '115.81', note: 'Pudo Medium, locker to door.' },
  { key: 'sub_plans', value: '10 22, 15 21, 25 20, 40 19', note: 'Monthly subscription plans: gels a month, then the price of one gel, separated by commas. For example "10 22, 15 21": 10 gels at R22 each, 15 at R21. Delivery is as for any order (free from the free delivery number). Blank: no new subscriptions.' },
  { key: 'discount_codes', value: '', note: 'Discount codes customers can enter on the order page, separated by commas: the code, then a percent off the sachets or "delivery" for free delivery, then on or off. For example: RUN10 10 on. Set them on the admin page.' },
  { key: 'code_customers', value: '', note: 'Codes only some customers can use, each of them once. Separate codes with ; and list each code, a colon, then the emails it was sent to. For example: THANKS25: anna@example.com, ben@example.com. A code not listed here works for anyone, as often as they like.' },
  { key: 'min_quantity', value: '1', note: 'Fewest sachets one order can include. The quantity starts here.' },
  { key: 'max_quantity', value: '20', note: 'Most sachets one order can include.' },
  { key: 'invoice_prefix', value: 'SJ', note: 'Letters before the invoice number, for example SJ-0001. Up to 6 letters or digits.' },
  { key: 'alert_email', value: '', note: 'New orders from the order page are emailed here. Leave blank for no emails.' },
  { key: 'bank_name', value: '', note: 'REQUIRED. Bank that receives the payments.' },
  { key: 'account_holder', value: '', note: 'REQUIRED.' },
  { key: 'account_number', value: '', note: 'REQUIRED.' },
  { key: 'branch_code', value: '', note: '' },
  { key: 'account_type', value: '', note: 'For example Cheque or Savings.' },
  { key: 'payment_note', value: 'We will confirm once your payment reflects in our account, then deliver.', note: 'Shown under the payment details and on unpaid invoices.' }
];

// Longest allowed text per setting.
const SETTING_MAX = {
  brand_name: 60, product_name: 60, currency_symbol: 4, collection_note: 200, collection_address: 200, alert_email: 120, courier_from: 200,
  collection_dates: 8000, discount_codes: 4000, sub_plans: 200, code_customers: 8000, collection_hours: 20, locker_fees: 200,
  bank_name: 60, account_holder: 80, account_number: 40, branch_code: 20, account_type: 30, payment_note: 300
};

// ---------------------------------------------------------------------------
// Web app entry points
// ---------------------------------------------------------------------------

function doPost(e) {
  let body;
  try {
    body = JSON.parse(e && e.postData && e.postData.contents ? e.postData.contents : '');
  } catch (err) {
    return json_({ ok: false, error: 'bad_request', message: 'Could not read the request.' });
  }
  return json_(handle_(body));
}

// Opening the web app address in a browser shows that it is alive.
function doGet(e) {
  const action = e && e.parameter ? e.parameter.action : '';
  if (action === 'config') return json_(handle_({ action: 'config' }));
  if (action === 'noreviews') return noReviews_(e.parameter.t);
  return json_({ ok: true, service: 'orders' });
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function handle_(body) {
  try {
    if (!body || typeof body !== 'object') throw fail_('bad_request', 'Could not read the request.');

    // Public actions.
    if (body.action === 'config') return { ok: true, config: customerConfig_() };
    if (body.action === 'checkCode') return checkCode_(body);
    if (body.action === 'order') return placeKioskOrder_(body);
    if (body.action === 'photo') return { ok: true, photo: readPhoto_() };
    if (body.action === 'deliveryQuote') return deliveryQuote_(body);
    if (body.action === 'startPayment') return startPayment_(body);
    if (body.action === 'confirmPayment') return confirmPayment_(body);
    if (body.action === 'payByEft') return payByEft_(body);
    if (body.action === 'subscribe') return subscribe_(body);
    if (body.action === 'subView') return subView_(body);
    if (body.action === 'subChange') return subChange_(body);
    // Paystack's webhook: a hint only. confirmPayment_ asks Paystack before anything changes.
    if (body.event === 'charge.success' && body.data && typeof body.data === 'object') {
      return confirmPayment_({ reference: body.data.reference });
    }

    // The insights dashboard: numbers only, with the read-only key (see insights_).
    if (body.action === 'insights') {
      requireReadKey_(body.key);
      return insights_();
    }

    // Everything else needs the admin key.
    requireAdmin_(body.key);
    switch (body.action) {
      case 'list': return listOrders_();
      case 'create': return createOrder_(body, 'dm');
      case 'editOrder': return editOrder_(body);
      case 'acceptOrder': return acceptOrder_(body);
      case 'declineOrder': return declineOrder_(body);
      case 'setStatus': return setStatus_(body);
      case 'sendInvoice': return sendInvoice_(body);
      case 'courier': return courierDrop_(body);
      case 'setCollectTime': return setCollectTime_(body);
      case 'bulk': return bulk_(body);
      case 'getSettings': return { ok: true, values: readSettings_() };
      case 'saveSettings': return saveSettings_(body);
      case 'setPhoto': return setPhoto_(body);
      case 'removePhoto': return removePhoto_();
      case 'reviews': return reviewPanel_();
      case 'previewReview': return previewReview_(body);
      case 'sendReviews': return sendReviews_(body);
      case 'subs': return listSubs_();
      case 'subAdmin': return subAdmin_(body);
      default: throw fail_('bad_request', 'Unknown action.');
    }
  } catch (err) {
    if (err && err.code) {
      const out = { ok: false, error: err.code, message: err.publicMessage || '' };
      if (err.data) Object.keys(err.data).forEach(function (k) { out[k] = err.data[k]; });
      return out;
    }
    console.error(err && err.stack ? err.stack : String(err));
    return { ok: false, error: 'server_error', message: 'Something went wrong. Please try again.' };
  }
}

// An error with a code the pages understand and a message safe to show.
function fail_(code, message, data) {
  const e = new Error(message || code);
  e.code = code;
  e.publicMessage = message || '';
  if (data) e.data = data;
  return e;
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

function placeKioskOrder_(body) {
  // A hidden field real people never fill in. Bots usually do.
  if (body.website) throw fail_('rejected', 'Could not place the order.');
  return createOrder_(body, 'kiosk');
}

// Shared by the public page (source "kiosk"), Greg's page (source "dm") and subscriptions
// (source "sub": the first box when someone subscribes, then one box a month).
// A subscription box is priced like an order from the order page (delivery, free delivery from
// 20), but at its plan's price per gel (body.unitPrice, set by this script, never by a page),
// with no discount code, no quantity limits and no collection time (Greg arranges it).
function createOrder_(body, source) {
  const kiosk = source === 'kiosk';
  const sub = source === 'sub';
  const customer = kiosk || sub;

  const name = clean_(body.name, 80);
  const contact = clean_(body.contact, 80);
  const email = clean_(body.email, 120);
  // The order page sends a door address in parts (street, suburb, city, postal code), so
  // The Courier Guy can price it. Greg's page and older pages send one line.
  const door = customer && body.collect !== true && body.ship !== 'locker' && body.door && typeof body.door === 'object'
    ? readDoor_(body.door) : null;
  const address = door ? doorLine_(door) : clean_(body.address, 300);
  const notes = clean_(body.notes, 300);
  const qty = Number(body.qty);
  const collect = body.collect === true;
  const collectAt = collect ? slotText_(body.collectAt) : '';
  const toLocker = !collect && body.ship === 'locker';
  // Greg picks the Pudo locker nearest the customer's address. Older pages sent a locker instead.
  const locker = toLocker ? clean_(body.address || body.locker, 300) : '';
  const requestId = /^[A-Za-z0-9_-]{8,64}$/.test(String(body.requestId || '')) ? String(body.requestId) : '';
  const codeText = sub ? '' : clean_(body.code, 30);

  if (!name) throw fail_('invalid', 'Please enter a name.');
  if (customer && !email) throw fail_('invalid', 'Please enter your email address so we can send your invoice.');
  if (email && !EMAIL_PATTERN.test(email)) throw fail_('invalid', 'That email address does not look right.');
  if (customer && toLocker && !locker) throw fail_('invalid', 'Please enter your address so we can pick the Pudo locker nearest to you.');
  if (door) {
    const missing = doorMissing_(door);
    if (missing) throw fail_('invalid', missing);
  }
  if (customer && !collect && !toLocker && !address) throw fail_('invalid', 'Please enter your delivery address.');
  if (kiosk && collect && !collectAt) throw fail_('invalid', 'Please pick a collection time.');
  if (!isFinite(qty) || Math.floor(qty) !== qty || qty < 1) throw fail_('invalid', 'Please choose a quantity of at least 1.');
  // How many of each flavour. An older page sends none: the order is kept without flavours.
  const flavours = readFlavours_(body.flavours, qty);
  // Greg can set the delivery fee for a DM order himself. Customers never can.
  const customFee = !kiosk && body.fee !== undefined && body.fee !== null && body.fee !== '' ? parseNumber_(body.fee, NaN) : null;
  if (customFee !== null && (!isFinite(customFee) || customFee < 0 || customFee > 100000)) {
    throw fail_('invalid', 'Delivery fee must be a number. Use 0 for free delivery.');
  }

  // The Courier Guy's price for a door address, asked before taking the lock because it
  // calls out to the courier. Usually it is the price the customer was just shown (cached).
  // null: no courier pricing (no key, or no address in parts). { quote: null }: it failed.
  let courier = null;
  if (door && courierKey_()) {
    const early = readTypedSettings_();
    if (courierFrom_(early)) {
      try {
        courier = { quote: courierQuote_(early, door, qty) };
      } catch (err) {
        courier = { quote: null };
      }
    }
  }

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    throw fail_('busy', 'We are busy right now. Please try again in a moment.');
  }

  let order;
  let settings;
  try {
    settings = readTypedSettings_();
    if (!settings.ready) throw fail_('not_ready', 'Ordering is not open yet.');
    if (!sub && qty < settings.minQty) throw fail_('invalid', 'The smallest order is ' + settings.minQty + '.');
    if (!sub && qty > settings.maxQty) throw fail_('invalid', 'The most you can order at once is ' + settings.maxQty + '.');
    // The price of one gel: the plan's price for a subscription box, otherwise the usual price.
    const unitPrice = sub ? round2_(Number(body.unitPrice)) : settings.price;
    if (!(unitPrice > 0)) throw fail_('invalid', 'That plan has no price.');

    const sheet = ordersSheet_();

    // The same request twice (a double tap, or a retry after a dropped
    // connection) returns the order that already exists instead of making another.
    if (requestId) {
      const existing = findByRequestId_(sheet, requestId);
      if (existing) return orderResponse_(existing, settings);
    }

    // Customers can only book a free time. Greg can put a DM order at any time, even a full one.
    if (kiosk && collect) {
      const free = freeSlots_(settings, sheet);
      if (!slotIsFree_(free, collectAt)) {
        throw fail_('slot_taken', 'That collection time has just been taken. Please pick another.', { config: publicConfig_(settings, free) });
      }
    }

    // With fees confirmed per order, a delivery from the order page is a request: the fee is
    // left blank and the total covers the sachets only, until Greg accepts it.
    // With Pudo on, the fee for an order from the order page comes from its box and Pudo size.
    const pudo = customer && settings.ship.on;
    const tier = pudo ? shipTier_(settings.ship, qty) : null;
    if (pudo && !tier) throw fail_('invalid', 'For more than ' + settings.ship.max + ' sachets, please send us a DM and we will arrange delivery.');
    // A code must be live when the order is placed. Free delivery leaves a collection as it is.
    const code = codeText ? findCode_(settings.codes, codeText) : null;
    if (codeText && !code) throw fail_('bad_code', 'The discount code ' + codeText.toUpperCase() + ' is not valid. Check it, or remove it to order without it.', { config: publicConfig_(settings, freeSlots_(settings, sheet)) });
    // A code for named customers: only their emails, once each. Greg's own DM orders are not limited.
    const codeProblem = kiosk && code ? codeCustomerProblem_(settings, sheet, code.code, email) : '';
    if (codeProblem) throw fail_('bad_code', codeProblem + ' Remove it to order without it.', { config: publicConfig_(settings, freeSlots_(settings, sheet)) });
    const freeDelivery = !!(code && code.delivery && !collect);
    const percent = code && !code.delivery ? code.percent : 0;
    // Free delivery (door or locker) for big orders. It works alongside a discount code.
    const freeShip = customer && !collect && settings.freeDeliveryFrom > 0 && qty >= settings.freeDeliveryFrom;
    // Fixed Pudo locker prices: charged straight away, up to the last one. Bigger orders are a request.
    const lockerRates = customer && toLocker && !pudo && !freeDelivery && !freeShip && settings.lockerFees.length > 0;
    const lockerFee = lockerRates ? lockerFeeFor_(settings.lockerFees, qty) : null;
    // Door delivery priced by The Courier Guy. If it could not be priced, Greg sets the fee.
    const courierFee = courier && courier.quote && !freeDelivery && !freeShip ? courier.quote.fee : null;
    const request = customer && !collect && !freeDelivery && !freeShip && (courier ? courierFee === null
      : !pudo && (lockerRates ? lockerFee === null : settings.quote));
    const fee = freeDelivery || freeShip ? 0 : courierFee !== null ? courierFee
      : courier ? 0
      : pudo ? (collect ? tier.collect : toLocker ? tier.locker : tier.door)
      : lockerFee !== null ? lockerFee
      : collect || request ? 0 : (customFee !== null ? round2_(customFee) : settings.fee);
    const totalCents = totalCents_(unitPrice, qty, fee, percent);
    const total = totalCents / 100;

    // The total the customer saw must still be the real total.
    if (customer && body.expectedTotal !== undefined && Math.round(Number(body.expectedTotal) * 100) !== totalCents) {
      if (courier && !freeDelivery && !freeShip) {
        throw fail_('quote_changed', courierFee === null
          ? 'We could not get a delivery price for your address just now. You can still order: we will email you the delivery fee.'
          : 'The delivery price for your address is now ' + money_(courierFee, settings.currency) + '. Check the new total, then place your order again.',
        { quote: courier.quote ? publicQuote_(courier.quote) : null });
      }
      throw fail_('price_changed', 'The price has just changed. Please check the new total.', { config: publicConfig_(settings, freeSlots_(settings, sheet)) });
    }

    if (kiosk) takeKioskSlot_();

    const number = nextNumber_(sheet);
    const invoice = settings.prefix + '-' + String(number).padStart(4, '0');
    const fixed = [
      invoice, nowString_(), source,
      safe_(name), safe_(contact), safe_(toLocker ? 'Pudo locker near: ' + locker : address), safe_(notes),
      qty, unitPrice, request ? '' : fee, total,
      request ? STATUS.REQUESTED : STATUS.AWAITING, '', '', requestId,
      safe_(email), '', collect ? 'yes' : '', '', collectAt,
      code ? code.code : '', percent, freeDelivery ? 'yes' : ''
    ];
    const row = layout_(fixed, flavourCells_(flavours), '');
    writeRow_(sheet, sheet.getLastRow() + 1, row);
    SpreadsheetApp.flush();
    order = rowToOrder_(row);
  } finally {
    lock.releaseLock();
  }

  // An order from the order page with a price is paid on the page (card switched on).
  // Greg is only told about it once it is paid (or the customer picks bank transfer), so an
  // order someone never pays for doesn't get packed. The courier price is kept for that email.
  // A subscription box is paid the same way, on the page or from the link in its email.
  const payOnPage = customer && cardAllowed_(order) && !!paystackKey_();
  const quote = courier && courier.quote && order.status === STATUS.AWAITING && !order.freeDelivery ? courier.quote : null;
  if (customer && payOnPage && order.status === STATUS.AWAITING) {
    if (quote) PropertiesService.getScriptProperties().setProperty('ALERT_' + order.invoice, JSON.stringify({ quote: quote }));
  } else if (customer) {
    sendAlert_(order, settings, quote);
  }
  // A request gets no email yet: the invoice goes out when Greg accepts it.
  // An order paid on the page gets no unpaid invoice: the paid invoice is emailed once the
  // payment is confirmed. A subscription box gets its own "your box is ready" email instead.
  const emailed = !sub && order.email && order.status === STATUS.AWAITING && !payOnPage ? emailInvoice_(order, settings) : undefined;
  return orderResponse_(order, settings, emailed);
}

// emailed: true or false when an invoice email was attempted, left out otherwise.
// A new request gets no bank details: there is nothing to pay until the fee is set.
function orderResponse_(order, s, emailed) {
  const request = order.status === STATUS.REQUESTED;
  return {
    ok: true,
    emailed: emailed,
    order: order,
    brand: s.brand,
    product: s.product,
    currency: s.currency,
    collectNote: s.collectNote,
    bank: request ? null : s.bank,
    paymentNote: request ? '' : s.paymentNote
  };
}

function listOrders_() {
  const sheet = ordersSheet_();
  const last = sheet.getLastRow();
  let orders = [];
  if (last >= 2) {
    const first = Math.max(2, last - MAX_ORDERS_LISTED + 1);
    orders = sheet.getRange(first, 1, last - first + 1, HEADERS.length).getValues()
      .filter(function (r) { return str_(r[COL.INVOICE]) !== ''; })
      .map(rowToOrder_);
  }
  return { ok: true, orders: orders, config: adminConfig_(readTypedSettings_()), emailsLeft: MailApp.getRemainingDailyQuota() };
}

// ---------------------------------------------------------------------------
// Review requests (the Reviews tab on Greg's admin page)
// ---------------------------------------------------------------------------
//
// Greg picks customers and sends them an email asking how the gels were. The email has five
// stars: each opens the review page (supajuice/feedback) with those stars and the customer's
// email already filled in. A promo code can be added to the email: it is only written into the
// email, so it must already be set up as a discount code on the Settings tab.
//
// Who was asked is kept in the "Review requests" tab of this Sheet. Who has reviewed is READ from
// the Supa Juice Feedback Sheet (Script property FEEDBACK_SHEET_ID: its address or ID). Nothing
// is ever written to the Feedback Sheet. Every email has a link to stop review emails (POPIA).

const REQUESTS_TAB = 'Review requests';
const REQUEST_HEADERS = ['Sent', 'Email', 'Name', 'Invoice', 'Code', 'Token', 'Opted out'];
const RQ = { SENT: 0, EMAIL: 1, NAME: 2, INVOICE: 3, CODE: 4, TOKEN: 5, OPTED: 6 };
const REVIEW_PAGE = 'https://supajuice.co.za/feedback/';
const MAX_REVIEW_SENDS = 40; // per press of Send

function requestsSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(REQUESTS_TAB);
  if (!sheet) {
    sheet = ss.insertSheet(REQUESTS_TAB);
    sheet.getRange(1, 1, 1, REQUEST_HEADERS.length).setValues([REQUEST_HEADERS]);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function requestRows_() {
  const sheet = requestsSheet_();
  const last = sheet.getLastRow();
  return last >= 2 ? sheet.getRange(2, 1, last - 1, REQUEST_HEADERS.length).getValues() : [];
}

// Everyone with a paid or delivered order and an email, newest order first, by email.
function buyers_() {
  const sheet = ordersSheet_();
  const last = sheet.getLastRow();
  const rows = last >= 2 ? sheet.getRange(2, 1, last - 1, HEADERS.length).getValues() : [];
  const by = {};
  rows.forEach(function (r) {
    const o = rowToOrder_(r);
    if (o.status !== STATUS.PAID && o.status !== STATUS.DELIVERED) return;
    const email = o.email.toLowerCase();
    if (!EMAIL_PATTERN.test(email)) return;
    const when = cellText_(r[COL.DELIVERED]) || cellText_(r[COL.PAID]) || cellText_(r[COL.CREATED]);
    const b = by[email] || (by[email] = { email: email, name: o.name, orders: 0, sachets: 0, lastInvoice: '', lastBought: '' });
    b.orders += 1;
    b.sachets += o.qty;
    if (when >= b.lastBought) {
      b.lastBought = when;
      b.lastInvoice = o.invoice;
      b.name = o.name;
    }
  });
  return by;
}

function feedbackSheetId_() {
  const raw = str_(PropertiesService.getScriptProperties().getProperty('FEEDBACK_SHEET_ID'));
  const m = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(raw);
  return m ? m[1] : raw;
}

// Reviews from the Feedback Sheet, by email: { connected, message, by: { email: { stars, on } } }.
// Only read. Columns are found by their headers.
function reviewsByEmail_() {
  const id = feedbackSheetId_();
  if (!id) return { connected: false, message: 'Add FEEDBACK_SHEET_ID in Script properties to see who has reviewed.', by: {} };
  let sheet;
  try {
    sheet = SpreadsheetApp.openById(id).getSheetByName('Reviews');
  } catch (err) {
    return { connected: false, message: 'Could not open the Feedback Sheet. Check FEEDBACK_SHEET_ID in Script properties.', by: {} };
  }
  if (!sheet) return { connected: false, message: 'The Feedback Sheet has no Reviews tab.', by: {} };
  const last = sheet.getLastRow();
  const width = sheet.getLastColumn();
  const by = {};
  if (last < 2 || width < 1) return { connected: true, message: '', by: by };
  const head = sheet.getRange(1, 1, 1, width).getValues()[0].map(str_);
  const c = { on: head.indexOf('Received'), stars: head.indexOf('Stars'), email: head.indexOf('Email') };
  if (c.email < 0) return { connected: false, message: 'The Feedback Sheet\'s Reviews tab has no Email column.', by: {} };
  sheet.getRange(2, 1, last - 1, width).getValues().forEach(function (r) {
    const email = str_(r[c.email]).toLowerCase();
    if (!email) return;
    const on = c.on < 0 ? '' : cellText_(r[c.on]);
    if (!by[email] || on >= by[email].on) by[email] = { stars: c.stars < 0 ? 0 : Number(r[c.stars]) || 0, on: on };
  });
  return { connected: true, message: '', by: by };
}

// The list for the Reviews tab: every buyer, with whether they were asked and whether they reviewed.
// status: 'not_asked', 'asked', 'reviewed' or 'opted_out'.
function reviewPanel_() {
  const buyers = buyers_();
  const asked = {};
  requestRows_().forEach(function (r) {
    const email = str_(r[RQ.EMAIL]).toLowerCase();
    if (!email) return;
    const a = asked[email] || (asked[email] = { times: 0, last: '', codes: [], optedOut: '' });
    a.times += 1;
    const sent = cellText_(r[RQ.SENT]);
    if (sent >= a.last) a.last = sent;
    const code = str_(r[RQ.CODE]);
    if (code && a.codes.indexOf(code) === -1) a.codes.push(code);
    const opted = cellText_(r[RQ.OPTED]);
    if (opted) a.optedOut = opted;
  });
  const reviews = reviewsByEmail_();
  const customers = Object.keys(buyers).map(function (email) {
    const b = buyers[email];
    const a = asked[email] || { times: 0, last: '', codes: [], optedOut: '' };
    const rv = reviews.by[email] || null;
    return {
      email: email, name: b.name, orders: b.orders, sachets: b.sachets, lastInvoice: b.lastInvoice, lastBought: b.lastBought,
      asked: a.times, askedOn: a.last, codes: a.codes, optedOut: a.optedOut,
      reviewedOn: rv ? rv.on : '', stars: rv ? rv.stars : 0,
      status: a.optedOut ? 'opted_out' : rv ? 'reviewed' : a.times ? 'asked' : 'not_asked'
    };
  }).sort(function (x, y) { return x.lastBought < y.lastBought ? 1 : x.lastBought > y.lastBought ? -1 : 0; });
  return {
    ok: true,
    customers: customers,
    reviewsConnected: reviews.connected,
    reviewsMessage: reviews.message,
    defaults: reviewDefaults_(),
    emailsLeft: MailApp.getRemainingDailyQuota()
  };
}

function reviewDefaults_() {
  const out = {};
  Object.keys(REVIEW_WORDS).forEach(function (k) { out[k] = REVIEW_WORDS[k].text; });
  return out;
}

function cleanCode_(v) {
  const code = str_(v).toUpperCase();
  if (!code) return '';
  if (!/^[A-Z0-9]{3,20}$/.test(code)) throw fail_('invalid', 'A promo code is 3 to 20 letters or digits: ' + code.slice(0, 20));
  return code;
}

// The words Greg can change on the Reviews tab. {name} is the customer's first name.
// The stars, the button and the "don't ask me again" link are always there and can't be changed.
const REVIEW_WORDS = {
  subject: { text: 'How were your {brand} gels?', max: 120 },
  heading: { text: 'How were your gels?', max: 80 },
  message: { text: 'Hi {name}, thank you for ordering from us. Tap a star to tell us how they were. It takes a minute, and it helps other people pick their gels.', max: 1200 },
  codeLine: { text: 'As a thank you for your order, here\'s a code for next time:', max: 200 }
};

// The words to use: what Greg typed (plain text, trimmed, no longer than allowed), or the default.
function reviewWords_(given) {
  const out = {};
  Object.keys(REVIEW_WORDS).forEach(function (k) {
    let t = given && typeof given[k] === 'string' ? given[k] : '';
    t = t.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F\u2028\u2029]+/g, ' ').trim();
    if (k !== 'message') t = t.replace(/\s*\n\s*/g, ' ');
    if (t.length > REVIEW_WORDS[k].max) throw fail_('invalid', 'The ' + ({ subject: 'subject', heading: 'heading', message: 'message', codeLine: 'line above the code' })[k] + ' is too long: at most ' + REVIEW_WORDS[k].max + ' characters.');
    out[k] = t || REVIEW_WORDS[k].text;
  });
  return out;
}

// {name} and {brand} filled in. With no first name, "Hi {name}," becomes "Hi,".
function fillWords_(text, first, brand) {
  return String(text)
    .replace(/\s*\{name\}/g, first ? ' ' + first : '')
    .replace(/^ /, '')
    .replace(/\{brand\}/g, brand);
}

// The review email for one customer. token: for the "stop these emails" link. words: from reviewWords_.
function reviewEmail_(c, code, token, s, words) {
  words = words || reviewWords_({});
  const first = String(c.name || '').trim().split(/\s+/)[0];
  const say = function (k) { return fillWords_(words[k], first, s.brand); };
  const page = function (stars) {
    // After # the browser keeps it to itself: the email never reaches a server or a log.
    return REVIEW_PAGE + '#review&stars=' + stars + '&email=' + encodeURIComponent(c.email);
  };
  const stop = ScriptApp.getService().getUrl() + '?action=noreviews&t=' + encodeURIComponent(token);
  const subject = say('subject');
  const blue = '#1340c8';
  const stars = [1, 2, 3, 4, 5].map(function (n) {
    return '<a href="' + esc_(page(n)) + '" title="' + n + ' star' + (n > 1 ? 's' : '') + '" ' +
      'style="color:#f7931e;text-decoration:none;font-size:40px;line-height:1;padding:0 3px">&#9733;</a>';
  }).join('');
  const html = [
    '<div style="background:#fff8db;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#0e1a3d">',
    '<div style="max-width:520px;margin:0 auto;background:#ffffff;border:3px solid ' + blue + ';border-radius:16px;padding:28px 24px">',
    '<p style="margin:0 0 4px;font-size:13px;font-weight:bold;letter-spacing:1px;color:' + blue + '">' + esc_(s.brand.toUpperCase()) + '</p>',
    '<h1 style="margin:0 0 14px;font-size:24px;line-height:1.25;color:' + blue + '">' + esc_(say('heading')) + '</h1>',
    say('message').split(/\n\s*\n/).map(function (para) {
      return '<p style="margin:0 0 18px;font-size:16px;line-height:1.5">' + esc_(para).replace(/\n/g, '<br>') + '</p>';
    }).join(''),
    '<p style="margin:0 0 6px;text-align:center">' + stars + '</p>',
    '<p style="margin:0 0 20px;text-align:center;font-size:13px;color:#5b6383">1 star: not for me &nbsp;·&nbsp; 5 stars: love them</p>',
    '<p style="margin:0 0 4px;text-align:center"><a href="' + esc_(page(0)) + '" style="display:inline-block;background:' + blue + ';color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:999px">Write a review</a></p>',
    code ? '<div style="margin:24px 0 0;padding:14px 16px;background:#fff1b8;border-radius:12px;text-align:center;font-size:15px;line-height:1.5">' +
      esc_(say('codeLine')) + '<br><strong style="font-size:20px;letter-spacing:1px;color:' + blue + '">' + esc_(code) + '</strong></div>' : '',
    '</div>',
    '<p style="max-width:520px;margin:16px auto 0;font-size:12px;line-height:1.5;color:#5b6383;text-align:center">',
    'We asked because you ordered from ' + esc_(s.brand) + (c.lastInvoice ? ' (' + esc_(c.lastInvoice) + ')' : '') + '. ',
    '<a href="' + esc_(stop) + '" style="color:#5b6383">Don\'t ask me for reviews again</a></p>',
    '</div>'
  ].join('');
  const text = say('heading') + '\n\n' + say('message') + '\n\n' +
    'Leave a review here: ' + page(0) + '\n\n' +
    (code ? say('codeLine') + ' ' + code + '\n\n' : '') +
    'Don\'t want review emails? ' + stop + '\n';
  return { subject: subject, html: html, text: text };
}

// A preview of the email for one customer, without sending anything.
function previewReview_(body) {
  const email = str_(body.email).toLowerCase();
  const buyer = buyers_()[email];
  if (!buyer) throw fail_('not_found', 'Pick someone from the list to preview their email.');
  const mail = reviewEmail_(buyer, cleanCode_(body.code), 'preview', readTypedSettings_(), reviewWords_(body.words));
  return { ok: true, subject: mail.subject, html: mail.html, defaults: reviewDefaults_() };
}

// Sends the review email to each { email, code } in body.list. Only to buyers, never to anyone
// who opted out, and never more than the day's email quota. Notes each one in Review requests.
function sendReviews_(body) {
  const list = Array.isArray(body.list) ? body.list : [];
  if (!list.length) throw fail_('invalid', 'Pick at least one person.');
  if (list.length > MAX_REVIEW_SENDS) throw fail_('invalid', 'Send to at most ' + MAX_REVIEW_SENDS + ' people at a time.');
  const wanted = list.map(function (x) { return { email: str_(x && x.email).toLowerCase(), code: cleanCode_(x && x.code) }; });
  const words = reviewWords_(body.words);
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    throw fail_('busy', 'Busy right now. Please try again.');
  }
  const results = [];
  try {
    const s = readTypedSettings_();
    const panel = reviewPanel_();
    const by = {};
    panel.customers.forEach(function (c) { by[c.email] = c; });
    const sheet = requestsSheet_();
    const done = {};
    wanted.forEach(function (w) {
      const c = by[w.email];
      if (done[w.email]) return;
      done[w.email] = true;
      if (!c) return results.push({ email: w.email, ok: false, reason: 'Not a customer with a paid order.' });
      if (c.status === 'opted_out') return results.push({ email: w.email, ok: false, reason: 'Asked not to get review emails.' });
      if (MailApp.getRemainingDailyQuota() < 1) return results.push({ email: w.email, ok: false, reason: 'No emails left today.' });
      const token = newKey_().slice(0, 32);
      const mail = reviewEmail_(c, w.code, token, s, words);
      try {
        const message = { to: c.email, subject: mail.subject, body: mail.text, htmlBody: mail.html, name: s.brand };
        if (EMAIL_PATTERN.test(s.alertEmail)) message.replyTo = s.alertEmail;
        MailApp.sendEmail(message);
      } catch (err) {
        console.error('Review email failed for ' + c.email + ': ' + err);
        return results.push({ email: w.email, ok: false, reason: 'The email could not be sent.' });
      }
      const row = sheet.getLastRow() + 1;
      setFormats_(sheet.getRange(row, 1, 1, REQUEST_HEADERS.length), [REQUEST_HEADERS.map(function () { return '@'; })])
        .setValues([[nowString_(), c.email, c.name, c.lastInvoice, w.code, token, '']]);
      results.push({ email: w.email, ok: true });
    });
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  return { ok: true, results: results, sent: results.filter(function (r) { return r.ok; }).length, emailsLeft: MailApp.getRemainingDailyQuota() };
}

// The "Don't ask me for reviews again" link. Marks every request to that email as opted out.
function noReviews_(token) {
  const t = str_(token);
  let done = false;
  if (/^[A-Za-z0-9]{16,64}$/.test(t)) {
    const lock = LockService.getScriptLock();
    try {
      lock.waitLock(20000);
      const sheet = requestsSheet_();
      const rows = requestRows_();
      let email = '';
      rows.forEach(function (r) { if (str_(r[RQ.TOKEN]) === t) email = str_(r[RQ.EMAIL]).toLowerCase(); });
      if (email) {
        const now = nowString_();
        rows.forEach(function (r, i) {
          if (str_(r[RQ.EMAIL]).toLowerCase() === email && !cellText_(r[RQ.OPTED])) {
            setFormats_(sheet.getRange(i + 2, RQ.OPTED + 1), [['@']]).setValue(now);
          }
        });
        SpreadsheetApp.flush();
        done = true;
      }
    } catch (err) {
      console.error('Opt-out failed: ' + err);
    } finally {
      lock.releaseLock();
    }
  }
  const brand = esc_(readTypedSettings_().brand);
  const message = done
    ? 'Done. You won\'t get review emails from ' + brand + ' again.'
    : 'That link didn\'t work. Reply to our email and we\'ll take you off the list.';
  return HtmlService.createHtmlOutput(
    '<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:48px auto;padding:0 16px;color:#0e1a3d">' +
    '<h1 style="color:#1340c8;font-size:22px">' + brand + '</h1><p style="font-size:16px;line-height:1.5">' + message + '</p></div>'
  ).setTitle(readTypedSettings_().brand);
}

/** Checks the review setup: the Feedback Sheet can be read. Run once after adding FEEDBACK_SHEET_ID. */
function checkReviews() {
  const r = reviewsByEmail_();
  Logger.log(r.connected ? 'Connected to the Feedback Sheet: ' + Object.keys(r.by).length + ' people have reviewed.' : r.message);
  Logger.log('Emails left today: ' + MailApp.getRemainingDailyQuota());
}

// ---------------------------------------------------------------------------
// Insights: read only, for the dashboard (supa-juice-insights)
// ---------------------------------------------------------------------------

// Every order, oldest first, with only what the charts need. Never a customer's name, email,
// phone number, address or order notes: each customer is a number (C1, C2, ...) in the order
// they first ordered, so repeat customers can still be counted. Nothing is changed.
function insights_() {
  const sheet = ordersSheet_();
  const last = sheet.getLastRow();
  const rows = last >= 2 ? sheet.getRange(2, 1, last - 1, HEADERS.length).getValues() : [];
  const orders = rows.filter(function (r) { return str_(r[COL.INVOICE]) !== ''; }).map(function (r) {
    const o = rowToOrder_(r);
    return {
      row: r,
      order: o,
      created: cellText_(r[COL.CREATED])
    };
  }).sort(function (a, b) { return a.created < b.created ? -1 : a.created > b.created ? 1 : 0; });

  const ids = {};
  const out = orders.map(function (x) {
    const o = x.order;
    const r = x.row;
    const who = o.email ? o.email.toLowerCase() : 'name:' + o.name.toLowerCase();
    if (!ids[who]) ids[who] = 'C' + (Object.keys(ids).length + 1);
    return {
      invoice: o.invoice,
      created: x.created,
      source: o.source,
      qty: o.qty,
      price: o.price,
      fee: o.fee,
      total: o.total,
      status: o.status,
      paidOn: cellText_(r[COL.PAID]),
      deliveredOn: cellText_(r[COL.DELIVERED]),
      collect: yes_(r[COL.COLLECT]),
      code: o.code,
      discountPct: o.discountPct,
      freeDelivery: yes_(r[COL.FREE_DELIVERY]),
      flavours: o.flavours,
      customer: ids[who],
      card: /Paid by card \(Paystack/.test(o.notes)
    };
  });
  return { ok: true, orders: out, today: nowString_().slice(0, 10) };
}

// A cell as text. Dates (a table column typed as a date) come back as "2026-11-12 10:00".
function cellText_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm');
  return str_(v);
}

// "yes", or a ticked checkbox (a table column typed as a checkbox).
function yes_(v) {
  return v === true || str_(v).toLowerCase() === 'yes';
}

function setStatus_(body) {
  const invoice = clean_(body.invoice, 32);
  const target = String(body.status || '');
  if (!TRANSITIONS[target]) throw fail_('invalid', 'Unknown status.');

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    throw fail_('busy', 'Busy right now. Please try again.');
  }
  let order;
  let sendPaidInvoice = false;
  let sendCancel = false;
  try {
    const sheet = ordersSheet_();
    const rowNum = findRow_(sheet, invoice);
    if (!rowNum) throw fail_('not_found', 'Order ' + invoice + ' was not found.');

    const row = sheet.getRange(rowNum, 1, 1, HEADERS.length).getValues()[0];
    const current = str_(row[COL.STATUS]);
    if (current === target) return { ok: true, order: rowToOrder_(row) };
    if ((TRANSITIONS[current] || []).indexOf(target) === -1) {
      throw fail_('invalid', 'An order that is ' + current + ' cannot be changed to ' + target + '.');
    }

    const now = nowString_();
    row[COL.STATUS] = target;
    if (target === STATUS.AWAITING) {
      row[COL.PAID] = '';
      row[COL.DELIVERED] = '';
    } else if (target === STATUS.PAID) {
      if (current === STATUS.AWAITING) row[COL.PAID] = now; // back from Delivered keeps the original date
      row[COL.DELIVERED] = '';
    } else if (target === STATUS.DELIVERED) {
      row[COL.DELIVERED] = now;
    }
    sheet.getRange(rowNum, COL.STATUS + 1, 1, 3).setValues([[row[COL.STATUS], row[COL.PAID], row[COL.DELIVERED]]]);
    // Back to waiting for payment: the parcel cannot be at the courier any more.
    if (target === STATUS.AWAITING && str_(row[COL.COURIER])) {
      row[COL.COURIER] = '';
      sheet.getRange(rowNum, COL.COURIER + 1).setValue('');
    }
    SpreadsheetApp.flush();
    order = rowToOrder_(row);
    // Only a fresh payment sends the paid invoice. Undoing "delivered" does not send it again.
    sendPaidInvoice = current === STATUS.AWAITING && target === STATUS.PAID && !!order.email;
    // A paid collection already has an invite in the customer's calendar. Cancelling removes it.
    sendCancel = current === STATUS.PAID && target === STATUS.CANCELLED && !!order.email && hasInvite_(order);
  } finally {
    lock.releaseLock();
  }
  const out = { ok: true, order: order };
  if (sendPaidInvoice) {
    const s = readTypedSettings_();
    out.emailed = emailInvoice_(order, s, hasInvite_(order) ? [inviteBlob_(order, s, 'REQUEST')] : []);
  }
  if (sendCancel) out.emailed = emailInvite_(order, readTypedSettings_(), 'cancel');
  return out;
}

// Greg has dropped a paid delivery order at the courier (or a Pudo locker). The order stays
// Paid until it is marked delivered; the customer is emailed that it is on its way. Doing it
// again for the same order changes nothing and sends nothing. undo: true takes it back off,
// without an email, for a tap by mistake.
function courierDrop_(body) {
  const invoice = clean_(body.invoice, 32);
  const undo = body.undo === true;
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    throw fail_('busy', 'Busy right now. Please try again.');
  }
  let order;
  let send = false;
  try {
    const sheet = ordersSheet_();
    const rowNum = findRow_(sheet, invoice);
    if (!rowNum) throw fail_('not_found', 'Order ' + invoice + ' was not found.');
    const row = sheet.getRange(rowNum, 1, 1, HEADERS.length).getValues()[0];
    order = rowToOrder_(row);
    if (order.collect) throw fail_('invalid', 'Order ' + order.invoice + ' is collected, not sent with a courier.');
    if (undo) {
      if (order.status !== STATUS.PAID) throw fail_('invalid', 'Order ' + order.invoice + ' is ' + order.status + '. Only paid orders can be changed.');
      if (!order.courierOn) return { ok: true, order: order };
      row[COL.COURIER] = '';
    } else {
      if (order.status !== STATUS.PAID) {
        throw fail_('invalid', 'Order ' + order.invoice + ' is ' + order.status + '. Only paid orders can be dropped at the courier.');
      }
      if (order.courierOn) return { ok: true, order: order };
      row[COL.COURIER] = nowString_();
      send = EMAIL_PATTERN.test(order.email);
    }
    setFormats_(sheet.getRange(rowNum, COL.COURIER + 1), [['@']]).setValue(row[COL.COURIER]);
    SpreadsheetApp.flush();
    order = rowToOrder_(row);
  } finally {
    lock.releaseLock();
  }
  const out = { ok: true, order: order };
  if (send) out.emailed = emailCourier_(order, readTypedSettings_());
  return out;
}

function courierText_(o, s) {
  const locker = /^Pudo locker near:/i.test(o.address);
  const what = o.qty + ' x ' + s.product + (flavourText_(o) ? ' (' + flavourText_(o) + ')' : '');
  const lines = [
    'Hi ' + o.name + ',',
    '',
    'Good news: your ' + s.brand + ' order has been dropped at the courier and is on its way to you.',
    '',
    'What:   ' + what,
    (locker ? 'To:     the Pudo locker nearest ' + o.address.replace(/^Pudo locker near:\s*/i, '') : 'To:     ' + o.address),
    'Order:  ' + o.invoice,
    '',
    locker
      ? 'Pudo will send you a message with your collection code once it is in the locker.'
      : 'The courier will be in touch if they need anything for the delivery.',
    'When it arrives, pop the gels in the freezer.',
    '',
    'Any questions? Just reply to this email.',
    '',
    'Thanks for your order!',
    s.brand
  ];
  return lines.join('\n');
}

// Returns true when sent. Never throws.
function emailCourier_(o, s) {
  try {
    if (MailApp.getRemainingDailyQuota() < 1) throw new Error('the daily email quota is used up');
    const message = {
      to: o.email,
      subject: 'Your ' + s.brand + ' order is on its way (' + o.invoice + ')',
      body: courierText_(o, s),
      name: s.brand
    };
    // Mail comes from the account that deployed the script. Replies go to Greg.
    if (EMAIL_PATTERN.test(s.alertEmail)) message.replyTo = s.alertEmail;
    MailApp.sendEmail(message);
    return true;
  } catch (err) {
    console.error('Courier email failed for ' + o.invoice + ': ' + err);
    return false;
  }
}

// Greg sends the invoice again, for example when the customer cannot find it.
function sendInvoice_(body) {
  const invoice = clean_(body.invoice, 32);
  const sheet = ordersSheet_();
  const rowNum = findRow_(sheet, invoice);
  if (!rowNum) throw fail_('not_found', 'Order ' + invoice + ' was not found.');
  const order = rowToOrder_(sheet.getRange(rowNum, 1, 1, HEADERS.length).getValues()[0]);
  if (!order.email) throw fail_('invalid', 'Order ' + order.invoice + ' has no email address.');
  if (order.status === STATUS.CANCELLED) throw fail_('invalid', 'Order ' + order.invoice + ' is cancelled.');
  if (order.status === STATUS.REQUESTED) throw fail_('invalid', 'Order ' + order.invoice + ' is a new request. Accept it first to send the invoice.');
  if (!emailInvoice_(order, readTypedSettings_())) {
    throw fail_('email_failed', 'The invoice email could not be sent. Please try again later.');
  }
  return { ok: true, order: order, emailed: true };
}

// Greg changes an order that is still waiting for payment: the customer's details, the quantity,
// delivery or collection, and the price and fee for this order (for example a discount).
// The invoice number stays the same and the total is worked out again here.
function editOrder_(body) {
  const invoice = clean_(body.invoice, 32);
  const name = clean_(body.name, 80);
  const contact = clean_(body.contact, 80);
  const email = clean_(body.email, 120);
  const address = clean_(body.address, 300);
  const notes = clean_(body.notes, 300);
  const qty = Number(body.qty);
  const collect = body.collect === true;
  const price = parseNumber_(body.price, NaN);
  const fee = collect ? 0 : parseNumber_(body.fee, NaN);
  // Left out by an older admin page: the collection time stays as it is.
  const keepTime = body.collectAt === undefined;
  const collectAt = collect && !keepTime ? slotText_(body.collectAt) : '';

  if (!name) throw fail_('invalid', 'Please enter a name.');
  if (email && !EMAIL_PATTERN.test(email)) throw fail_('invalid', 'That email address does not look right.');
  if (!isFinite(qty) || Math.floor(qty) !== qty || qty < 1) throw fail_('invalid', 'Please choose a quantity of at least 1.');
  if (!isFinite(price) || price < 0 || price > 100000) throw fail_('invalid', 'Price per sachet must be a number, for example 40.');
  // Left out by an older admin page: the flavours stay as they are, if they still add up.
  const keepFlavours = body.flavours === undefined;
  const flavours = keepFlavours ? null : readFlavours_(body.flavours, qty);

  const settings = readTypedSettings_();
  if (qty < settings.minQty) throw fail_('invalid', 'The smallest order is ' + settings.minQty + '.');
  if (qty > settings.maxQty) throw fail_('invalid', 'The most one order can include is ' + settings.maxQty + '.');

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    throw fail_('busy', 'Busy right now. Please try again.');
  }
  let order;
  try {
    const sheet = ordersSheet_();
    const rowNum = findRow_(sheet, invoice);
    if (!rowNum) throw fail_('not_found', 'Order ' + invoice + ' was not found.');
    const row = sheet.getRange(rowNum, 1, 1, HEADERS.length).getValues()[0];
    const status = str_(row[COL.STATUS]);
    if (status !== STATUS.AWAITING && status !== STATUS.REQUESTED) {
      throw fail_('invalid', 'Order ' + str_(row[COL.INVOICE]) + ' is ' + status + '. Only new requests and orders waiting for payment can be edited.');
    }
    // A request keeps its fee blank: the fee is set when Greg accepts it.
    const request = status === STATUS.REQUESTED;
    if (!request && (!isFinite(fee) || fee < 0 || fee > 100000)) {
      throw fail_('invalid', 'Delivery fee must be a number. Use 0 for free delivery.');
    }

    const unit = round2_(price);
    const delivery = request ? 0 : round2_(fee);
    // A discount code's percent stays with the order, so it still applies to the new price.
    const total = totalCents_(unit, qty, delivery, Number(row[COL.DISCOUNT]) || 0) / 100;
    row[COL.NAME] = safe_(name);
    row[COL.CONTACT] = safe_(contact);
    row[COL.ADDRESS] = safe_(address);
    row[COL.NOTES] = safe_(notes);
    row[COL.QTY] = qty;
    row[COL.PRICE] = unit;
    row[COL.FEE] = request ? '' : delivery;
    row[COL.TOTAL] = total;
    row[COL.EMAIL] = safe_(email);
    row[COL.COLLECT] = collect ? 'yes' : '';
    row[COL.COLLECT_AT] = collect ? (keepTime ? str_(row[COL.COLLECT_AT]) : collectAt) : '';
    const kept = keepFlavours ? flavoursOf_(row) : null;
    flavourCells_(keepFlavours ? (kept && flavourSum_(kept) === qty ? kept : null) : flavours)
      .forEach(function (v, i) { row[flavourCol_(i)] = v; });
    row[COL.EDITED] = nowString_();
    // The whole row is written back with its formats, which also fills in columns older rows lack.
    setFormats_(sheet.getRange(rowNum, 1, 1, HEADERS.length), [FORMATS]).setValues([row]);
    SpreadsheetApp.flush();
    order = rowToOrder_(row);
  } finally {
    lock.releaseLock();
  }
  const out = { ok: true, order: order };
  if (body.sendInvoice === true && order.email && order.status === STATUS.AWAITING) out.emailed = emailInvoice_(order, settings);
  return out;
}

// ---------------------------------------------------------------------------
// Several orders at once
// ---------------------------------------------------------------------------

const BULK_MAX = 50;
const BULK_OPS = ['paid', 'courier', 'delivered', 'cancel', 'reopen', 'decline', 'email', 'message'];

// Greg ticks orders and picks one action for all of them. Each order is done on its own, like
// the single actions, so one that cannot be changed does not stop the rest. Before anything
// changes, the emails it would send are checked against what Google still allows today.
function bulk_(body) {
  const op = String(body.op || '');
  if (BULK_OPS.indexOf(op) === -1) throw fail_('bad_request', 'Unknown action.');
  const invoices = (Array.isArray(body.invoices) ? body.invoices : [])
    .map(function (v) { return clean_(v, 32); })
    .filter(function (v, i, all) { return v && all.indexOf(v) === i; });
  if (!invoices.length) throw fail_('invalid', 'Pick at least one order.');
  if (invoices.length > BULK_MAX) throw fail_('invalid', 'Pick at most ' + BULK_MAX + ' orders at a time.');
  const reason = clean_(body.reason, 300);
  const subject = clean_(body.subject, 120);
  const message = cleanMessage_(body.message, 2000);
  if (op === 'message' && !message) throw fail_('invalid', 'Write the message to send.');

  const sheet = ordersSheet_();
  const needed = invoices.filter(function (invoice) {
    const rowNum = findRow_(sheet, invoice);
    return rowNum && emailsFor_(op, rowToOrder_(sheet.getRange(rowNum, 1, 1, HEADERS.length).getValues()[0]));
  }).length;
  const left = MailApp.getRemainingDailyQuota();
  if (needed > left) {
    throw fail_('quota', 'This would send ' + needed + ' emails, but only ' + left + ' can be sent today. Pick fewer orders, or try again tomorrow.', { emailsLeft: left });
  }

  const results = invoices.map(function (invoice) {
    try {
      let out;
      if (op === 'paid') out = setStatus_({ invoice: invoice, status: STATUS.PAID });
      else if (op === 'courier') out = courierDrop_({ invoice: invoice });
      else if (op === 'delivered') out = setStatus_({ invoice: invoice, status: STATUS.DELIVERED });
      else if (op === 'cancel') out = setStatus_({ invoice: invoice, status: STATUS.CANCELLED });
      else if (op === 'reopen') out = setStatus_({ invoice: invoice, status: STATUS.AWAITING });
      else if (op === 'decline') out = declineOrder_({ invoice: invoice, reason: reason });
      else if (op === 'email') out = sendInvoice_({ invoice: invoice });
      else out = messageOrder_(invoice, subject, message);
      return { invoice: invoice, ok: true, order: out.order, emailed: out.emailed };
    } catch (err) {
      if (!err.code) console.error(err && err.stack ? err.stack : String(err));
      return { invoice: invoice, ok: false, message: err.code ? err.publicMessage : 'Something went wrong with this order.' };
    }
  });
  return { ok: true, results: results, emailsLeft: MailApp.getRemainingDailyQuota() };
}

// Whether an action sends this customer an email. The same rules as the single actions.
function emailsFor_(op, o) {
  if (!EMAIL_PATTERN.test(o.email)) return false;
  if (op === 'paid') return o.status === STATUS.AWAITING;
  if (op === 'courier') return o.status === STATUS.PAID && !o.collect && !o.courierOn;
  if (op === 'decline') return o.status === STATUS.REQUESTED;
  if (op === 'cancel') return o.status === STATUS.PAID && hasInvite_(o);
  if (op === 'email') return o.status !== STATUS.CANCELLED && o.status !== STATUS.REQUESTED;
  return op === 'message';
}

// Greg's own message to the customer of one order, for example "Collection moves to 18:00 today".
function messageOrder_(invoice, subject, message) {
  const sheet = ordersSheet_();
  const rowNum = findRow_(sheet, invoice);
  if (!rowNum) throw fail_('not_found', 'Order ' + invoice + ' was not found.');
  const order = rowToOrder_(sheet.getRange(rowNum, 1, 1, HEADERS.length).getValues()[0]);
  if (!EMAIL_PATTERN.test(order.email)) throw fail_('invalid', 'Order ' + order.invoice + ' has no email address.');
  if (!emailMessage_(order, subject, message, readTypedSettings_())) {
    throw fail_('email_failed', 'The email to ' + order.email + ' could not be sent. Please try again later.');
  }
  return { order: order, emailed: true };
}

// Returns true when sent. Never throws.
function emailMessage_(order, subject, message, s) {
  try {
    if (MailApp.getRemainingDailyQuota() < 1) throw new Error('the daily email quota is used up');
    const mail = {
      to: order.email,
      subject: subject || s.brand + ' order ' + order.invoice,
      body: 'Hi ' + order.name + ',\n\n' + message + '\n\n' + s.brand + '\nOrder ' + order.invoice,
      name: s.brand
    };
    if (EMAIL_PATTERN.test(s.alertEmail)) mail.replyTo = s.alertEmail;
    MailApp.sendEmail(mail);
    return true;
  } catch (err) {
    console.error('Message email failed for ' + order.invoice + ': ' + err);
    return false;
  }
}

// Greg moves the collection to another time. Once paid, the customer is emailed an
// updated invite that replaces the event in their calendar.
function setCollectTime_(body) {
  const invoice = clean_(body.invoice, 32);
  const collectAt = slotText_(body.collectAt);
  if (!collectAt) throw fail_('invalid', 'Please pick a collection date and time.');
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    throw fail_('busy', 'Busy right now. Please try again.');
  }
  let order;
  let changed = false;
  try {
    const sheet = ordersSheet_();
    const rowNum = findRow_(sheet, invoice);
    if (!rowNum) throw fail_('not_found', 'Order ' + invoice + ' was not found.');
    const row = sheet.getRange(rowNum, 1, 1, HEADERS.length).getValues()[0];
    const status = str_(row[COL.STATUS]);
    if (str_(row[COL.COLLECT]).toLowerCase() !== 'yes') throw fail_('invalid', 'Order ' + str_(row[COL.INVOICE]) + ' is a delivery, not a collection.');
    if (status === STATUS.CANCELLED) throw fail_('invalid', 'Order ' + str_(row[COL.INVOICE]) + ' is cancelled.');
    changed = str_(row[COL.COLLECT_AT]) !== collectAt;
    if (changed) {
      row[COL.COLLECT_AT] = collectAt;
      setFormats_(sheet.getRange(rowNum, COL.COLLECT_AT + 1), [['@']]).setValue(collectAt);
      SpreadsheetApp.flush();
    }
    order = rowToOrder_(row);
  } finally {
    lock.releaseLock();
  }
  const out = { ok: true, order: order };
  if (changed && order.status === STATUS.PAID && order.email) out.emailed = emailInvite_(order, readTypedSettings_(), 'update');
  return out;
}

// Greg sets the delivery fee on a new request and accepts it. The customer is then
// emailed the invoice with the bank details.
function acceptOrder_(body) {
  const invoice = clean_(body.invoice, 32);
  const fee = parseNumber_(body.fee, NaN);
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    throw fail_('busy', 'Busy right now. Please try again.');
  }
  let order;
  try {
    const sheet = ordersSheet_();
    const rowNum = findRow_(sheet, invoice);
    if (!rowNum) throw fail_('not_found', 'Order ' + invoice + ' was not found.');
    const row = sheet.getRange(rowNum, 1, 1, HEADERS.length).getValues()[0];
    const status = str_(row[COL.STATUS]);
    if (status !== STATUS.REQUESTED) {
      throw fail_('invalid', 'Order ' + str_(row[COL.INVOICE]) + ' is ' + status + '. Only new requests can be accepted.');
    }
    const collect = str_(row[COL.COLLECT]).toLowerCase() === 'yes';
    if (!collect && (!isFinite(fee) || fee < 0 || fee > 100000)) {
      throw fail_('invalid', 'Delivery fee must be a number. Use 0 for free delivery.');
    }
    const delivery = collect ? 0 : round2_(fee);
    row[COL.FEE] = delivery;
    row[COL.TOTAL] = totalCents_(Number(row[COL.PRICE]) || 0, Number(row[COL.QTY]) || 0, delivery, Number(row[COL.DISCOUNT]) || 0) / 100;
    row[COL.STATUS] = STATUS.AWAITING;
    setFormats_(sheet.getRange(rowNum, 1, 1, HEADERS.length), [FORMATS]).setValues([row]);
    SpreadsheetApp.flush();
    order = rowToOrder_(row);
  } finally {
    lock.releaseLock();
  }
  const out = { ok: true, order: order };
  if (order.email) out.emailed = emailInvoice_(order, readTypedSettings_());
  return out;
}

// Greg turns down a new request, for example when the address is too far. The order is
// cancelled (it can be reopened) and the customer is emailed, with his reason if he gave one.
function declineOrder_(body) {
  const invoice = clean_(body.invoice, 32);
  const reason = clean_(body.reason, 300);
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    throw fail_('busy', 'Busy right now. Please try again.');
  }
  let order;
  try {
    const sheet = ordersSheet_();
    const rowNum = findRow_(sheet, invoice);
    if (!rowNum) throw fail_('not_found', 'Order ' + invoice + ' was not found.');
    const row = sheet.getRange(rowNum, 1, 1, HEADERS.length).getValues()[0];
    const status = str_(row[COL.STATUS]);
    if (status !== STATUS.REQUESTED) {
      throw fail_('invalid', 'Order ' + str_(row[COL.INVOICE]) + ' is ' + status + '. Only new requests can be declined.');
    }
    row[COL.STATUS] = STATUS.CANCELLED;
    sheet.getRange(rowNum, COL.STATUS + 1).setValue(STATUS.CANCELLED);
    SpreadsheetApp.flush();
    order = rowToOrder_(row);
  } finally {
    lock.releaseLock();
  }
  const out = { ok: true, order: order };
  if (order.email) out.emailed = emailDecline_(order, reason, readTypedSettings_());
  return out;
}

// Returns true when sent. Never throws.
function emailDecline_(order, reason, s) {
  if (!EMAIL_PATTERN.test(order.email)) return false;
  try {
    if (MailApp.getRemainingDailyQuota() < 1) throw new Error('the daily email quota is used up');
    const lines = ['Hi ' + order.name + ',', '', 'Sorry, we cannot fill your order ' + order.invoice + '.'];
    if (reason) lines.push('', reason);
    lines.push('', 'There is nothing to pay. Reply to this email if you have any questions.', '', s.brand);
    const message = { to: order.email, subject: s.brand + ' order ' + order.invoice, body: lines.join('\n'), name: s.brand };
    if (EMAIL_PATTERN.test(s.alertEmail)) message.replyTo = s.alertEmail;
    MailApp.sendEmail(message);
    return true;
  } catch (err) {
    console.error('Decline email failed for ' + order.invoice + ': ' + err);
    return false;
  }
}

function rowToOrder_(r) {
  return {
    invoice: str_(r[COL.INVOICE]),
    created: str_(r[COL.CREATED]),
    source: str_(r[COL.SOURCE]),
    name: str_(r[COL.NAME]),
    contact: str_(r[COL.CONTACT]),
    address: str_(r[COL.ADDRESS]),
    notes: str_(r[COL.NOTES]),
    qty: Number(r[COL.QTY]) || 0,
    price: Number(r[COL.PRICE]) || 0,
    fee: Number(r[COL.FEE]) || 0,
    total: Number(r[COL.TOTAL]) || 0,
    status: str_(r[COL.STATUS]),
    paidOn: str_(r[COL.PAID]),
    deliveredOn: str_(r[COL.DELIVERED]),
    email: str_(r[COL.EMAIL]),
    emailedOn: str_(r[COL.EMAILED]),
    collect: str_(r[COL.COLLECT]).toLowerCase() === 'yes',
    editedOn: str_(r[COL.EDITED]),
    collectAt: str_(r[COL.COLLECT_AT]),
    code: str_(r[COL.CODE]),
    discountPct: Number(r[COL.DISCOUNT]) || 0,
    freeDelivery: str_(r[COL.FREE_DELIVERY]).toLowerCase() === 'yes',
    courierOn: str_(r[COL.COURIER]), // when the parcel went to the courier, or ''
    flavours: flavoursOf_(r) // { orange: 3, cranberry: 2 }, or null when none were chosen
  };
}

// ---------------------------------------------------------------------------
// Flavours
// ---------------------------------------------------------------------------

// What a page sent, checked: { orange: 3, cranberry: 2 } adding up to qty, or null for none.
// Missing or all zero means no flavours were chosen.
function readFlavours_(raw, qty) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw fail_('invalid', 'Please choose your flavours again.');
  const out = {};
  let sum = 0;
  FLAVOURS.forEach(function (f) {
    const v = raw[f.key];
    const n = v === undefined || v === null || v === '' ? 0 : Number(v);
    if (!isFinite(n) || Math.floor(n) !== n || n < 0 || n > 10000) {
      throw fail_('invalid', 'The number of ' + f.name + ' gels must be a whole number.');
    }
    out[f.key] = n;
    sum += n;
  });
  if (sum === 0) return null;
  if (sum !== qty) {
    throw fail_('invalid', 'The flavours add up to ' + sum + ' but the order is for ' + qty + '. Please check them.');
  }
  return out;
}

// The flavour columns of a row: the counts, or blanks when none were chosen.
function flavourCells_(flavours) {
  return FLAVOURS.map(function (f) { return flavours ? flavours[f.key] || 0 : ''; });
}

// The flavours stored in a row, or null when every flavour column is blank.
function flavoursOf_(r) {
  let any = false;
  const out = {};
  FLAVOURS.forEach(function (f, i) {
    const v = r[flavourCol_(i)];
    if (v !== '' && v !== null && v !== undefined) any = true;
    out[f.key] = Number(v) || 0;
  });
  return any ? out : null;
}

function flavourSum_(flavours) {
  return FLAVOURS.reduce(function (n, f) { return n + (flavours[f.key] || 0); }, 0);
}

// "3 Orange, 2 Cranberry", leaving out flavours with none. '' when none were chosen.
function flavourText_(o) {
  if (!o.flavours) return '';
  return FLAVOURS.filter(function (f) { return o.flavours[f.key] > 0; })
    .map(function (f) { return o.flavours[f.key] + ' ' + f.name; }).join(', ');
}

function findRow_(sheet, invoice) {
  const last = sheet.getLastRow();
  if (last < 2 || !invoice) return 0;
  const col = sheet.getRange(2, COL.INVOICE + 1, last - 1, 1).getValues();
  const wanted = invoice.toUpperCase();
  for (let i = 0; i < col.length; i++) {
    if (str_(col[i][0]).toUpperCase() === wanted) return i + 2;
  }
  return 0;
}

function findByRequestId_(sheet, requestId) {
  const last = sheet.getLastRow();
  if (last < 2) return null;
  const first = Math.max(2, last - 199);
  const rows = sheet.getRange(first, 1, last - first + 1, HEADERS.length).getValues();
  for (let i = rows.length - 1; i >= 0; i--) {
    if (str_(rows[i][COL.REQUEST]) === requestId) return rowToOrder_(rows[i]);
  }
  return null;
}

// Next invoice number. Never reuses a number, even if rows are deleted.
function nextNumber_(sheet) {
  const props = PropertiesService.getScriptProperties();
  const stored = Number(props.getProperty('LAST_NO') || 0);
  let highest = 0;
  const last = sheet.getLastRow();
  if (last >= 2) {
    sheet.getRange(2, COL.INVOICE + 1, last - 1, 1).getValues().forEach(function (r) {
      const m = /(\d+)\s*$/.exec(str_(r[0]));
      if (m) highest = Math.max(highest, parseInt(m[1], 10));
    });
  }
  const next = Math.max(stored, highest) + 1;
  props.setProperty('LAST_NO', String(next));
  return next;
}

function writeRow_(sheet, rowNum, values) {
  // A new tab has 1000 rows. Add more before writing past the end.
  if (rowNum > sheet.getMaxRows()) {
    sheet.insertRowsAfter(sheet.getMaxRows(), Math.max(500, rowNum - sheet.getMaxRows()));
  }
  const range = sheet.getRange(rowNum, 1, 1, HEADERS.length);
  setFormats_(range, [FORMATS]);
  range.setValues([values]);
}

// Sets number formats, skipping columns Google will not format. When the Orders tab is turned
// into a table (Format > Convert to table), each typed column keeps its own format and refuses
// a new one, so those columns are left as the table has them. Returns the range.
// Google only reports a refused format when the change is saved, so each try saves (flush)
// straight away: otherwise the error would surface later, at some unrelated line.
function setFormats_(range, formats) {
  try {
    range.setNumberFormats(formats);
    SpreadsheetApp.flush();
  } catch (err) {
    const sheet = range.getSheet();
    formats.forEach(function (rowFormats, r) {
      rowFormats.forEach(function (format, c) {
        try {
          sheet.getRange(range.getRow() + r, range.getColumn() + c).setNumberFormat(format);
          SpreadsheetApp.flush();
        } catch (ignored) {
          // A typed table column: it keeps the table's format.
        }
      });
    });
  }
  return range;
}

function takeKioskSlot_() {
  const cache = CacheService.getScriptCache();
  const key = 'kiosk_' + Math.floor(Date.now() / 3600000);
  const count = Number(cache.get(key) || 0);
  if (count >= MAX_KIOSK_ORDERS_PER_HOUR) {
    throw fail_('busy', 'We are getting a lot of orders right now. Please send us a DM to place yours.');
  }
  cache.put(key, String(count + 1), 7200);
}

// quote: The Courier Guy's price for a door order, so Greg knows what to book.
// how: 'paid' when the customer has just paid by card (ready to pack), 'eft' when they chose
// bank transfer on the page, left out for an order that waits for payment as before.
function sendAlert_(order, s, quote, how) {
  if (!EMAIL_PATTERN.test(s.alertEmail)) return;
  try {
    const request = order.status === STATUS.REQUESTED;
    if (request) {
      MailApp.sendEmail(s.alertEmail, 'New request ' + order.invoice + ': ' + (flavourText_(order) || order.qty + ' x ' + s.product) + ', set the delivery fee', [
        order.invoice + ' needs a delivery fee before the customer can pay.',
        '',
        'Name: ' + order.name,
        'Contact: ' + order.contact,
        'Email: ' + order.email,
        'Address: ' + order.address,
        'Notes: ' + (order.notes || '-'),
        'Order: ' + order.qty + ' x ' + s.product + ' at ' + money_(order.price, s.currency) + ' = ' + money_(order.total, s.currency),
        'Flavours: ' + (flavourText_(order) || 'not chosen'),
        order.code ? 'Code: ' + order.code + ' (' + order.discountPct + '% off)' : '',
        '',
        'Open the admin page, set the delivery fee for this address and accept the request. The customer is then emailed the invoice.'
      ].join('\n'));
      return;
    }
    const what = (flavourText_(order) || order.qty + ' x ' + s.product) + ' (' + money_(order.total, s.currency) + ')';
    const subject = how === 'paid' ? 'Paid order ' + order.invoice + ': ' + what + ', ready to pack'
      : how === 'eft' ? 'New order ' + order.invoice + ': ' + what + ', paying by bank transfer'
      : 'New order ' + order.invoice + ': ' + what;
    const lines = [
      how === 'paid' ? order.invoice + ' is paid by card. It is marked paid already, so you can pack it.'
        : how === 'eft' ? order.invoice + ' will be paid by bank transfer. Don\'t pack it until the money is in.'
        : order.invoice + ' is waiting for payment.',
      '',
      'Name: ' + order.name,
      'Contact: ' + order.contact,
      order.collect ? 'Collects: ' + collectLine_(order, s) : 'Address: ' + order.address,
      'Notes: ' + (order.notes || '-'),
      'Order: ' + order.qty + ' x ' + s.product + ' at ' + money_(order.price, s.currency),
      'Flavours: ' + (flavourText_(order) || 'not chosen'),
      order.code ? 'Code: ' + order.code + (order.freeDelivery ? ' (free delivery)' : ' (' + order.discountPct + '% off, -' + money_(discountOf_(order), s.currency) + ')') : '',
      order.collect ? 'Collection: ' + (order.fee > 0 ? money_(order.fee, s.currency) : 'free') : 'Delivery: ' + money_(order.fee, s.currency),
      'Total: ' + money_(order.total, s.currency),
      quote ? 'Courier: The Courier Guy ' + quote.service + ', quoted ' + money_(quote.rate, s.currency) +
        (how === 'paid' ? '. Book it in The Courier Guy portal.' : '. Book it in The Courier Guy portal once the order is paid.') : packLine_(order, s),
      '',
      how === 'paid' ? 'The customer has been emailed the paid invoice.'
        : 'Check your bank statement for the reference ' + order.invoice + ', then mark the order paid on the admin page.'
    ];
    MailApp.sendEmail(s.alertEmail, subject, lines.join('\n'));
  } catch (err) {
    console.error('Alert email failed: ' + err);
  }
}

// ---------------------------------------------------------------------------
// Invoice emails
// ---------------------------------------------------------------------------

// Emails the invoice to the customer as a PDF and notes the time on the order.
// extra: more attachments, such as the calendar invite for a paid collection.
// Returns true when sent. Never throws: a failed email must not fail the order.
function emailInvoice_(order, s, extra) {
  const invite = !!(extra && extra.length);
  if (!EMAIL_PATTERN.test(order.email)) return false;
  try {
    if (MailApp.getRemainingDailyQuota() < 1) throw new Error('the daily email quota is used up');
    const pdf = Utilities.newBlob(invoiceHtml_(order, s), 'text/html', order.invoice + '.html')
      .getAs('application/pdf')
      .setName(order.invoice + '.pdf');
    const message = {
      to: order.email,
      subject: s.brand + ' invoice ' + order.invoice + (isPaid_(order) ? ' (paid)' : ''),
      body: 'Hi ' + order.name + ',\n\nYour invoice is attached.' +
        (payLine_(order) ? '\n\n' + payLine_(order) : '') +
        (invite ? ' So is a calendar invite for your collection on ' + formatSlot_(order.collectAt) + '.\n' +
          'Using Google Calendar? Add it here: ' + googleCalendarLink_(order, s) : '') +
        '\n\n' + invoiceText_(order, s),
      name: s.brand,
      attachments: [pdf].concat(extra || [])
    };
    // Mail comes from the account that deployed the script. Replies go to Greg.
    if (EMAIL_PATTERN.test(s.alertEmail)) message.replyTo = s.alertEmail;
    MailApp.sendEmail(message);
  } catch (err) {
    console.error('Invoice email failed for ' + order.invoice + ': ' + err);
    return false;
  }
  order.emailedOn = nowString_();
  try {
    const sheet = ordersSheet_();
    const rowNum = findRow_(sheet, order.invoice);
    if (rowNum) setFormats_(sheet.getRange(rowNum, COL.EMAILED + 1), [['@']]).setValue(order.emailedOn);
  } catch (err) {
    console.error('Could not note the invoice email for ' + order.invoice + ': ' + err);
  }
  return true;
}

function isPaid_(order) {
  return order.status === STATUS.PAID || order.status === STATUS.DELIVERED;
}

// The same wording as the invoice Greg copies into DMs (invoiceText in docs/shared.js).
function invoiceText_(o, s) {
  const paid = isPaid_(o);
  const b = s.bank;
  const lines = [
    s.brand.toUpperCase(),
    'Invoice ' + o.invoice + (paid ? ' (PAID)' : ''),
    'Date: ' + formatDay_(o.created)
  ];
  if (paid && o.paidOn) lines.push('Paid: ' + formatDay_(o.paidOn));
  lines.push('', 'For: ' + o.name);
  lines.push(o.qty + ' x ' + s.product + ' @ ' + money_(o.price, s.currency) + ' = ' + money_(lineTotal_(o), s.currency));
  if (o.flavours) lines.push('Flavours: ' + flavourText_(o));
  if (o.discountPct > 0) lines.push(discountLine_(o, s));
  lines.push(o.collect ? 'Collection: ' + (o.fee > 0 ? money_(o.fee, s.currency) : 'free') : 'Delivery: ' + (o.fee > 0 ? money_(o.fee, s.currency) : 'free' + (o.freeDelivery && o.code ? ' (' + o.code + ')' : '')));
  lines.push((paid ? 'Total paid: ' : 'Total due: ') + money_(o.total, s.currency));
  if (o.collect) lines.push('', 'Collecting: ' + collectLine_(o, s));
  if (paid) {
    lines.push('', 'Thank you for your order.');
  } else if (payLine_(o)) {
    // Card payments are on: customers pay on the website only, so no bank details.
    lines.push('', 'Amount due: ' + money_(o.total, s.currency), payLine_(o));
  } else {
    lines.push('', 'Pay by bank transfer');
    if (b.name) lines.push('Bank: ' + b.name);
    if (b.holder) lines.push('Account holder: ' + b.holder);
    if (b.number) lines.push('Account number: ' + b.number);
    if (b.branch) lines.push('Branch code: ' + b.branch);
    if (b.type) lines.push('Account type: ' + b.type);
    lines.push('Amount: ' + money_(o.total, s.currency));
    lines.push('Reference: ' + o.invoice);
    if (s.paymentNote) lines.push('', s.paymentNote);
  }
  return lines.join('\n');
}

// The PDF invoice, written as HTML for Apps Script to convert. Every value is escaped.
function invoiceHtml_(o, s) {
  const paid = isPaid_(o);
  const b = s.bank;
  const m = function (n) { return esc_(money_(n, s.currency)); };
  const detail = function (label, value) {
    return value ? '<tr><td class="k">' + esc_(label) + '</td><td>' + esc_(value) + '</td></tr>' : '';
  };

  const parts = [];
  parts.push(
    '<html><head><meta charset="utf-8"><style>',
    'body{font-family:Arial,Helvetica,sans-serif;color:#111111;font-size:11pt;margin:32px}',
    'h1{font-size:20pt;margin:0;letter-spacing:0}',
    '.top{border-bottom:2px solid #111111;padding-bottom:12px;margin-bottom:20px}',
    '.no{font-size:16pt;font-weight:bold;margin:6px 0 0}',
    '.stamp{color:#ffffff;background:#111111;padding:2px 8px;font-size:10pt}',
    'table{border-collapse:collapse;width:100%;margin:12px 0}',
    'td,th{padding:7px 4px;text-align:left;border-bottom:1px solid #dddddd}',
    'th{font-size:9pt;color:#555555;text-transform:uppercase}',
    '.r{text-align:right}',
    '.total td{font-weight:bold;font-size:13pt;border-bottom:none}',
    '.k{color:#555555;width:40%}',
    'h2{font-size:13pt;margin:24px 0 4px}',
    'p{margin:4px 0}',
    '.note{color:#555555;font-size:10pt;margin-top:16px}',
    '.fl{color:#555555;font-size:9.5pt}',
    '</style></head><body>'
  );
  parts.push(
    '<div class="top"><h1>' + esc_(s.brand.toUpperCase()) + '</h1>',
    '<p class="no">Invoice ' + esc_(o.invoice) + (paid ? ' <span class="stamp">PAID</span>' : '') + '</p>',
    '<p>Date: ' + esc_(formatDay_(o.created)) + '</p>',
    paid && o.paidOn ? '<p>Paid: ' + esc_(formatDay_(o.paidOn)) + '</p>' : '',
    '</div>'
  );
  parts.push('<p><strong>For:</strong> ' + esc_(o.name) + '</p>');
  if (o.collect) parts.push('<p><strong>Collecting:</strong> ' + esc_(collectLine_(o, s)) + '</p>');
  else if (o.address) parts.push('<p><strong>Deliver to:</strong> ' + esc_(o.address) + '</p>');
  parts.push(
    '<table><tr><th>Item</th><th class="r">Qty</th><th class="r">Price</th><th class="r">Amount</th></tr>',
    '<tr><td>' + esc_(s.product) + (o.flavours ? '<br><span class="fl">' + esc_(flavourText_(o)) + '</span>' : '') + '</td><td class="r">' + o.qty + '</td><td class="r">' + m(o.price) + '</td><td class="r">' + m(lineTotal_(o)) + '</td></tr>',
    o.discountPct > 0 ? '<tr><td>Discount (' + esc_(o.code) + ', ' + o.discountPct + '% off)</td><td></td><td></td><td class="r">-' + m(discountOf_(o)) + '</td></tr>' : '',
    '<tr><td>' + (o.collect ? 'Collection' : 'Delivery' + (o.freeDelivery && o.code ? ' (' + esc_(o.code) + ')' : '')) + '</td><td></td><td></td><td class="r">' + (o.fee > 0 ? m(o.fee) : 'Free') + '</td></tr>',
    '<tr class="total"><td>' + (paid ? 'Total paid' : 'Total due') + '</td><td></td><td></td><td class="r">' + m(o.total) + '</td></tr>',
    '</table>'
  );
  if (paid) {
    parts.push('<h2>Thank you for your order.</h2>');
  } else if (payLine_(o)) {
    // Card payments are on: customers pay on the website only, so no bank details.
    parts.push('<h2>Pay online</h2><p>Pay ' + m(o.total) + ' securely by card, Apple Pay or Google Pay: <a href="' + esc_(payLink_(o)) + '">' + esc_(ORDER_PAGE.replace(/^https:\/\//, '')) + '</a></p>');
  } else {
    parts.push(
      '<h2>Pay by bank transfer</h2><table>',
      detail('Bank', b.name), detail('Account holder', b.holder), detail('Account number', b.number),
      detail('Branch code', b.branch), detail('Account type', b.type),
      detail('Amount', money_(o.total, s.currency)), detail('Reference', o.invoice),
      '</table>'
    );
    if (s.paymentNote) parts.push('<p class="note">' + esc_(s.paymentNote) + '</p>');
  }
  parts.push('</body></html>');
  return parts.join('');
}

// "Tue 3 Nov, 17:30, Sea Point", or just the place when no time is set.
function collectLine_(o, s) {
  return (o.collectAt ? formatSlot_(o.collectAt) + ', ' : '') + collectPlace_(o, s);
}

// Where to collect, for an order that has been placed: the full street address when
// one is set. Everywhere public (the order page) shows only the collection place, an area.
function collectPlace_(o, s) {
  return s.collectAddress || s.collectNote;
}

// ---------------------------------------------------------------------------
// Calendar invites
// ---------------------------------------------------------------------------

// Every order keeps one event (the same UID), so an update or a cancellation replaces
// the event in the customer's calendar instead of adding another.
function hasInvite_(order) {
  return order.collect && SLOT_PATTERN.test(order.collectAt);
}

// Start and end of the collection, in milliseconds since 1970 (UTC).
function collectRange_(o, s) {
  const m = SLOT_PATTERN.exec(o.collectAt);
  const start = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])) - COLLECT_UTC_OFFSET * 3600000;
  return { start: start, end: start + s.slots.step * 60000 };
}

// method: REQUEST for a new or moved time, CANCEL to remove it.
// Without an email for Greg there is no organiser, so the invite is published instead.
function inviteIcs_(o, s, method) {
  const cancel = method === 'CANCEL';
  const organiser = EMAIL_PATTERN.test(s.alertEmail);
  const r = collectRange_(o, s);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//' + icsText_(s.brand) + '//Orders//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:' + (organiser ? method : 'PUBLISH'),
    'BEGIN:VEVENT',
    'UID:' + o.invoice + '@supajuice.github.io',
    // Always higher than the last one sent, so calendars take the newest version.
    'SEQUENCE:' + Math.floor(Date.now() / 1000),
    'DTSTAMP:' + icsTime_(Date.now()),
    'DTSTART:' + icsTime_(r.start),
    'DTEND:' + icsTime_(r.end),
    'SUMMARY:' + icsText_('Collect ' + s.brand + ' order ' + o.invoice),
    'LOCATION:' + icsText_(collectPlace_(o, s)),
    'DESCRIPTION:' + icsText_(o.qty + ' x ' + s.product + '. Reply to the invoice email if you need another time.'),
    'STATUS:' + (cancel ? 'CANCELLED' : 'CONFIRMED')
  ];
  if (organiser) {
    lines.push('ORGANIZER;CN=' + icsName_(s.brand) + ':mailto:' + s.alertEmail);
    lines.push('ATTENDEE;CN=' + icsName_(o.name) + ';ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;RSVP=FALSE:mailto:' + o.email);
  }
  if (!cancel) lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + icsText_('Collect your ' + s.brand + ' order'), 'TRIGGER:-PT1H', 'END:VALARM');
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.map(icsFold_).join('\r\n') + '\r\n';
}

function inviteBlob_(o, s, method) {
  return Utilities.newBlob(inviteIcs_(o, s, method), 'text/calendar; charset=utf-8; method=' + method, 'invite.ics');
}

// 20261103T153000Z
function icsTime_(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
}

// Text values escape backslashes, semicolons, commas and line breaks.
function icsText_(v) {
  return String(v).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

// A name inside a property, in quotes, which cannot hold quotes or line breaks.
function icsName_(v) {
  return '"' + String(v).replace(/["\r\n]/g, '') + '"';
}

// Lines longer than 75 characters continue on the next line after a space.
function icsFold_(line) {
  const out = [];
  let rest = line;
  while (rest.length > 74) {
    out.push(rest.slice(0, 74));
    rest = ' ' + rest.slice(74);
  }
  out.push(rest);
  return out.join('\r\n');
}

function googleCalendarLink_(o, s) {
  const r = collectRange_(o, s);
  return 'https://calendar.google.com/calendar/render?action=TEMPLATE' +
    '&text=' + encodeURIComponent('Collect ' + s.brand + ' order ' + o.invoice) +
    '&dates=' + icsTime_(r.start) + '/' + icsTime_(r.end) +
    '&location=' + encodeURIComponent(collectPlace_(o, s)) +
    '&details=' + encodeURIComponent(o.qty + ' x ' + s.product);
}

// kind: 'update' for a new time, 'cancel' when the order is cancelled. Returns true when sent. Never throws.
function emailInvite_(order, s, kind) {
  if (!EMAIL_PATTERN.test(order.email) || !hasInvite_(order)) return false;
  try {
    if (MailApp.getRemainingDailyQuota() < 1) throw new Error('the daily email quota is used up');
    const cancel = kind === 'cancel';
    const when = formatSlot_(order.collectAt);
    const lines = ['Hi ' + order.name + ',', ''];
    if (cancel) {
      lines.push('Your collection of order ' + order.invoice + ' on ' + when + ' is cancelled. The attached update removes it from your calendar.');
    } else {
      lines.push('Your collection of order ' + order.invoice + ' is now on ' + when + ' at ' + collectPlace_(order, s) + '.',
        '', 'The attached invite updates your calendar.',
        'Using Google Calendar? Add the new time here: ' + googleCalendarLink_(order, s));
    }
    lines.push('', 'Reply to this email if you have any questions.', '', s.brand);
    const message = {
      to: order.email,
      subject: s.brand + (cancel ? ' collection cancelled: ' : ' new collection time: ') + order.invoice,
      body: lines.join('\n'),
      name: s.brand,
      attachments: [inviteBlob_(order, s, cancel ? 'CANCEL' : 'REQUEST')]
    };
    if (EMAIL_PATTERN.test(s.alertEmail)) message.replyTo = s.alertEmail;
    MailApp.sendEmail(message);
    return true;
  } catch (err) {
    console.error('Invite email failed for ' + order.invoice + ': ' + err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Collection reminders
// ---------------------------------------------------------------------------

// The day before a collection, at about 17:00 Cape Town time, each customer collecting
// tomorrow is emailed a reminder: when, where, and what they are collecting. Replies go to
// Greg (the alert email), so a customer who can't make it just replies.
// setup() turns on the daily run. It skips cancelled orders, orders already handed over,
// new requests and orders without an email. Each order is reminded once per collection time.
const REMINDER_HOUR = 17;
const REMINDER_HANDLER = 'sendCollectionReminders';

/** Runs every day at about 17:00 (started by setup). Can also be run by hand from the editor. */
function sendCollectionReminders() {
  const s = readTypedSettings_();
  if (!s.reminders) {
    Logger.log('Collection reminders are switched off in Settings.');
    return { sent: 0, failed: 0 };
  }
  const tz = Session.getScriptTimeZone();
  const today = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd HH:mm').slice(0, 10);
  const tomorrow = Utilities.formatDate(new Date(Date.now() + 86400000), tz, 'yyyy-MM-dd HH:mm').slice(0, 10);

  const props = PropertiesService.getScriptProperties();
  let done = {};
  try { done = JSON.parse(props.getProperty('REMINDED') || '{}') || {}; } catch (err) { done = {}; }
  // Forget reminders for collections that are already past.
  Object.keys(done).forEach(function (k) { if (str_(done[k]).slice(0, 10) < today) delete done[k]; });

  const sheet = ordersSheet_();
  const last = sheet.getLastRow();
  let sent = 0;
  let failed = 0;
  if (last >= 2) {
    const first = Math.max(2, last - 999);
    sheet.getRange(first, 1, last - first + 1, HEADERS.length).getValues().forEach(function (r) {
      const o = rowToOrder_(r);
      if (!o.invoice || !o.collect || !SLOT_PATTERN.test(o.collectAt) || o.collectAt.slice(0, 10) !== tomorrow) return;
      if (o.status !== STATUS.PAID && o.status !== STATUS.AWAITING) return;
      if (!EMAIL_PATTERN.test(o.email) || done[o.invoice] === o.collectAt) return;
      if (emailReminder_(o, s)) {
        done[o.invoice] = o.collectAt;
        sent++;
      } else {
        failed++;
      }
    });
  }
  props.setProperty('REMINDED', JSON.stringify(done));
  Logger.log('Collection reminders for ' + tomorrow + ': ' + sent + ' sent' + (failed ? ', ' + failed + ' failed' : '') + '.');
  return { sent: sent, failed: failed };
}

// "17:00 to 17:30" for a collection at 17:00 with 30-minute times.
function reminderTime_(o, s) {
  const m = SLOT_PATTERN.exec(o.collectAt);
  const start = Number(m[4]) * 60 + Number(m[5]);
  return clock_(start) + ' to ' + clock_(Math.min(start + s.slots.step, 23 * 60 + 59));
}

function reminderText_(o, s) {
  const what = o.qty + ' x ' + s.product + (flavourText_(o) ? ' (' + flavourText_(o) + ')' : '');
  const lines = [
    'Hi ' + o.name + ',',
    '',
    'Just a friendly reminder that your ' + s.brand + ' order is ready for you to collect tomorrow.',
    '',
    'When:   ' + dayOf_(Date.UTC(Number(o.collectAt.slice(0, 4)), Number(o.collectAt.slice(5, 7)) - 1, Number(o.collectAt.slice(8, 10)))).label +
      ', ' + reminderTime_(o, s),
    'Where:  ' + collectPlace_(o, s),
    'What:   ' + what,
    'Order:  ' + o.invoice
  ];
  if (o.status === STATUS.AWAITING) {
    lines.push('', 'We have not received payment for this order yet (' + money_(o.total, s.currency) + '). ' +
      'Please pay before you collect, using ' + o.invoice + ' as the reference. If you have already paid, thank you, and please ignore this.');
    if (payLine_(o)) lines.push(payLine_(o));
  }
  lines.push('',
    'Can\'t make it, or has something come up? Just reply to this email and we\'ll find another time that works.',
    '', 'See you tomorrow!', s.brand);
  return lines.join('\n');
}

// Returns true when sent. Never throws.
function emailReminder_(o, s) {
  try {
    if (MailApp.getRemainingDailyQuota() < 1) throw new Error('the daily email quota is used up');
    const message = {
      to: o.email,
      subject: 'Reminder: collect your ' + s.brand + ' order tomorrow (' + o.invoice + ')',
      body: reminderText_(o, s),
      name: s.brand
    };
    // Mail comes from the account that deployed the script. Replies go to Greg.
    if (EMAIL_PATTERN.test(s.alertEmail)) message.replyTo = s.alertEmail;
    MailApp.sendEmail(message);
    return true;
  } catch (err) {
    console.error('Reminder email failed for ' + o.invoice + ': ' + err);
    return false;
  }
}

// Makes sure exactly one daily run exists. Called by setup().
function installReminderTrigger_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === REMINDER_HANDLER) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger(REMINDER_HANDLER).timeBased().everyDays(1).atHour(REMINDER_HOUR).nearMinute(0).create();
}

function lineTotal_(o) {
  return Math.round(o.price * 100) * o.qty / 100;
}

// The rand taken off the sachets by a discount code's percent, rounded to the cent.
function discountCents_(price, qty, percent) {
  return percent > 0 ? Math.round(Math.round(price * 100) * qty * percent / 100) : 0;
}

function discountOf_(o) {
  return discountCents_(o.price, o.qty, o.discountPct) / 100;
}

// The order total in cents: the sachets, less any discount, plus the delivery or collection fee.
function totalCents_(price, qty, fee, percent) {
  const items = Math.round(price * 100) * qty;
  return items - discountCents_(price, qty, percent) + Math.round(fee * 100);
}

// "Discount (RUN10, 10% off): -R20.00", or '' without one.
function discountLine_(o, s) {
  if (!(o.discountPct > 0)) return '';
  return 'Discount (' + o.code + ', ' + o.discountPct + '% off): -' + money_(discountOf_(o), s.currency);
}

// ---------------------------------------------------------------------------
// Discount codes
// ---------------------------------------------------------------------------
//
// Kept in the discount_codes setting, separated by commas: "RUN10 10 on" (10% off the sachets) or
// "FREESHIP delivery off" (free delivery, not live). Codes are letters and digits, any case
// when typed. Customers never see the list: the order page only checks the code they enter.

const CODE_PATTERN = /^[A-Z0-9]{3,20}$/;

// [{ code, percent, delivery, live }], or null when a line does not make sense.
function parseCodes_(text) {
  const out = [];
  const seen = {};
  const lines = String(text || '').split(/[\r\n,]+/).map(function (l) { return l.trim(); }).filter(String);
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\S+)\s+(\S+)\s+(on|off)$/i.exec(lines[i]);
    if (!m) return null;
    const code = m[1].toUpperCase();
    if (!CODE_PATTERN.test(code) || seen[code]) return null;
    const what = m[2].toLowerCase().replace(/%$/, '');
    const delivery = what === 'delivery';
    const percent = delivery ? 0 : Number(what);
    if (!delivery && !(Math.floor(percent) === percent && percent >= 1 && percent <= 100)) return null;
    seen[code] = true;
    out.push({ code: code, percent: percent, delivery: delivery, live: m[3].toLowerCase() === 'on' });
  }
  return out;
}

function codesText_(codes) {
  return codes.map(function (c) { return c.code + ' ' + (c.delivery ? 'delivery' : c.percent) + ' ' + (c.live ? 'on' : 'off'); }).join(', ');
}

// Says which line is wrong, for the admin page.
function codesError_(text) {
  const lines = String(text || '').split(/[\r\n,]+/).map(function (l) { return l.trim(); }).filter(String);
  const seen = {};
  for (let i = 0; i < lines.length; i++) {
    const one = parseCodes_(lines[i]);
    const code = (lines[i].split(/\s+/)[0] || '').toUpperCase();
    if (!one) return 'Discount code ' + code + ': use 3 to 20 letters or digits, and a percent from 1 to 100.';
    if (seen[code]) return 'The discount code ' + code + ' is there twice.';
    seen[code] = true;
  }
  return 'Check the discount codes.';
}

// The live code matching what the customer typed, or null.
function findCode_(codes, typed) {
  const want = String(typed || '').trim().toUpperCase();
  return codes.filter(function (c) { return c.live && c.code === want; })[0] || null;
}

// The order page checks a code before the order is placed. Only a live code is found.
function checkCode_(body) {
  const typed = clean_(body.code, 30);
  if (!typed) throw fail_('bad_code', 'Enter a discount code.');
  const settings = readTypedSettings_();
  const code = findCode_(settings.codes, typed);
  if (!code) throw fail_('bad_code', 'The discount code ' + typed.toUpperCase() + ' is not valid.');
  // A code for named customers is checked against the email when the page sends one. Without it,
  // the check happens when the order is placed.
  const email = clean_(body.email, 120);
  if (email && EMAIL_PATTERN.test(email)) {
    const problem = codeCustomerProblem_(settings, ordersSheet_(), code.code, email);
    if (problem) throw fail_('bad_code', problem);
  }
  return { ok: true, discount: { code: code.code, percent: code.percent, delivery: code.delivery } };
}

// Codes for named customers, kept in the code_customers setting:
// "THANKS25: anna@example.com, ben@example.com; OTHER10: cara@example.com".
// Returns { THANKS25: ['anna@example.com', 'ben@example.com'], ... }. Lines that make no sense are skipped.
function parseCodeCustomers_(text) {
  const out = {};
  String(text || '').split(/[;\r\n]+/).forEach(function (part) {
    const m = /^\s*([A-Za-z0-9]{3,20})\s*:\s*(.*)$/.exec(part);
    if (!m) return;
    const code = m[1].toUpperCase();
    const emails = m[2].split(/[\s,]+/).map(function (e) { return e.trim().toLowerCase(); }).filter(function (e) {
      return EMAIL_PATTERN.test(e);
    });
    out[code] = (out[code] || []).concat(emails);
  });
  return out;
}

// Why this email cannot use this code, or '' when it can. Codes not in code_customers are open to all.
// A cancelled order gives the code back.
function codeCustomerProblem_(settings, sheet, code, email) {
  const allowed = (settings.codeCustomers || {})[code];
  if (!allowed) return '';
  const who = String(email || '').trim().toLowerCase();
  if (allowed.indexOf(who) === -1) {
    return 'The discount code ' + code + ' only works with the email address it was sent to.';
  }
  const last = sheet.getLastRow();
  if (last >= 2) {
    const rows = sheet.getRange(2, 1, last - 1, COL.CODE + 1).getValues();
    for (let i = 0; i < rows.length; i++) {
      if (str_(rows[i][COL.CODE]).toUpperCase() === code && str_(rows[i][COL.EMAIL]).toLowerCase() === who &&
          str_(rows[i][COL.STATUS]) !== STATUS.CANCELLED) {
        return 'You have already used the discount code ' + code + '.';
      }
    }
  }
  return '';
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

// Raw settings as text, keyed by setting name.
function readSettings_() {
  const values = {};
  SETTING_DEFS.forEach(function (d) { values[d.key] = d.value; });
  const sheet = settingsSheet_();
  const last = sheet.getLastRow();
  let weekdays = '';
  if (last >= 2) {
    sheet.getRange(2, 1, last - 1, 2).getValues().forEach(function (r) {
      const key = str_(r[0]);
      if (Object.prototype.hasOwnProperty.call(values, key)) values[key] = str_(r[1]);
      else if (key === 'collection_days') weekdays = str_(r[1]);
    });
  }
  // Collection is always offered, so these fall back to their defaults when left blank in the sheet.
  NEVER_BLANK.forEach(function (key) {
    if (values[key] === '') values[key] = SETTING_DEFS.filter(function (d) { return d.key === key; })[0].value;
  });
  // Until Greg ticks dates, the next 30 days on his old collection weekdays (Monday to Saturday by default).
  if (values.collection_dates === '') values.collection_dates = datesOnWeekdays_(weekdays || 'mon,tue,wed,thu,fri,sat');
  return values;
}

const NEVER_BLANK = ['collection_note', 'collection_hours', 'collection_slot_minutes', 'collection_per_slot'];
// Settings from earlier versions. setup marks their rows as no longer used.
const OLD_SETTINGS = ['collection_days', 'collection_days_ahead', 'delivery_area'];

// Fixed Pudo locker prices, kept as "15 90, 40 120": the most sachets, then the price.
// Returns [{ upTo, fee }] smallest first, [] when blank, or null when it cannot be read.
function parseLockerFees_(text) {
  const t = String(text || '').trim();
  if (!t) return [];
  const out = [];
  const parts = t.split(',');
  for (let i = 0; i < parts.length; i++) {
    const m = parts[i].trim().match(/^(\d+)\s+R?\s*(\d+(?:[.,]\d{1,2})?)$/i);
    if (!m) return null;
    const upTo = Number(m[1]);
    const fee = round2_(Number(m[2].replace(',', '.')));
    if (upTo < 1 || upTo > 500 || fee > 100000) return null;
    if (out.length && upTo <= out[out.length - 1].upTo) return null;
    out.push({ upTo: upTo, fee: fee });
  }
  return out;
}

// Free delivery from this many sachets. 0 when off, or when no order could reach it.
function freeDeliveryFrom_(text, maxQty) {
  const n = Math.floor(parseNumber_(text, 0));
  return isFinite(n) && n >= 1 && n <= maxQty ? n : 0;
}

// The locker price for this many sachets, or null when it is more than the last price covers.
function lockerFeeFor_(fees, qty) {
  for (let i = 0; i < fees.length; i++) if (qty <= fees[i].upTo) return fees[i].fee;
  return null;
}

function readTypedSettings_() {
  const raw = readSettings_();
  const price = round2_(Math.max(0, parseNumber_(raw.price, 0)));
  const fee = round2_(Math.max(0, parseNumber_(raw.delivery_fee, 0)));
  const bank = {
    name: raw.bank_name,
    holder: raw.account_holder,
    number: raw.account_number,
    branch: raw.branch_code,
    type: raw.account_type
  };
  const maxQty = Math.min(200, Math.max(1, Math.floor(parseNumber_(raw.max_quantity, 20))));
  return {
    brand: raw.brand_name || 'Supa Juice',
    product: raw.product_name || 'Running gel sachet',
    price: price,
    fee: fee,
    currency: raw.currency_symbol || 'R',
    collectNote: raw.collection_note,
    collectAddress: raw.collection_address, // only for placed orders, never in publicConfig_
    quote: String(raw.delivery_quote).toLowerCase() !== 'no',
    ship: shipTable_(raw),
    lockerFees: parseLockerFees_(raw.locker_fees) || [],
    freeDeliveryFrom: freeDeliveryFrom_(raw.free_delivery_from, maxQty),
    codes: parseCodes_(raw.discount_codes) || [],
    subPlans: parseSubPlans_(raw.sub_plans) || [],
    codeCustomers: parseCodeCustomers_(raw.code_customers),
    // A minimum above the maximum (possible by editing the sheet) is pulled down to the maximum.
    minQty: Math.min(maxQty, Math.max(1, Math.floor(parseNumber_(raw.min_quantity, 1)))),
    maxQty: maxQty,
    prefix: (raw.invoice_prefix || 'SJ').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'SJ',
    alertEmail: raw.alert_email,
    reminders: String(raw.collection_reminders).toLowerCase() !== 'no',
    bank: bank,
    paymentNote: raw.payment_note,
    slots: readSlots_(raw),
    photo: publicPhoto_(photoMeta_()),
    ready: price > 0 && !!bank.name && !!bank.holder && !!bank.number
  };
}

// What anyone may see. No bank details: customers get those after they order.
// slots: the free collection times, sent only to the order page.
function publicConfig_(s, slots) {
  return {
    brand: s.brand,
    product: s.product,
    price: s.price,
    fee: s.fee,
    currency: s.currency,
    collectNote: s.collectNote, // where customers collect
    quote: s.quote && !s.ship.on, // true: the delivery fee is confirmed by Greg after the customer orders
    // Pudo fees by number of sachets: [{ upTo, door, locker, collect }]. Box costs are inside them.
    // Fixed Pudo locker prices: [{ upTo, fee }]. More sachets than the last one wait for Greg's price.
    lockerFees: s.ship.on ? [] : s.lockerFees,
    freeDeliveryFrom: s.freeDeliveryFrom, // free delivery (door or locker) from this many sachets, 0 when off
    ship: s.ship.on ? { tiers: s.ship.tiers.map(function (t) { return { upTo: t.upTo, door: t.door, locker: t.locker, collect: t.collect }; }) } : null,
    minQty: s.minQty,
    maxQty: s.maxQty,
    flavours: FLAVOURS.map(function (f) { return { key: f.key, name: f.name }; }), // customers choose how many of each
    photo: s.photo, // { version, alt } or null. The picture itself comes from the "photo" action.
    collectSlots: slots, // [{ date, label, times }], the free collection times
    collectAhead: COLLECT_WINDOW_DAYS,
    cardPay: !!paystackKey_(), // orders can be paid by card on the page
    // Door delivery priced live by The Courier Guy: the order page asks deliveryQuote for the address.
    courier: courierKey_() && courierFrom_(s) ? { max: s.ship.max } : null,
    codesOn: s.codes.some(function (c) { return c.live; }), // shows the discount code box. The codes stay private.
    subPlans: s.subPlans, // monthly subscription plans: [{ qty, price }], smallest first
    ready: s.ready
  };
}

function customerConfig_() {
  const s = readTypedSettings_();
  return publicConfig_(s, freeSlots_(s, ordersSheet_()));
}

function adminConfig_(s) {
  const c = publicConfig_(s);
  c.prefix = s.prefix;
  c.alertEmail = s.alertEmail;
  c.bank = s.bank;
  c.paymentNote = s.paymentNote;
  c.collectStep = s.slots.step;
  // The next 30 dates for the settings calendar, and how many of them Greg has ticked.
  c.collectWindow = collectWindow_().map(function (d) { return { date: d.date, label: d.label, weekday: d.weekday }; });
  c.collectDatesLeft = s.slots.dates.length;
  c.collectLastDate = s.slots.dates.length ? s.slots.dates[s.slots.dates.length - 1] : '';
  // Every time on the ticked dates, full ones included, for Greg's DM orders.
  c.collectSlotsAll = allSlots_(s, ordersSheet_());
  return c;
}

function saveSettings_(body) {
  const incoming = body.values;
  if (!incoming || typeof incoming !== 'object') throw fail_('bad_request', 'No settings to save.');

  const checked = {};
  SETTING_DEFS.forEach(function (d) {
    if (Object.prototype.hasOwnProperty.call(incoming, d.key)) checked[d.key] = validateSetting_(d.key, incoming[d.key]);
  });

  // The two limits are checked together, using the saved value for whichever one is not being changed.
  if (checked.min_quantity !== undefined || checked.max_quantity !== undefined) {
    const saved = readSettings_();
    const min = Number(checked.min_quantity !== undefined ? checked.min_quantity : saved.min_quantity);
    const max = Number(checked.max_quantity !== undefined ? checked.max_quantity : saved.max_quantity);
    if (min > max) throw fail_('invalid', 'Fewest per order cannot be more than most per order.');
  }

  // At least one collection time has to fit inside the collection hours.
  if (checked.collection_hours !== undefined || checked.collection_slot_minutes !== undefined) {
    const saved = readSettings_();
    const hours = parseHours_(checked.collection_hours !== undefined ? checked.collection_hours : saved.collection_hours);
    const step = Number(checked.collection_slot_minutes !== undefined ? checked.collection_slot_minutes : saved.collection_slot_minutes);
    if (hours && hours.end - hours.start < step) throw fail_('invalid', 'The usual times are shorter than one collection time.');
  }

  // The same for every time set on a date.
  if (checked.collection_dates !== undefined || checked.collection_slot_minutes !== undefined) {
    const saved = readSettings_();
    const step = Number(checked.collection_slot_minutes !== undefined ? checked.collection_slot_minutes : saved.collection_slot_minutes);
    const picked = parseDates_(checked.collection_dates !== undefined ? checked.collection_dates : saved.collection_dates, step) || {};
    Object.keys(picked).forEach(function (date) {
      (picked[date] || []).forEach(function (r) {
        if (r.end - r.start < step) {
          throw fail_('invalid', clock_(r.start) + '-' + clock_(r.end) + ' on ' + dayOf_(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8)))).label + ' is shorter than one collection time.');
        }
      });
    });
  }

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    throw fail_('busy', 'Busy right now. Please try again.');
  }
  try {
    const sheet = settingsSheet_();
    const last = sheet.getLastRow();
    const rowOf = {};
    if (last >= 2) {
      sheet.getRange(2, 1, last - 1, 1).getValues().forEach(function (r, i) { rowOf[str_(r[0])] = i + 2; });
    }
    let next = Math.max(last, 1) + 1;
    Object.keys(checked).forEach(function (key) {
      let rowNum = rowOf[key];
      if (!rowNum) {
        rowNum = next++;
        const def = SETTING_DEFS.filter(function (d) { return d.key === key; })[0];
        sheet.getRange(rowNum, 1, 1, 3).setNumberFormat('@').setValues([[key, '', def.note]]);
      }
      sheet.getRange(rowNum, 2).setNumberFormat('@').setValue(safe_(checked[key]));
    });
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  return { ok: true, values: readSettings_(), config: adminConfig_(readTypedSettings_()) };
}

function validateSetting_(key, value) {
  const text = clean_(value, SETTING_MAX[key] || 100);
  switch (key) {
    case 'price': {
      if (text === '') return '';
      const n = parseNumber_(text, NaN);
      if (!isFinite(n) || n < 0 || n > 100000) throw fail_('invalid', 'Price must be a number, for example 40.');
      return String(round2_(n));
    }
    case 'delivery_fee': {
      if (text === '') return '0';
      const n = parseNumber_(text, NaN);
      if (!isFinite(n) || n < 0 || n > 100000) throw fail_('invalid', 'Delivery fee must be a number. Use 0 for free delivery.');
      return String(round2_(n));
    }
    case 'courier_extra': {
      if (text === '') return '0';
      const n = parseNumber_(text, NaN);
      if (!isFinite(n) || n < 0 || n > 10000) throw fail_('invalid', 'The amount added to Courier Guy prices must be a number. Use 0 to add nothing.');
      return String(round2_(n));
    }
    case 'courier_from': {
      if (text === '') return '';
      if (!parseFrom_(text)) throw fail_('invalid', 'Write the address parcels leave from as street, suburb, city, postal code. For example: 267 High Level Road, Sea Point, Cape Town, 8005.');
      return text;
    }
    case 'delivery_quote': {
      const t = text.toLowerCase();
      if (t === 'yes' || t === 'true') return 'yes';
      if (t === 'no' || t === 'false') return 'no';
      throw fail_('invalid', 'Confirm the delivery fee for each order must be yes or no.');
    }
    case 'pudo_shipping':
    case 'pudo_collection_box': {
      const t = text.toLowerCase();
      if (t === 'yes' || t === 'true') return 'yes';
      if (t === 'no' || t === 'false') return 'no';
      throw fail_('invalid', 'Pudo settings must be yes or no.');
    }
    case 'collection_reminders': {
      const t = text.toLowerCase();
      if (t === 'yes' || t === 'true') return 'yes';
      if (t === 'no' || t === 'false') return 'no';
      throw fail_('invalid', 'Collection reminders must be yes or no.');
    }
    case 'sachet_grams': {
      const n = parseNumber_(text, NaN);
      if (!isFinite(n) || n < 1 || n > 5000) throw fail_('invalid', 'Sachet weight must be a number of grams, for example 130.');
      return String(round2_(n));
    }
    case 'pudo_xs_holds':
    case 'pudo_s_holds':
    case 'pudo_m_holds': {
      const n = parseNumber_(text === '' ? '0' : text, NaN);
      if (!isFinite(n) || Math.floor(n) !== n || n < 0 || n > 500) throw fail_('invalid', 'Sachets per box must be a whole number from 0 to 500.');
      return String(n);
    }
    case 'pudo_xs_box': case 'pudo_xs_locker': case 'pudo_xs_door':
    case 'pudo_s_box': case 'pudo_s_locker': case 'pudo_s_door':
    case 'pudo_m_box': case 'pudo_m_locker': case 'pudo_m_door': {
      const n = parseNumber_(text === '' ? '0' : text, NaN);
      if (!isFinite(n) || n < 0 || n > 100000) throw fail_('invalid', 'Box and Pudo prices must be numbers, for example 59.');
      return String(round2_(n));
    }
    case 'min_quantity': {
      if (text === '') return '1';
      const n = parseNumber_(text, NaN);
      if (!isFinite(n) || Math.floor(n) !== n || n < 1 || n > 200) throw fail_('invalid', 'Fewest per order must be a whole number from 1 to 200.');
      return String(n);
    }
    case 'max_quantity': {
      const n = parseNumber_(text, NaN);
      if (!isFinite(n) || Math.floor(n) !== n || n < 1 || n > 200) throw fail_('invalid', 'Most per order must be a whole number from 1 to 200.');
      return String(n);
    }
    case 'code_customers': {
      const map = parseCodeCustomers_(value);
      return Object.keys(map).map(function (c) { return c + ': ' + map[c].join(', '); }).join('; ');
    }
    case 'free_delivery_from': {
      if (text === '') return '0';
      const n = parseNumber_(text, NaN);
      if (!isFinite(n) || Math.floor(n) !== n || n < 0 || n > 200) throw fail_('invalid', 'Free delivery must be a whole number of sachets from 0 to 200. Use 0 to turn it off.');
      return String(n);
    }
    case 'locker_fees': {
      const fees = parseLockerFees_(text);
      if (!fees) throw fail_('invalid', 'Pudo locker prices must look like 15 90, 40 120: the most sachets, then the price, smallest first.');
      return fees.map(function (f) { return f.upTo + ' ' + f.fee; }).join(', ');
    }
    case 'sub_plans': {
      const plans = parseSubPlans_(text);
      if (!plans) throw fail_('invalid', 'Subscription plans must look like 10 22, 15 21: gels a month, then the price of one gel, smallest first.');
      return plans.map(function (p) { return p.qty + ' ' + p.price; }).join(', ');
    }
    case 'discount_codes': {
      const codes = parseCodes_(text);
      if (!codes) throw fail_('invalid', codesError_(text));
      return codesText_(codes);
    }
    case 'collection_note':
      if (text === '') throw fail_('invalid', 'Collection place cannot be blank.');
      return text;
    case 'collection_dates': {
      const picked = parseDates_(text);
      if (!picked) throw fail_('invalid', 'Collection times must look like 2026-11-03 17:00-19:00, each ending after it starts.');
      // Only dates customers can still book are kept, in date order, each with its times in order.
      const entries = collectWindow_().filter(function (d) { return picked[d.date] !== undefined; }).map(function (d) {
        const ranges = picked[d.date];
        return ranges ? d.date + ' ' + ranges.map(function (r) { return clock_(r.start) + '-' + clock_(r.end); }).join(' ') : d.date;
      });
      if (!entries.length) throw fail_('invalid', 'Pick at least one collection date and time.');
      return entries.join(',');
    }
    case 'collection_hours': {
      const h = parseHours_(text);
      if (!h) throw fail_('invalid', 'Collection hours must look like 17:00-19:00, with the start before the end.');
      return clock_(h.start) + '-' + clock_(h.end);
    }
    case 'collection_slot_minutes': {
      const n = parseNumber_(text, NaN);
      if ([15, 30, 60].indexOf(n) === -1) throw fail_('invalid', 'A collection time must be 15, 30 or 60 minutes.');
      return String(n);
    }
    case 'collection_per_slot': {
      const n = parseNumber_(text, NaN);
      if (!isFinite(n) || Math.floor(n) !== n || n < 1 || n > 20) throw fail_('invalid', 'Collections per time must be a whole number from 1 to 20.');
      return String(n);
    }
    case 'invoice_prefix':
      if (!/^[A-Za-z0-9]{1,6}$/.test(text)) throw fail_('invalid', 'Invoice prefix must be 1 to 6 letters or digits.');
      return text.toUpperCase();
    case 'alert_email':
      if (text !== '' && !EMAIL_PATTERN.test(text)) throw fail_('invalid', 'That email address does not look right.');
      return text;
    case 'brand_name':
    case 'product_name':
    case 'currency_symbol':
      if (text === '') throw fail_('invalid', 'Brand, product and currency cannot be blank.');
      return text;
    default:
      return text;
  }
}

// ---------------------------------------------------------------------------
// Collection times
// ---------------------------------------------------------------------------

// Times are Cape Town wall-clock text, "2026-11-03 17:30". Dates are worked out with
// UTC arithmetic so the server's time zone never shifts a day.
const SLOT_PATTERN = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/;
const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// Cape Town is UTC+2 all year: South Africa has no daylight saving.
const COLLECT_UTC_OFFSET = 2;
const DAY_MS = 86400000;
// Customers can book from tomorrow up to this many days ahead, on the dates Greg ticks.
const COLLECT_WINDOW_DAYS = 30;

// "17:00-19:00" -> { start: 1020, end: 1140 } in minutes, or null.
function parseHours_(text) {
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(str_(text));
  if (!m) return null;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  if (Number(m[1]) > 23 || Number(m[3]) > 23 || Number(m[2]) > 59 || Number(m[4]) > 59 || start >= end) return null;
  return { start: start, end: end };
}

function clock_(minutes) {
  return String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');
}

// The next 30 days, from tomorrow: [{ date, label, weekday }].
function collectWindow_() {
  const today = SLOT_PATTERN.exec(nowString_());
  const base = Date.UTC(Number(today[1]), Number(today[2]) - 1, Number(today[3]));
  const out = [];
  for (let i = 1; i <= COLLECT_WINDOW_DAYS; i++) out.push(dayOf_(base + i * DAY_MS));
  return out;
}

// "mon,tue" -> the dates in the next 30 days that fall on those weekdays.
function datesOnWeekdays_(text) {
  const days = String(text).toLowerCase().split(/[\s,]+/).map(function (d) { return DAY_KEYS.indexOf(d); });
  return collectWindow_().filter(function (d) { return days.indexOf(d.weekday) !== -1; })
    .map(function (d) { return d.date; }).join(',');
}

// The settings as numbers. Unreadable hours or lengths fall back to the defaults.
// dates: the ticked dates customers can still book, in order.
function readSlots_(raw) {
  let step = parseNumber_(raw.collection_slot_minutes, 30);
  if ([15, 30, 60].indexOf(step) === -1) step = 30;
  let hours = parseHours_(raw.collection_hours);
  if (!hours || hours.end - hours.start < step) hours = parseHours_('17:00-19:00');
  // Each date's times: every From-To split into collection times, one length apart and ending by To.
  // A date on its own uses the usual times.
  const picked = parseDates_(raw.collection_dates, step) || {};
  const times = {};
  const dates = [];
  collectWindow_().forEach(function (d) {
    if (picked[d.date] === undefined) return;
    const list = [];
    (picked[d.date] || [hours]).forEach(function (r) {
      for (let m = r.start; m + step <= r.end; m += step) if (list.indexOf(clock_(m)) === -1) list.push(clock_(m));
    });
    list.sort();
    if (!list.length) return;
    times[d.date] = list;
    dates.push(d.date);
  });
  return {
    dates: dates,
    times: times,
    step: step,
    perSlot: Math.min(20, Math.max(1, Math.floor(parseNumber_(raw.collection_per_slot, 1))))
  };
}

// "2026-11-03 07:00-08:00 17:00-19:00, 2026-11-04" ->
//   { '2026-11-03': [{ start: 420, end: 480 }, { start: 1020, end: 1140 }], '2026-11-04': null }
// Times are in minutes, sorted. null means the usual times. A single time such as 17:30 (from an
// earlier version) is one collection time long. Returns null when anything does not make sense.
function parseDates_(text, step) {
  const out = {};
  let ok = true;
  String(text || '').split(',').forEach(function (entry) {
    const parts = entry.trim().split(/\s+/).filter(String);
    if (!parts.length) return;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(parts[0]);
    const real = m && new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDate() === Number(m[3]);
    const ranges = parts.slice(1).map(function (token) {
      const r = parseHours_(token);
      if (r) return r;
      const single = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(token);
      if (!single) return null;
      const start = Number(single[1]) * 60 + Number(single[2]);
      return { start: start, end: start + (step || 30) };
    });
    if (!real || ranges.some(function (r) { return !r; })) {
      ok = false;
      return;
    }
    ranges.sort(function (a, b) { return a.start - b.start || a.end - b.end; });
    out[parts[0]] = ranges.length ? ranges.filter(function (r, i) {
      return !i || r.start !== ranges[i - 1].start || r.end !== ranges[i - 1].end;
    }) : null;
  });
  return ok ? out : null;
}

// "2026-11-03 17:30" as text, '' for blank. Throws for anything else.
function slotText_(v) {
  const text = str_(v);
  if (!text) return '';
  const m = SLOT_PATTERN.exec(text);
  const d = m && new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (!m || d.getUTCDate() !== Number(m[3]) || Number(m[4]) > 23 || Number(m[5]) > 59) {
    throw fail_('invalid', 'That collection time does not look right.');
  }
  return text;
}

function dayOf_(ms) {
  const d = new Date(ms);
  return {
    date: d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0'),
    label: DAY_NAMES[d.getUTCDay()] + ' ' + d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()],
    weekday: d.getUTCDay()
  };
}

// "2026-11-03 17:30" -> "Tue 3 Nov, 17:30"
function formatSlot_(text) {
  const m = SLOT_PATTERN.exec(text || '');
  if (!m) return str_(text);
  return dayOf_(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).label + ', ' + m[4] + ':' + m[5];
}

// How many open collection orders hold each time.
function bookedCounts_(sheet) {
  const counts = {};
  const last = sheet.getLastRow();
  if (last < 2) return counts;
  const first = Math.max(2, last - 999);
  sheet.getRange(first, 1, last - first + 1, HEADERS.length).getValues().forEach(function (r) {
    const at = str_(r[COL.COLLECT_AT]);
    if (!at || str_(r[COL.COLLECT]).toLowerCase() !== 'yes' || str_(r[COL.STATUS]) === STATUS.CANCELLED) return;
    counts[at] = (counts[at] || 0) + 1;
  });
  return counts;
}

// Every time on the ticked dates, grouped by day, with the ones already booked up:
// [{ date: '2026-11-03', label: 'Tue 3 Nov', times: ['17:00', '17:30'], full: ['17:00'] }]
function allSlots_(s, sheet) {
  const slots = s.slots;
  const booked = bookedCounts_(sheet);
  const out = [];
  collectWindow_().forEach(function (day) {
    if (slots.dates.indexOf(day.date) === -1) return;
    const times = slots.times[day.date];
    const full = times.filter(function (t) { return (booked[day.date + ' ' + t] || 0) >= slots.perSlot; });
    out.push({ date: day.date, label: day.label, times: times.slice(), full: full });
  });
  return out;
}

// The times customers can still book: [{ date: '2026-11-03', label: 'Tue 3 Nov', times: ['17:30'] }]
function freeSlots_(s, sheet) {
  return allSlots_(s, sheet).map(function (d) {
    return { date: d.date, label: d.label, times: d.times.filter(function (t) { return d.full.indexOf(t) === -1; }) };
  }).filter(function (d) { return d.times.length; });
}

function slotIsFree_(free, text) {
  const date = text.slice(0, 10);
  const time = text.slice(11);
  return free.some(function (d) { return d.date === date && d.times.indexOf(time) !== -1; });
}

// ---------------------------------------------------------------------------
// Order page photo
// ---------------------------------------------------------------------------

// One photo, kept in a hidden "Photo" tab as base64 text, so no Google Drive permission is needed.
//   A1        what the tab is for
//   A2        { type, alt, version, pieces } as JSON
//   A3 down   the picture, in pieces, because one cell holds at most 50,000 characters
// The admin page shrinks the photo before sending it, so it is normally 100 to 300 KB.
const PHOTO_TAB = 'Photo';
const PHOTO_MAX_BYTES = 600 * 1024;
const PHOTO_PIECE = 45000;
// The first bytes of each kind of image, to check a file is what it says it is.
const PHOTO_TYPES = {
  'image/jpeg': [0xff, 0xd8, 0xff],
  'image/png': [0x89, 0x50, 0x4e, 0x47],
  'image/webp': [0x52, 0x49, 0x46, 0x46]
};

// The stored { type, alt, version, pieces }, or null when there is no photo.
function photoMeta_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss && ss.getSheetByName(PHOTO_TAB);
  if (!sheet || sheet.getLastRow() < 3) return null;
  const text = str_(sheet.getRange(2, 1).getValue());
  let meta = null;
  try {
    meta = JSON.parse(text);
  } catch (err) {
    return null; // edited by hand: treat as no photo rather than break the order page
  }
  return meta && meta.version && meta.pieces > 0 ? meta : null;
}

// What the pages need to know without downloading the picture. The version changes with every new photo.
// The size lets the order page keep the right space free while the picture loads.
function publicPhoto_(meta) {
  if (!meta) return null;
  const out = { version: meta.version, alt: meta.alt || '' };
  if (meta.width && meta.height) {
    out.width = meta.width;
    out.height = meta.height;
  }
  return out;
}

function readPhoto_() {
  const meta = photoMeta_();
  if (!meta) return null;
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(PHOTO_TAB);
  const data = sheet.getRange(3, 1, meta.pieces, 1).getValues().map(function (r) { return String(r[0]); }).join('');
  return { version: meta.version, alt: meta.alt || '', type: meta.type, data: data };
}

// Saves a new photo, or with no data, changes only the description of the current one.
function setPhoto_(body) {
  const alt = clean_(body.alt, 150);
  const hasData = body.data !== undefined && body.data !== null && body.data !== '';
  const type = String(body.type || '');
  let data = '';
  if (hasData) {
    if (!PHOTO_TYPES[type]) throw fail_('invalid', 'The photo must be a JPEG, PNG or WebP image.');
    data = String(body.data).replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw fail_('invalid', 'The photo could not be read. Please try another one.');
    if (Math.floor(data.length * 3 / 4) > PHOTO_MAX_BYTES) throw fail_('invalid', 'The photo is too large. Please choose a smaller one.');
    let bytes;
    try {
      bytes = Utilities.base64Decode(data);
    } catch (err) {
      throw fail_('invalid', 'The photo could not be read. Please try another one.');
    }
    const magic = PHOTO_TYPES[type];
    for (let i = 0; i < magic.length; i++) {
      if (((bytes[i] || 0) & 0xff) !== magic[i]) throw fail_('invalid', 'That file is not a JPEG, PNG or WebP image.');
    }
  }

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    throw fail_('busy', 'Busy right now. Please try again.');
  }
  let meta;
  try {
    const current = photoMeta_();
    if (!hasData && !current) throw fail_('invalid', 'Add a photo first.');
    const sheet = photoSheet_();
    if (hasData) {
      const pieces = [];
      for (let i = 0; i < data.length; i += PHOTO_PIECE) pieces.push([data.slice(i, i + PHOTO_PIECE)]);
      const last = sheet.getLastRow();
      if (last >= 3) sheet.getRange(3, 1, last - 2, 1).clearContent();
      sheet.getRange(3, 1, pieces.length, 1).setNumberFormat('@').setValues(pieces);
      meta = { type: type, alt: alt, version: Utilities.getUuid().replace(/-/g, '').slice(0, 12), pieces: pieces.length };
      const width = Number(body.width);
      const height = Number(body.height);
      if (Math.floor(width) === width && Math.floor(height) === height && width >= 1 && height >= 1 && width <= 10000 && height <= 10000) {
        meta.width = width;
        meta.height = height;
      }
    } else {
      meta = Object.assign({}, current, { alt: alt });
    }
    sheet.getRange(2, 1).setNumberFormat('@').setValue(JSON.stringify(meta));
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  return { ok: true, photo: publicPhoto_(meta) };
}

function removePhoto_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss && ss.getSheetByName(PHOTO_TAB);
  if (sheet && sheet.getLastRow() >= 2) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).clearContent();
    SpreadsheetApp.flush();
  }
  return { ok: true, photo: null };
}

// The Photo tab, made the first time a photo is saved and hidden so it stays out of the way.
function photoSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(PHOTO_TAB);
  if (!sheet) {
    sheet = ss.insertSheet(PHOTO_TAB);
    sheet.getRange(1, 1).setValue('The order page photo, stored as text. Change it from the admin page, not here.');
    sheet.hideSheet();
  }
  return sheet;
}

// ---------------------------------------------------------------------------
// Pudo delivery fees
// ---------------------------------------------------------------------------
//
// Sachets go in the smallest box that holds them. Each box matches a Pudo locker size,
// and Pudo charges by size, the same anywhere in South Africa. A fee is the box plus the
// Pudo price (locker to door, or locker to locker), rounded up to the next rand.

const PUDO_SIZES = [
  { code: 'xs', name: 'Extra Small', box: '60 x 17 x 8 cm', kg: 2 },
  { code: 's', name: 'Small', box: '60 x 41 x 8 cm', kg: 5 },
  { code: 'm', name: 'Medium', box: '60 x 41 x 19 cm', kg: 10 }
];
// Room left in each Pudo weight limit for the box itself and the packing paper.
const BOX_ALLOWANCE_G = 250;

function shipTable_(raw) {
  const grams = Math.max(1, parseNumber_(raw.sachet_grams, 130));
  const money = function (k) { return Math.max(0, parseNumber_(raw[k], 0)); };
  const up = function (n) { return Math.ceil(n - 0.000001); };
  const collectBox = String(raw.pudo_collection_box).toLowerCase() !== 'no';
  const tiers = [];
  let upTo = 0;
  PUDO_SIZES.forEach(function (size) {
    const holds = Math.floor(parseNumber_(raw['pudo_' + size.code + '_holds'], 0));
    // Never past Pudo's weight limit, whatever the box could hold.
    const byWeight = Math.floor((size.kg * 1000 - BOX_ALLOWANCE_G) / grams);
    const fits = Math.min(holds, byWeight);
    if (fits <= upTo) return;
    const box = money('pudo_' + size.code + '_box');
    tiers.push({
      upTo: fits, code: size.code, name: size.name, boxSize: size.box,
      door: up(box + money('pudo_' + size.code + '_door')),
      locker: up(box + money('pudo_' + size.code + '_locker')),
      collect: collectBox ? up(box) : 0
    });
    upTo = fits;
  });
  return {
    on: String(raw.pudo_shipping).toLowerCase() !== 'no' && tiers.length > 0,
    grams: grams,
    tiers: tiers,
    max: upTo
  };
}

function shipTier_(ship, qty) {
  for (let i = 0; i < ship.tiers.length; i++) if (qty <= ship.tiers[i].upTo) return ship.tiers[i];
  return null;
}

// For Greg's new-order email: which box to pack and how to send it.
function packLine_(order, s) {
  if (!s.ship.on) return '';
  const tier = shipTier_(s.ship, order.qty);
  if (!tier) return '';
  const kg = Math.round(order.qty * s.ship.grams / 100) / 10;
  const how = order.collect ? 'for collection'
    : /^Pudo locker/.test(order.address) ? 'and send Pudo locker to locker' : 'and send Pudo locker to door';
  return 'Pack in: ' + tier.name + ' box (' + tier.boxSize + '), about ' + kg + ' kg of sachets, ' + how + '.';
}

// ---------------------------------------------------------------------------
// Door delivery priced by The Courier Guy (Ship Logic API)
// ---------------------------------------------------------------------------
//
// The API key is kept in Script properties as COURIER_API_KEY (from The Courier Guy portal).
// Never put it in the website files. COURIER_API_HOST can point at a different Ship Logic
// address (for example the sandbox); it defaults to COURIER_API.
//
// The parcel is the smallest box that holds the sachets (the same boxes as the Pudo
// settings), weighing the sachets plus the box. The customer is charged the cheapest parcel
// rate The Courier Guy offers (its "Flyer" services are for courier bags, not a box), plus courier_extra, rounded up to the next rand. A price is kept
// for 30 minutes, so the order is charged the price the customer was shown.

const COURIER_API = 'https://api.portal.thecourierguy.co.za';
const COURIER_CACHE_SECONDS = 1800;
const COURIER_QUOTES_PER_HOUR = 150; // a cap on new prices asked for from the order page
const PROVINCES = [
  'Eastern Cape', 'Free State', 'Gauteng', 'KwaZulu-Natal', 'Limpopo',
  'Mpumalanga', 'North West', 'Northern Cape', 'Western Cape'
];

function courierKey_() {
  return str_(PropertiesService.getScriptProperties().getProperty('COURIER_API_KEY'));
}

function courierHost_() {
  const h = str_(PropertiesService.getScriptProperties().getProperty('COURIER_API_HOST')).replace(/\/+$/, '');
  return /^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._/-]*)?$/.test(h) ? h : COURIER_API;
}

// "western cape", "Western-Cape" -> "Western Cape". '' when it is not a province.
function province_(text) {
  const t = str_(text).toLowerCase().replace(/[^a-z]/g, '');
  for (let i = 0; i < PROVINCES.length; i++) {
    if (PROVINCES[i].toLowerCase().replace(/[^a-z]/g, '') === t) return PROVINCES[i];
  }
  return '';
}

// "267 High Level Road, Sea Point, Cape Town, 8005[, Western Cape]" -> address parts, or null.
function parseFrom_(text) {
  const parts = str_(text).split(',').map(function (p) { return p.trim(); }).filter(Boolean);
  let code = '';
  let prov = '';
  const rest = [];
  parts.forEach(function (p) {
    if (!code && /^\d{4}$/.test(p)) code = p;
    else if (!prov && province_(p)) prov = province_(p);
    else if (!/^south africa$/i.test(p)) rest.push(p);
  });
  if (!code || rest.length < 2) return null;
  return {
    street: rest[0],
    unit: '',
    suburb: rest[1],
    city: rest[2] || rest[1],
    code: code,
    province: prov || 'Western Cape'
  };
}

// Where parcels leave from: the courier_from setting, else the collection address.
function courierFrom_(s) {
  return parseFrom_(readSettings_().courier_from) || parseFrom_(s.collectAddress);
}

// A door address in parts, cleaned. Missing parts are left blank for doorMissing_ to name.
function readDoor_(d) {
  return {
    street: clean_(d.street, 120),
    unit: clean_(d.unit, 80),
    suburb: clean_(d.suburb, 80),
    city: clean_(d.city, 80),
    code: str_(d.code).replace(/\D/g, '').slice(0, 4),
    province: province_(d.province)
  };
}

function doorMissing_(d) {
  if (!d.street) return 'Please enter your street address.';
  if (!d.suburb) return 'Please enter your suburb.';
  if (!d.city) return 'Please enter your city or town.';
  if (!/^\d{4}$/.test(d.code)) return 'Please enter your 4-digit postal code.';
  if (!d.province) return 'Please choose your province.';
  return '';
}

// The address as one line, for the Orders sheet, the invoice and Greg.
function doorLine_(d) {
  return [d.unit, d.street, d.suburb, d.city, d.code].filter(Boolean).join(', ').slice(0, 300);
}

function shipAddress_(d, type) {
  return {
    type: type,
    company: type === 'business' ? 'Supa Juice' : '',
    street_address: d.street,
    local_area: d.suburb,
    city: d.city,
    zone: d.province,
    country: 'ZA',
    code: d.code,
    entered_address: [d.unit, d.street, d.suburb, d.city, d.code, 'South Africa'].filter(Boolean).join(', ')
  };
}

// The box for this many sachets, in cm and kg, or null when they don't fit the biggest box.
function courierParcel_(s, qty) {
  const tier = shipTier_(s.ship, qty);
  if (!tier) return null;
  const dims = (tier.boxSize.match(/\d+(\.\d+)?/g) || []).map(Number);
  if (dims.length < 3) return null;
  return {
    submitted_length_cm: dims[0],
    submitted_width_cm: dims[1],
    submitted_height_cm: dims[2],
    submitted_weight_kg: Math.round((qty * s.ship.grams + BOX_ALLOWANCE_G) / 10) / 100
  };
}

// A short fingerprint for a cache key. Not for security: the key is only ever ours.
function hashText_(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 + c, 2246822519) >>> 0;
  }
  return h1.toString(36) + h2.toString(36);
}

// A delivery date from The Courier Guy -> "Thu 26 Nov" (Cape Town), or '' when it can't be read.
function etaText_(text) {
  const t = Date.parse(str_(text));
  if (!isFinite(t)) return '';
  const d = new Date(t + COLLECT_UTC_OFFSET * 3600000);
  return DAY_NAMES[d.getUTCDay()] + ' ' + d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()];
}

// The Courier Guy's cheapest price to this door: { fee, rate, service, eta }.
// Throws no_quote when it cannot be priced (no key, too many gels, an address it can't find).
function courierQuote_(s, d, qty) {
  const key = courierKey_();
  const from = courierFrom_(s);
  if (!key || !from) throw fail_('no_quote', 'Delivery prices are not switched on.');
  const missing = doorMissing_(d);
  if (missing) throw fail_('invalid', missing);
  const parcel = courierParcel_(s, qty);
  if (!parcel) throw fail_('no_quote', 'For more than ' + s.ship.max + ' gels, please send us a DM and we will arrange delivery.');

  const extra = Math.max(0, parseNumber_(readSettings_().courier_extra, 0));
  const cacheKey = 'cq_' + hashText_(JSON.stringify([d.street, d.suburb, d.city, d.code, d.province,
    from.street, from.code, parcel, extra]).toLowerCase());
  const cache = CacheService.getScriptCache();
  const cached = cache.get(cacheKey);
  if (cached) {
    try { return JSON.parse(cached); } catch (err) { /* ask for a fresh one */ }
  }

  const today = Utilities.formatDate(new Date(), 'Africa/Johannesburg', 'yyyy-MM-dd HH:mm').slice(0, 10);
  const payload = {
    collection_address: shipAddress_(from, 'business'),
    delivery_address: shipAddress_(d, 'residential'),
    parcels: [parcel],
    declared_value: round2_(s.price * qty),
    collection_min_date: today,
    delivery_min_date: today
  };
  let res;
  try {
    res = UrlFetchApp.fetch(courierHost_() + '/rates', {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + key },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });
  } catch (err) {
    console.error('Courier Guy rates failed: ' + err);
    throw fail_('no_quote', 'We could not get a delivery price just now.');
  }
  let json = null;
  try { json = JSON.parse(res.getContentText()); } catch (err) { json = null; }
  const rates = json && Array.isArray(json.rates) ? json.rates : [];
  let best = null;
  rates.forEach(function (r) {
    const rate = parseNumber_(r && r.rate, NaN);
    if (!isFinite(rate) || rate <= 0) return;
    if (/flyer/i.test(str_(r.service_level && r.service_level.name))) return;
    if (!best || rate < best.rate) best = { rate: rate, level: (r && r.service_level) || {} };
  });
  if (res.getResponseCode() >= 300 || !best) {
    console.error('Courier Guy rates: ' + res.getResponseCode() + ' ' + String(res.getContentText()).slice(0, 500));
    throw fail_('no_quote', 'We could not get a delivery price for that address. Check the suburb and postal code.');
  }
  const quote = {
    fee: Math.ceil(best.rate + extra - 0.000001),
    rate: round2_(best.rate),
    service: clean_(best.level.name, 40) || 'Courier',
    eta: etaText_(best.level.delivery_date_to || best.level.delivery_date_from)
  };
  try { cache.put(cacheKey, JSON.stringify(quote), COURIER_CACHE_SECONDS); } catch (err) { /* fine without */ }
  return quote;
}

// What the customer sees: the price and the service. Not the courier's delivery date: the
// order page shows a range of working days instead, which allows for making the batch.
function publicQuote_(q) {
  return { fee: q.fee, service: q.service };
}

// The order page asks for the door price once the address is filled in.
function deliveryQuote_(body) {
  const qty = Number(body.qty);
  if (!isFinite(qty) || Math.floor(qty) !== qty || qty < 1 || qty > 500) throw fail_('invalid', 'Please choose your gels first.');
  const d = readDoor_(body.door && typeof body.door === 'object' ? body.door : {});
  const s = readTypedSettings_();
  if (!courierKey_() || !courierFrom_(s)) throw fail_('no_quote', 'Delivery prices are not switched on.');
  const missing = doorMissing_(d);
  if (missing) throw fail_('invalid', missing);

  // At most COURIER_QUOTES_PER_HOUR new prices an hour from the order page.
  const cache = CacheService.getScriptCache();
  const hourKey = 'cq_n_' + Utilities.formatDate(new Date(), 'Africa/Johannesburg', 'yyyy-MM-dd HH:mm').slice(0, 13);
  const used = Number(cache.get(hourKey) || 0);
  if (used >= COURIER_QUOTES_PER_HOUR) throw fail_('busy', 'We are busy right now. Please try again in a few minutes.');
  try { cache.put(hourKey, String(used + 1), 3700); } catch (err) { /* fine without */ }

  return { ok: true, quote: publicQuote_(courierQuote_(s, d, qty)) };
}

// ---------------------------------------------------------------------------
// Card payments (Paystack)
// ---------------------------------------------------------------------------
//
// The secret key is kept in Script properties as PAYSTACK_SECRET_KEY: sk_test_... while
// trying it out, sk_live_... for real money. Without it the order page offers bank transfer only.

const PAYSTACK_API = 'https://api.paystack.co';
const PAYSTACK_CURRENCY = 'ZAR';
const ORDER_PAGE = 'https://supajuice.co.za/';
const REFERENCE_PATTERN = /^[A-Za-z0-9.=-]{6,100}$/;

function paystackKey_() {
  const k = str_(PropertiesService.getScriptProperties().getProperty('PAYSTACK_SECRET_KEY'));
  return /^sk_(test|live)_[A-Za-z0-9]+$/.test(k) ? k : '';
}

function paystack_(method, path, payload) {
  const key = paystackKey_();
  if (!key) throw fail_('not_ready', 'Card payments are not switched on. Please pay by bank transfer.');
  const options = { method: method, headers: { Authorization: 'Bearer ' + key }, muteHttpExceptions: true };
  if (payload) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(payload);
  }
  let res;
  try {
    res = UrlFetchApp.fetch(PAYSTACK_API + path, options);
  } catch (err) {
    throw fail_('pay_failed', 'Could not reach the card payment service. Please try again in a moment.');
  }
  let json = null;
  try {
    json = JSON.parse(res.getContentText());
  } catch (err) {
    json = null;
  }
  return { code: res.getResponseCode(), json: json && typeof json === 'object' ? json : {} };
}

// Every order can be paid by card: collection, Pudo locker and door delivery. A door order
// that waited for Greg's fee can be paid once he has accepted it, from the invoice email.
function cardAllowed_(order) {
  return !!order;
}

// The link in an unpaid invoice email that opens Paystack for that order. The email is
// after # so it never reaches a server; startPayment_ checks it matches the order.
function payLink_(order) {
  return ORDER_PAGE + '?pay=' + encodeURIComponent(order.invoice) + '#' + encodeURIComponent(order.email);
}

// The pay-by-card line for an unpaid order, or '' when there is none.
function payLine_(order) {
  if (order.status !== STATUS.AWAITING || !order.email || !cardAllowed_(order) || !paystackKey_()) return '';
  return 'Pay securely by card, Apple Pay or Google Pay: ' + payLink_(order);
}

// The customer taps "Pay now" on the confirmation screen, or the link in their invoice
// email. Only an order that is waiting for payment can be paid, and only with the email it
// was placed with.
function startPayment_(body) {
  const invoice = clean_(body.invoice, 32);
  const email = clean_(body.email, 120).toLowerCase();
  const returnUrl = String(body.returnUrl || '');
  if (!/^https?:\/\/[^\s"'<>?#]{1,280}$/.test(returnUrl)) throw fail_('bad_request', 'Could not start the payment.');

  const sheet = ordersSheet_();
  const rowNum = findRow_(sheet, invoice);
  const row = rowNum ? sheet.getRange(rowNum, 1, 1, HEADERS.length).getValues()[0] : null;
  if (!row || !email || str_(row[COL.EMAIL]).toLowerCase() !== email) throw fail_('not_found', 'We could not find that order.');
  const order = rowToOrder_(row);
  if (order.status === STATUS.PAID || order.status === STATUS.DELIVERED) return { ok: true, paid: true };
  if (order.status !== STATUS.AWAITING) throw fail_('invalid', 'Order ' + order.invoice + ' is ' + order.status + ' and cannot be paid.');

  // Each try gets its own reference: Paystack never accepts the same one twice.
  const reference = order.invoice + '-' + Utilities.getUuid().replace(/-/g, '').slice(0, 10);
  const r = paystack_('post', '/transaction/initialize', {
    email: order.email,
    amount: Math.round(order.total * 100),
    currency: PAYSTACK_CURRENCY,
    reference: reference,
    callback_url: returnUrl,
    // Card and Apple Pay only: no Instant EFT or bank transfer.
    channels: ['card', 'apple_pay'],
    metadata: { invoice: order.invoice, cancel_action: returnUrl }
  });
  const url = r.json.data && r.json.data.authorization_url;
  if (!r.json.status || typeof url !== 'string' || !/^https:\/\//.test(url)) {
    console.error('Paystack initialize failed: ' + r.code + ' ' + JSON.stringify(r.json));
    throw fail_('pay_failed', 'Card payment is not working right now. Please try again in a moment.');
  }
  return { ok: true, url: url, reference: reference };
}

// After paying, Paystack sends the customer back with the reference (and calls the
// webhook). Either way this asks Paystack whether the money really came in.
function confirmPayment_(body) {
  const reference = String(body.reference || '');
  if (!REFERENCE_PATTERN.test(reference)) throw fail_('bad_request', 'That payment reference is not right.');

  const r = paystack_('get', '/transaction/verify/' + encodeURIComponent(reference));
  if (r.code === 404 || (r.json.status === false && r.code < 500)) throw fail_('not_found', 'We could not find that payment.');
  const tx = r.json.data;
  if (!r.json.status || !tx || typeof tx !== 'object') {
    throw fail_('pay_failed', 'We could not check your payment just now. Please try again in a moment.');
  }

  let meta = tx.metadata;
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch (err) { meta = null; }
  }
  const invoice = clean_(meta && meta.invoice ? meta.invoice : reference.replace(/-[A-Za-z0-9]+$/, ''), 32);
  const sheet = ordersSheet_();
  const rowNum = findRow_(sheet, invoice);
  if (!rowNum) throw fail_('not_found', 'We could not find the order for that payment.');
  let order = rowToOrder_(sheet.getRange(rowNum, 1, 1, HEADERS.length).getValues()[0]);
  const s = readTypedSettings_();

  if (tx.status !== 'success') {
    return Object.assign(orderResponse_(order, s), { paid: false, payment: str_(tx.status) });
  }

  // Paid, but not the amount on the order (for example the order was changed meanwhile).
  if (Number(tx.amount) !== Math.round(order.total * 100) || String(tx.currency || '').toUpperCase() !== PAYSTACK_CURRENCY) {
    const key = 'PAY_MISMATCH_' + reference;
    const props = PropertiesService.getScriptProperties();
    if (!props.getProperty(key)) {
      props.setProperty(key, '1');
      if (s.alertEmail) {
        MailApp.sendEmail(s.alertEmail, 'Check card payment for ' + order.invoice,
          'Paystack received ' + money_(Number(tx.amount) / 100, s.currency) + ' (reference ' + reference + ') for ' +
          order.invoice + ', but the order total is ' + money_(order.total, s.currency) + '.\n\n' +
          'The order was not marked paid. Check it on the admin page and in Paystack.');
      }
    }
    throw fail_('pay_mismatch', 'We received your payment, but it does not match the order total. We will be in touch to sort it out.');
  }

  if (order.status === STATUS.AWAITING) {
    // Note the card payment on the order, then mark it paid. That sends the paid invoice
    // and, for a collection, the calendar invite.
    const lock = LockService.getScriptLock();
    try {
      lock.waitLock(20000);
    } catch (err) {
      throw fail_('busy', 'We are busy right now. Your payment is safe: please try again in a moment.');
    }
    try {
      const notesCell = sheet.getRange(rowNum, COL.NOTES + 1);
      const notes = str_(notesCell.getValue());
      const tag = 'Paid by card (Paystack ' + reference + ')';
      if (notes.indexOf(tag) === -1) notesCell.setValue(safe_((notes ? notes + ' · ' : '') + tag));
    } finally {
      lock.releaseLock();
    }
    const out = setStatus_({ invoice: order.invoice, status: STATUS.PAID });
    order = out.order;
    alertPaid_(order, s);
    return Object.assign(orderResponse_(order, s, out.emailed), { paid: true });
  }
  return Object.assign(orderResponse_(order, s), { paid: order.status === STATUS.PAID || order.status === STATUS.DELIVERED });
}

// Tells Greg once that an order is paid by card and ready to pack. The return from Paystack
// and its webhook can both get here, so a note in Script properties makes it only once.
function alertPaid_(order, s) {
  const props = PropertiesService.getScriptProperties();
  const key = 'ALERT_' + order.invoice;
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    return;
  }
  let note;
  try {
    note = readAlertNote_(props, key);
    if (note.paid) return;
    note.paid = true;
    props.setProperty(key, JSON.stringify({ paid: true }));
  } finally {
    lock.releaseLock();
  }
  sendAlert_(order, s, note.quote || null, 'paid');
}

function readAlertNote_(props, key) {
  try {
    const v = JSON.parse(props.getProperty(key) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch (err) {
    return {};
  }
}

// The customer chose to pay by bank transfer on the confirmation screen. Greg is told
// (once), and the customer is emailed the invoice with the bank details.
function payByEft_(body) {
  const invoice = clean_(body.invoice, 32);
  const email = clean_(body.email, 120).toLowerCase();
  const sheet = ordersSheet_();
  const rowNum = findRow_(sheet, invoice);
  const row = rowNum ? sheet.getRange(rowNum, 1, 1, HEADERS.length).getValues()[0] : null;
  if (!row || !email || str_(row[COL.EMAIL]).toLowerCase() !== email) throw fail_('not_found', 'We could not find that order.');
  const order = rowToOrder_(row);
  if (order.status !== STATUS.AWAITING) return { ok: true };

  const props = PropertiesService.getScriptProperties();
  const key = 'ALERT_' + order.invoice;
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    throw fail_('busy', 'We are busy right now. Please try again in a moment.');
  }
  let note;
  try {
    note = readAlertNote_(props, key);
    if (note.eft || note.paid) return { ok: true };
    note.eft = true;
    props.setProperty(key, JSON.stringify(note));
  } finally {
    lock.releaseLock();
  }
  const s = readTypedSettings_();
  sendAlert_(order, s, note.quote || null, 'eft');
  return { ok: true, emailed: emailInvoice_(order, s) };
}

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------
//
// A customer answers the questions on subscribe.html, which suggests a plan (Supa 10, 15, 25
// or 40 gels a month, from the sub_plans setting), and subscribes. Each subscription is one row
// in the Subscriptions tab. Its first box is an order made straight away and paid on the page.
// After that, once a month (sendSubscriptionBoxes, a daily run made by setup), a new box order
// is made and the customer is emailed "your box is ready, tap to pay", with the pay link and a
// link to manage the subscription. Nothing is charged automatically.
//
// The manage link carries a secret token (after # so it never reaches a server log). With it
// the customer can pause, skip, resume, cancel, change their plan or flavours, and set a race
// date. A month before that race, the box email suggests the next plan up. It never upgrades
// by itself. Greg sees and can pause, resume or cancel subscriptions on the admin page.
//
// Boxes are ordinary orders (source "sub") with the subscription noted on them, so paying,
// packing, delivery and the "ready to pack" email all work as for any order.

const SUBS_TAB = 'Subscriptions';
const SUB_HEADERS = ['ID', 'Created', 'Status', 'Gels', 'Price per gel', 'Name', 'Email', 'Contact', 'Delivery',
  'Address', 'Door', 'Flavours', 'Next box', 'Last box', 'Paused until', 'Race date', 'Answers', 'Token',
  'Upgrade asked', 'Cancelled on', 'Request ID', 'Boxes'];
const SC = {
  ID: 0, CREATED: 1, STATUS: 2, QTY: 3, PRICE: 4, NAME: 5, EMAIL: 6, CONTACT: 7, SHIP: 8,
  ADDRESS: 9, DOOR: 10, FLAVOURS: 11, NEXT: 12, LAST: 13, PAUSED: 14, RACE: 15, ANSWERS: 16, TOKEN: 17,
  UPGRADE: 18, CANCELLED: 19, REQUEST: 20, BOXES: 21
};
const SUB_FORMATS = SUB_HEADERS.map(function (h, i) { return i === SC.QTY || i === SC.BOXES ? '0' : i === SC.PRICE ? '0.00' : '@'; });
const SUB_STATUS = { ACTIVE: 'Active', PAUSED: 'Paused', CANCELLED: 'Cancelled' };
const SUB_PAGE = ORDER_PAGE + 'subscribe.html';
const SUB_HANDLER = 'sendSubscriptionBoxes';
const SUB_HOUR = 9;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

// "10 22, 15 21": [{ qty: 10, price: 22 }, { qty: 15, price: 21 }], smallest first.
// [] when blank (no new subscriptions), null when it cannot be read.
function parseSubPlans_(text) {
  const t = String(text || '').trim();
  if (!t) return [];
  const out = [];
  const parts = t.split(',');
  for (let i = 0; i < parts.length; i++) {
    const m = parts[i].trim().match(/^(\d+)\s+R?\s*(\d+(?:[.,]\d{1,2})?)$/i);
    if (!m) return null;
    const qty = Number(m[1]);
    const price = round2_(Number(m[2].replace(',', '.')));
    if (qty < 1 || qty > 200 || !(price > 0) || price > 10000) return null;
    if (out.length && qty <= out[out.length - 1].qty) return null;
    out.push({ qty: qty, price: price });
  }
  return out;
}

function planFor_(plans, qty) {
  return plans.filter(function (p) { return p.qty === qty; })[0] || null;
}

function planName_(qty) {
  return 'Supa ' + qty;
}

function subsSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SUBS_TAB);
  if (!sheet) {
    sheet = ss.insertSheet(SUBS_TAB);
    sheet.getRange(1, 1, 1, SUB_HEADERS.length).setValues([SUB_HEADERS]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

// ----- Dates. Plain "yyyy-mm-dd" text in Cape Town time, worked out with UTC arithmetic. -----

function todayText_() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm').slice(0, 10);
}

function dateMs_(text) {
  const m = DATE_PATTERN.exec(text || '');
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
}

function dateText_(ms) {
  return dayOf_(ms).date;
}

// The same day a month later. Days after the 28th become the 28th, so every month has one.
function addMonths_(text, n) {
  const m = DATE_PATTERN.exec(text);
  const total = Number(m[1]) * 12 + Number(m[2]) - 1 + n;
  const day = Math.min(Number(m[3]), 28);
  return dateText_(Date.UTC(Math.floor(total / 12), total % 12, day));
}

// "Mon 12 Jan 2027"
function longDate_(text) {
  const ms = dateMs_(text);
  if (!isFinite(ms)) return '';
  return dayOf_(ms).label + ' ' + text.slice(0, 4);
}

// A race date from a page: "yyyy-mm-dd" from today to two years ahead, or ''.
function readRaceDate_(v) {
  const text = str_(v);
  if (!text) return '';
  const ms = dateMs_(text);
  const today = dateMs_(todayText_());
  if (!isFinite(ms) || dateText_(ms) !== text) throw fail_('invalid', 'That race date does not look right.');
  if (ms < today || ms > today + 731 * DAY_MS) throw fail_('invalid', 'Please pick a race date from today to two years ahead.');
  return text;
}

// ----- Rows -----

function rowToSub_(r) {
  let flavours = null;
  let door = null;
  try { flavours = JSON.parse(str_(r[SC.FLAVOURS]) || 'null'); } catch (err) { flavours = null; }
  try { door = JSON.parse(str_(r[SC.DOOR]) || 'null'); } catch (err) { door = null; }
  return {
    id: str_(r[SC.ID]),
    created: str_(r[SC.CREATED]),
    status: str_(r[SC.STATUS]),
    qty: Number(r[SC.QTY]) || 0,
    price: Number(r[SC.PRICE]) || 0,
    name: str_(r[SC.NAME]),
    email: str_(r[SC.EMAIL]),
    contact: str_(r[SC.CONTACT]),
    ship: str_(r[SC.SHIP]),
    address: str_(r[SC.ADDRESS]),
    door: door && typeof door === 'object' ? door : null,
    flavours: flavours && typeof flavours === 'object' ? flavours : null,
    nextBox: str_(r[SC.NEXT]),
    lastBox: str_(r[SC.LAST]),
    pausedUntil: str_(r[SC.PAUSED]),
    raceDate: str_(r[SC.RACE]),
    answers: str_(r[SC.ANSWERS]),
    token: str_(r[SC.TOKEN]),
    upgradeAsked: str_(r[SC.UPGRADE]),
    cancelledOn: str_(r[SC.CANCELLED]),
    requestId: str_(r[SC.REQUEST]),
    boxes: Number(r[SC.BOXES]) || 0
  };
}

function subToRow_(o) {
  const r = [];
  r[SC.ID] = o.id; r[SC.CREATED] = o.created; r[SC.STATUS] = o.status; r[SC.QTY] = o.qty; r[SC.PRICE] = o.price;
  r[SC.NAME] = safe_(o.name); r[SC.EMAIL] = safe_(o.email); r[SC.CONTACT] = safe_(o.contact); r[SC.SHIP] = o.ship;
  r[SC.ADDRESS] = safe_(o.address); r[SC.DOOR] = o.door ? JSON.stringify(o.door) : '';
  r[SC.FLAVOURS] = o.flavours ? JSON.stringify(o.flavours) : '';
  r[SC.NEXT] = o.nextBox; r[SC.LAST] = o.lastBox; r[SC.PAUSED] = o.pausedUntil; r[SC.RACE] = o.raceDate;
  r[SC.ANSWERS] = safe_(o.answers); r[SC.TOKEN] = o.token; r[SC.UPGRADE] = o.upgradeAsked;
  r[SC.CANCELLED] = o.cancelledOn; r[SC.REQUEST] = o.requestId; r[SC.BOXES] = o.boxes;
  return r;
}

function writeSub_(sheet, rowNum, sub) {
  if (rowNum > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), Math.max(100, rowNum - sheet.getMaxRows()));
  const range = sheet.getRange(rowNum, 1, 1, SUB_HEADERS.length);
  setFormats_(range, [SUB_FORMATS]);
  range.setValues([subToRow_(sub)]);
}

// [{ rowNum, sub }] for every subscription.
function allSubs_(sheet) {
  const last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, SUB_HEADERS.length).getValues()
    .map(function (r, i) { return { rowNum: i + 2, sub: rowToSub_(r) }; })
    .filter(function (x) { return x.sub.id !== ''; });
}

function findSub_(sheet, test) {
  return allSubs_(sheet).filter(function (x) { return test(x.sub); })[0] || null;
}

function nextSubId_(sheet) {
  const props = PropertiesService.getScriptProperties();
  let highest = Number(props.getProperty('LAST_SUB_NO') || 0);
  allSubs_(sheet).forEach(function (x) {
    const m = /(\d+)\s*$/.exec(x.sub.id);
    if (m) highest = Math.max(highest, parseInt(m[1], 10));
  });
  props.setProperty('LAST_SUB_NO', String(highest + 1));
  return 'SUB-' + String(highest + 1).padStart(4, '0');
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    throw fail_('busy', 'We are busy right now. Please try again in a moment.');
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

// Splits a plan between the flavours like the customer had it: one flavour stays one flavour,
// otherwise as even as it goes, the first flavour taking any odd one.
function splitFlavours_(old, qty) {
  const out = {};
  FLAVOURS.forEach(function (f) { out[f.key] = 0; });
  const used = old ? FLAVOURS.filter(function (f) { return old[f.key] > 0; }) : [];
  if (used.length === 1) {
    out[used[0].key] = qty;
    return out;
  }
  const list = used.length ? used : FLAVOURS;
  list.forEach(function (f, i) {
    out[f.key] = Math.floor(qty / list.length) + (i < qty % list.length ? 1 : 0);
  });
  return out;
}

// ----- Boxes -----

// Makes this month's box for a subscription: an order at the plan's price. The request id
// makes it once per subscription per date, so a retry never makes a second box.
function makeBox_(sub, dateText, number) {
  const body = {
    name: sub.name, contact: sub.contact, email: sub.email, qty: sub.qty, unitPrice: sub.price,
    flavours: sub.flavours, requestId: 'sub_' + sub.id.replace(/[^A-Za-z0-9]/g, '') + '_' + dateText.replace(/-/g, ''),
    notes: 'Subscription ' + sub.id + ' (' + planName_(sub.qty) + '), box ' + number +
      (sub.ship === 'collect' ? '. Arrange a collection time with the customer.' : '')
  };
  if (sub.ship === 'collect') body.collect = true;
  else if (sub.ship === 'locker') { body.ship = 'locker'; body.address = sub.address; }
  else if (sub.door) body.door = sub.door;
  else body.address = sub.address;
  return createOrder_(body, 'sub').order;
}

// The latest box of a subscription, or null.
function lastBoxOrder_(sub) {
  if (!sub.lastBox) return null;
  const sheet = ordersSheet_();
  const rowNum = findRow_(sheet, sub.lastBox);
  return rowNum ? rowToOrder_(sheet.getRange(rowNum, 1, 1, HEADERS.length).getValues()[0]) : null;
}

// A box nobody paid for is cancelled when a newer one replaces it, so unpaid boxes never pile up.
function dropUnpaidBox_(sub) {
  const old = lastBoxOrder_(sub);
  if (old && (old.status === STATUS.AWAITING || old.status === STATUS.REQUESTED)) {
    setStatus_({ invoice: old.invoice, status: STATUS.CANCELLED });
    return true;
  }
  return false;
}

// Makes a box now and keeps the subscription up to date. Returns the order.
function sendBox_(rowNum, sub, s, opts) {
  opts = opts || {};
  const today = todayText_();
  const boxDate = opts.date || today;
  dropUnpaidBox_(sub);
  // A replacement box keeps its number and gets a request id of its own.
  const number = opts.replace ? Math.max(1, sub.boxes) : sub.boxes + 1;
  const order = makeBox_(sub, opts.replace ? today + 'x' + Date.now().toString(36) : boxDate, number);
  const upgrade = opts.replace ? null : upgradeFor_(sub, s, boxDate);
  withLock_(function () {
    const sheet = subsSheet_();
    const fresh = rowToSub_(sheet.getRange(rowNum, 1, 1, SUB_HEADERS.length).getValues()[0]);
    if (fresh.id !== sub.id) return;
    fresh.lastBox = order.invoice;
    if (!opts.replace) fresh.boxes = fresh.boxes + 1;
    if (!opts.keepNext) fresh.nextBox = addMonths_(boxDate, 1);
    if (upgrade) fresh.upgradeAsked = fresh.raceDate;
    writeSub_(sheet, rowNum, fresh);
    Object.assign(sub, fresh);
  });
  emailBox_(sub, order, s, upgrade, opts.first ? 'first' : opts.replace ? 'changed' : 'monthly');
  return order;
}

// A race in the month after this box, on a plan with a bigger one above it, and not asked
// about for this race yet: the next plan up. Otherwise null.
function upgradeFor_(sub, s, boxDate) {
  if (!sub.raceDate || sub.upgradeAsked === sub.raceDate) return null;
  const race = dateMs_(sub.raceDate);
  const box = dateMs_(boxDate);
  if (!(race >= box && race < dateMs_(addMonths_(boxDate, 1)) + 7 * DAY_MS)) return null;
  const bigger = s.subPlans.filter(function (p) { return p.qty > sub.qty; })[0];
  return bigger || null;
}

function manageLink_(sub, extra) {
  return SUB_PAGE + '#manage=' + sub.token + (extra || '');
}

function boxLine_(sub, order, s) {
  const what = order.qty + ' gels' + (flavourText_(order) ? ' (' + flavourText_(order) + ')' : '');
  if (order.status === STATUS.REQUESTED) return what + ', ' + money_(order.total, s.currency) + ' plus delivery.';
  const how = order.collect ? 'collection' : order.fee > 0 ? 'delivery ' + money_(order.fee, s.currency) : 'free delivery';
  return what + ', ' + money_(order.total, s.currency) + ' with ' + how + '.';
}

// The box email: what is in it, the tap-to-pay link, and where to manage the subscription.
// kind: 'first' (just subscribed), 'monthly', or 'changed' (a new plan or flavours).
function boxEmailText_(sub, order, s, upgrade, kind) {
  const lines = ['Hi ' + sub.name + ',', ''];
  if (kind === 'first') {
    lines.push('Welcome to ' + s.brand + ' subscriptions! You are on ' + planName_(sub.qty) + ': ' +
      sub.qty + ' gels every month at ' + money_(sub.price, s.currency) + ' a gel.', '',
    'Your first box (' + order.invoice + '): ' + boxLine_(sub, order, s));
  } else if (kind === 'changed') {
    lines.push('Your subscription is now ' + planName_(sub.qty) + '. Here is your box with the change (' + order.invoice + '): ' + boxLine_(sub, order, s));
  } else {
    lines.push('Your ' + planName_(sub.qty) + ' box is ready (' + order.invoice + '): ' + boxLine_(sub, order, s));
  }
  lines.push('');
  if (order.status === STATUS.REQUESTED) {
    lines.push('We will email you the delivery fee for your address shortly. Then you can pay with one tap.');
  } else if (order.status === STATUS.AWAITING && payLine_(order)) {
    lines.push('Tap to pay, and we will make it fresh and get it to you:', payLink_(order));
  } else if (order.status === STATUS.AWAITING) {
    lines.push('Your invoice with the payment details is on its way in a separate email.');
  }
  if (order.collect && order.status !== STATUS.CANCELLED) lines.push('', 'We will be in touch to arrange a collection time in ' + s.collectNote + '.');
  if (upgrade) {
    lines.push('', 'Race month! ' + longDate_(sub.raceDate) + ' is coming up. Most people use a few more gels for race practice and the day itself. ' +
      'Want ' + planName_(upgrade.qty) + ' (' + upgrade.qty + ' gels) for this box instead? Tap here to switch: ' +
      manageLink_(sub, '&plan=' + upgrade.qty));
  }
  lines.push('', 'Off-season, injured or racing soon? Pause, skip a month, change your plan or flavours, or cancel any time:',
    manageLink_(sub), '', 'Thanks for fuelling with us,', s.brand);
  return lines.join('\n');
}

function emailBox_(sub, order, s, upgrade, kind) {
  try {
    if (MailApp.getRemainingDailyQuota() < 1) throw new Error('the daily email quota is used up');
    const subject = kind === 'first' ? 'Welcome to your ' + s.brand + ' subscription (' + planName_(sub.qty) + ')'
      : kind === 'changed' ? 'Your ' + planName_(sub.qty) + ' box (' + order.invoice + ')'
      : 'Your ' + planName_(sub.qty) + ' box is ready (' + order.invoice + ')';
    const message = { to: sub.email, subject: subject, body: boxEmailText_(sub, order, s, upgrade, kind), name: s.brand };
    if (EMAIL_PATTERN.test(s.alertEmail)) message.replyTo = s.alertEmail;
    MailApp.sendEmail(message);
  } catch (err) {
    console.error('Box email failed for ' + sub.id + ': ' + err);
  }
  // Without card payments, the invoice with the bank details goes too.
  if (order.status === STATUS.AWAITING && !paystackKey_()) emailInvoice_(order, s);
}

// ----- Subscribing -----

function subscribe_(body) {
  if (body.website) throw fail_('rejected', 'Could not subscribe.');
  const s = readTypedSettings_();
  if (!s.ready || !s.subPlans.length) throw fail_('not_ready', 'Subscriptions are not open yet.');
  const qty = Number(body.plan);
  const plan = planFor_(s.subPlans, qty);
  if (!plan) throw fail_('price_changed', 'That plan has changed. Please pick your plan again.', { config: publicConfig_(s) });
  const requestId = /^[A-Za-z0-9_-]{8,64}$/.test(String(body.requestId || '')) ? String(body.requestId) : '';
  if (!requestId) throw fail_('bad_request', 'Could not subscribe. Please reload the page and try again.');
  const name = clean_(body.name, 80);
  const email = clean_(body.email, 120);
  if (!name) throw fail_('invalid', 'Please enter your name.');
  if (!email || !EMAIL_PATTERN.test(email)) throw fail_('invalid', 'Please enter an email address that works: your box emails go there.');
  const ship = body.collect === true ? 'collect' : body.ship === 'locker' ? 'locker' : 'door';
  const door = ship === 'door' && body.door && typeof body.door === 'object' ? readDoor_(body.door) : null;
  const raceDate = readRaceDate_(body.raceDate);
  const flavours = readFlavours_(body.flavours, qty) || splitFlavours_(null, qty);

  // The same request again (a double tap) gives back the subscription it already made.
  const sheet = subsSheet_();
  const existing = findSub_(sheet, function (x) { return x.requestId === requestId; });
  if (existing) {
    const box = lastBoxOrder_(existing.sub);
    return { ok: true, sub: publicSub_(existing.sub, s, box), order: box, token: existing.sub.token };
  }

  // The first box: checked and priced like any order (address, delivery fee, expected total).
  takeKioskSlot_();
  const today = todayText_();
  const first = createOrder_({
    name: name, contact: clean_(body.contact, 80), email: email, qty: qty, unitPrice: plan.price, flavours: flavours,
    collect: ship === 'collect', ship: ship === 'locker' ? 'locker' : '', address: ship === 'door' && door ? '' : body.address,
    door: door, requestId: requestId, expectedTotal: body.expectedTotal,
    notes: 'Subscription (' + planName_(qty) + '), box 1' + (ship === 'collect' ? '. Arrange a collection time with the customer.' : '')
  }, 'sub').order;

  const sub = withLock_(function () {
    const again = findSub_(sheet, function (x) { return x.requestId === requestId; });
    if (again) return again.sub;
    const made = {
      id: nextSubId_(sheet), created: nowString_(), status: SUB_STATUS.ACTIVE, qty: qty, price: plan.price,
      name: name, email: email, contact: clean_(body.contact, 80), ship: ship,
      address: ship === 'door' ? first.address : ship === 'locker' ? clean_(body.address, 300) : '',
      door: door, flavours: flavours, nextBox: addMonths_(today, 1), lastBox: first.invoice, pausedUntil: '',
      raceDate: raceDate, answers: clean_(body.answers, 400), token: newKey_(), upgradeAsked: '', cancelledOn: '',
      requestId: requestId, boxes: 1
    };
    writeSub_(sheet, sheet.getLastRow() + 1, made);
    SpreadsheetApp.flush();
    return made;
  });
  // Put the subscription on the first box, now that it has a number.
  try {
    const orders = ordersSheet_();
    const rowNum = findRow_(orders, first.invoice);
    if (rowNum) orders.getRange(rowNum, COL.NOTES + 1).setValue(safe_(first.notes.replace('Subscription (', 'Subscription ' + sub.id + ' (')));
  } catch (err) {
    console.error('Could not note the subscription on ' + first.invoice + ': ' + err);
  }
  emailBox_(sub, first, s, null, 'first');
  alertSub_(sub, s, 'New subscription ' + sub.id + ': ' + planName_(sub.qty) + ' for ' + sub.name,
    'First box: ' + first.invoice + ' (' + first.status + ').');
  return { ok: true, sub: publicSub_(sub, s, first), order: first, token: sub.token };
}

// Tells Greg about a new, changed or cancelled subscription.
function alertSub_(sub, s, subject, extra) {
  if (!EMAIL_PATTERN.test(s.alertEmail)) return;
  try {
    MailApp.sendEmail(s.alertEmail, subject, [
      subject + '.', '',
      'Plan: ' + planName_(sub.qty) + ', ' + sub.qty + ' gels a month at ' + money_(sub.price, s.currency) + ' a gel',
      'Flavours: ' + (flavourText_(sub) || 'not chosen'),
      'Name: ' + sub.name, 'Email: ' + sub.email, 'Contact: ' + (sub.contact || '-'),
      'Delivery: ' + shipText_(sub),
      'Next box: ' + (sub.status === SUB_STATUS.ACTIVE ? longDate_(sub.nextBox) : sub.status),
      sub.raceDate ? 'Race: ' + longDate_(sub.raceDate) : '',
      sub.answers ? 'Their answers: ' + sub.answers : ''
    ].filter(function (l, i) { return l !== '' || i === 1; }).concat(extra ? ['', extra] : []).join('\n'));
  } catch (err) {
    console.error('Subscription alert failed: ' + err);
  }
}

function shipText_(sub) {
  return sub.ship === 'collect' ? 'collects' : sub.ship === 'locker' ? 'Pudo locker near ' + sub.address : 'to the door, ' + sub.address;
}

// What the customer's manage page shows. Never the token of anyone else, never the door parts.
function publicSub_(sub, s, box) {
  return {
    id: sub.id,
    status: sub.status,
    qty: sub.qty,
    price: sub.price,
    plan: planName_(sub.qty),
    name: sub.name,
    email: sub.email,
    ship: sub.ship,
    address: sub.address,
    flavours: sub.flavours,
    nextBox: sub.status === SUB_STATUS.ACTIVE ? sub.nextBox : '',
    nextBoxLabel: sub.status === SUB_STATUS.ACTIVE ? longDate_(sub.nextBox) : '',
    pausedUntil: sub.pausedUntil,
    pausedUntilLabel: sub.pausedUntil ? longDate_(sub.pausedUntil) : '',
    raceDate: sub.raceDate,
    raceLabel: sub.raceDate ? longDate_(sub.raceDate) : '',
    box: box ? { invoice: box.invoice, status: box.status, total: box.total, qty: box.qty, unpaid: box.status === STATUS.AWAITING } : null,
    plans: s.subPlans,
    currency: s.currency,
    freeDeliveryFrom: s.freeDeliveryFrom,
    cardPay: !!paystackKey_()
  };
}

function subByToken_(token) {
  const t = String(token || '');
  if (!TOKEN_PATTERN.test(t)) {
    Utilities.sleep(700);
    throw fail_('not_found', 'That link is not right. Use the link in your latest box email.');
  }
  const found = findSub_(subsSheet_(), function (x) { return sameText_(x.token, t); });
  if (!found) {
    Utilities.sleep(700);
    throw fail_('not_found', 'That link is not right. Use the link in your latest box email.');
  }
  return found;
}

function subView_(body) {
  const found = subByToken_(body.token);
  return { ok: true, sub: publicSub_(found.sub, readTypedSettings_(), lastBoxOrder_(found.sub)) };
}

// The customer changes their subscription. op: pause (months 1 to 3, or 0 until they resume),
// resume, cancel, plan (qty, and optionally flavours), flavours, race (date or '').
function subChange_(body) {
  const found = subByToken_(body.token);
  return changeSub_(found.rowNum, found.sub.id, body, 'customer');
}

// Greg's page: the same changes by subscription id (pause, resume, cancel).
function subAdmin_(body) {
  const id = clean_(body.id, 20);
  const found = findSub_(subsSheet_(), function (x) { return x.id === id; });
  if (!found) throw fail_('not_found', 'Subscription ' + id + ' was not found.');
  if (['pause', 'resume', 'cancel', 'skip'].indexOf(body.op) === -1) throw fail_('invalid', 'Unknown change.');
  const out = changeSub_(found.rowNum, id, body, 'admin');
  return { ok: true, subs: listSubs_().subs, sub: out.sub };
}

function changeSub_(rowNum, id, body, who) {
  const s = readTypedSettings_();
  const op = String(body.op || '');
  const today = todayText_();
  // On restarting, a box is due a month after the last one was made, or today if that has passed.
  let dueAfterLast = today;
  if (op === 'resume') {
    const before = rowToSub_(subsSheet_().getRange(rowNum, 1, 1, SUB_HEADERS.length).getValues()[0]);
    const last = lastBoxOrder_(before);
    const made = last && last.status !== STATUS.CANCELLED ? last.created.slice(0, 10) : '';
    if (DATE_PATTERN.test(made) && addMonths_(made, 1) > today) dueAfterLast = addMonths_(made, 1);
  }
  let boxNow = false;   // a box is made straight away (resume when one is due, or a change to the unpaid box)
  let replace = false;  // the unpaid box is swapped for one with the change
  let note = '';

  const sub = withLock_(function () {
    const sheet = subsSheet_();
    const sub = rowToSub_(sheet.getRange(rowNum, 1, 1, SUB_HEADERS.length).getValues()[0]);
    if (sub.id !== id) throw fail_('busy', 'Please try again.');
    if (sub.status === SUB_STATUS.CANCELLED && op !== 'resume') throw fail_('invalid', 'This subscription is cancelled. Tap Restart to get boxes again.');
    if (op === 'pause') {
      const months = Number(body.months);
      if ([0, 1, 2, 3].indexOf(months) === -1) throw fail_('invalid', 'Pause for 1, 2 or 3 months, or until you restart it.');
      const from = sub.nextBox && sub.nextBox >= today ? sub.nextBox : today;
      sub.status = SUB_STATUS.PAUSED;
      sub.pausedUntil = months ? addMonths_(from, months) : '';
      if (months) sub.nextBox = sub.pausedUntil;
      note = months ? 'paused until ' + longDate_(sub.pausedUntil) : 'paused until they restart it';
    } else if (op === 'skip') {
      if (sub.status !== SUB_STATUS.ACTIVE) throw fail_('invalid', 'Only an active subscription can skip a box.');
      sub.nextBox = addMonths_(sub.nextBox && sub.nextBox >= today ? sub.nextBox : today, 1);
      note = 'skipped a box, next one ' + longDate_(sub.nextBox);
    } else if (op === 'resume') {
      if (sub.status === SUB_STATUS.ACTIVE) return sub;
      const wasCancelled = sub.status === SUB_STATUS.CANCELLED;
      sub.status = SUB_STATUS.ACTIVE;
      sub.pausedUntil = '';
      sub.cancelledOn = '';
      // The next box is a month after the last one, or now if that is already past.
      sub.nextBox = dueAfterLast;
      boxNow = dueAfterLast <= today;
      note = wasCancelled ? 'restarted' : 'resumed';
    } else if (op === 'cancel') {
      sub.status = SUB_STATUS.CANCELLED;
      sub.cancelledOn = nowString_();
      sub.pausedUntil = '';
      note = 'cancelled';
    } else if (op === 'plan' || op === 'flavours') {
      const qty = op === 'plan' ? Number(body.qty) : sub.qty;
      const plan = planFor_(s.subPlans, qty);
      if (!plan) throw fail_('invalid', 'That plan is not offered any more. Please pick another.');
      const flavours = readFlavours_(body.flavours, qty) || splitFlavours_(sub.flavours, qty);
      if (op === 'plan' && qty === sub.qty && JSON.stringify(flavours) === JSON.stringify(sub.flavours)) return sub;
      sub.qty = qty;
      sub.price = plan.price;
      sub.flavours = flavours;
      note = op === 'plan' ? 'changed to ' + planName_(qty) : 'changed flavours to ' + flavourText_(sub);
      replace = true;
    } else if (op === 'race') {
      sub.raceDate = readRaceDate_(body.raceDate);
      note = sub.raceDate ? 'race on ' + longDate_(sub.raceDate) : 'race date removed';
    } else {
      throw fail_('invalid', 'Unknown change.');
    }
    writeSub_(sheet, rowNum, sub);
    SpreadsheetApp.flush();
    return sub;
  });

  // A change of plan or flavours swaps a box that is not paid yet for a new one with the change.
  // A paid box is left as it is: the change starts with the next box.
  let order = null;
  if (replace && sub.status === SUB_STATUS.ACTIVE) {
    const box = lastBoxOrder_(sub);
    if (box && (box.status === STATUS.AWAITING || box.status === STATUS.REQUESTED)) {
      order = sendBox_(rowNum, sub, s, { replace: true, keepNext: true });
    }
  }
  if (boxNow) order = sendBox_(rowNum, sub, s, {});
  if (note && who !== 'admin' && op !== 'race') alertSub_(sub, s, 'Subscription ' + sub.id + ' ' + note, order ? 'New box: ' + order.invoice + '.' : '');
  return { ok: true, sub: publicSub_(sub, s, order || lastBoxOrder_(sub)), order: order };
}

// ----- The daily run -----

/** Runs every day at about 09:00 (started by setup): makes the boxes that are due and emails them. */
function sendSubscriptionBoxes() {
  const s = readTypedSettings_();
  if (!s.ready) return { sent: 0 };
  const today = todayText_();
  const sheet = subsSheet_();
  let sent = 0;
  let failed = 0;
  allSubs_(sheet).forEach(function (x) {
    let sub = x.sub;
    try {
      // A pause that ends today: back to active, and today's box goes out.
      if (sub.status === SUB_STATUS.PAUSED && sub.pausedUntil && sub.pausedUntil <= today) {
        sub = withLock_(function () {
          const fresh = rowToSub_(sheet.getRange(x.rowNum, 1, 1, SUB_HEADERS.length).getValues()[0]);
          if (fresh.id !== sub.id || fresh.status !== SUB_STATUS.PAUSED) return fresh;
          fresh.status = SUB_STATUS.ACTIVE;
          fresh.nextBox = fresh.pausedUntil;
          fresh.pausedUntil = '';
          writeSub_(sheet, x.rowNum, fresh);
          return fresh;
        });
      }
      if (sub.status !== SUB_STATUS.ACTIVE || !DATE_PATTERN.test(sub.nextBox) || sub.nextBox > today) return;
      sendBox_(x.rowNum, sub, s, { date: sub.nextBox });
      sent++;
    } catch (err) {
      failed++;
      console.error('Subscription box failed for ' + sub.id + ': ' + (err && err.publicMessage ? err.publicMessage : err));
    }
  });
  if (failed && EMAIL_PATTERN.test(s.alertEmail)) {
    try {
      MailApp.sendEmail(s.alertEmail, 'Some subscription boxes could not be made',
        failed + ' subscription box(es) due today could not be made. They will be tried again tomorrow. Check the Subscriptions tab.');
    } catch (err) { /* nothing more to do */ }
  }
  Logger.log('Subscription boxes: ' + sent + ' sent' + (failed ? ', ' + failed + ' failed' : '') + '.');
  return { sent: sent, failed: failed };
}

function installSubTrigger_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === SUB_HANDLER) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger(SUB_HANDLER).timeBased().everyDays(1).atHour(SUB_HOUR).nearMinute(0).create();
}

// ----- Greg's page -----

function listSubs_() {
  const s = readTypedSettings_();
  const subs = allSubs_(subsSheet_()).map(function (x) {
    const o = x.sub;
    return {
      id: o.id, created: o.created, status: o.status, qty: o.qty, price: o.price, plan: planName_(o.qty),
      name: o.name, email: o.email, contact: o.contact, ship: o.ship, address: o.address,
      flavours: flavourText_(o), nextBox: o.status === SUB_STATUS.ACTIVE ? o.nextBox : '', pausedUntil: o.pausedUntil,
      raceDate: o.raceDate, answers: o.answers, lastBox: o.lastBox, boxes: o.boxes, cancelledOn: o.cancelledOn
    };
  }).reverse();
  const active = subs.filter(function (o) { return o.status === SUB_STATUS.ACTIVE; });
  return {
    ok: true, subs: subs, currency: s.currency,
    gelsPerMonth: active.reduce(function (n, o) { return n + o.qty; }, 0),
    monthly: round2_(active.reduce(function (n, o) { return n + o.qty * o.price; }, 0))
  };
}

// ---------------------------------------------------------------------------
// Admin key
// ---------------------------------------------------------------------------

function requireAdmin_(key) {
  const expected = PropertiesService.getScriptProperties().getProperty('ADMIN_KEY');
  const given = typeof key === 'string' ? key : '';
  if (!expected || !sameText_(given, expected)) {
    Utilities.sleep(700); // slows down guessing
    throw fail_('unauthorized', 'That admin key is not right.');
  }
}

// READ_KEY only unlocks the insights action: it can't change anything or see a customer's details.
// It is a different key from ADMIN_KEY, and ADMIN_KEY doesn't work for insights.
function requireReadKey_(key) {
  const expected = PropertiesService.getScriptProperties().getProperty('READ_KEY');
  const given = typeof key === 'string' ? key : '';
  if (!expected || !sameText_(given, expected)) {
    Utilities.sleep(700); // slows down guessing
    throw fail_('unauthorized', 'That read key is not right.');
  }
}

function sameText_(a, b) {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function newKey_() {
  return Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
}

// ---------------------------------------------------------------------------
// Sheet helpers
// ---------------------------------------------------------------------------

function ordersSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss && ss.getSheetByName(ORDERS_TAB);
  if (!sheet) throw fail_('not_ready', 'Ordering is not set up yet.');
  return sheet;
}

function settingsSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss && ss.getSheetByName(SETTINGS_TAB);
  if (!sheet) throw fail_('not_ready', 'Ordering is not set up yet.');
  return sheet;
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function str_(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}

// Plain text from the outside world: no line breaks or control characters, limited length.
function clean_(v, max) {
  let s = v === null || v === undefined ? '' : String(v);
  s = s.replace(/\s*[\r\n]+\s*/g, ', ');
  s = s.replace(/[\u0000-\u001F\u007F\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.slice(0, max);
}

// Longer text that keeps its line breaks, such as a message to customers.
function cleanMessage_(v, max) {
  let s = v === null || v === undefined ? '' : String(v);
  s = s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F\u2028\u2029]+/g, ' ');
  s = s.split('\n').map(function (line) { return line.replace(/\s+/g, ' ').trim(); }).join('\n');
  return s.replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
}

// Text that starts with = + - or @ could be read as a formula. A leading space prevents that.
function safe_(s) {
  return /^[=+\-@]/.test(s) ? ' ' + s : s;
}

// Reads "40", "R40", "R 42,50" or "-5". Anything else (such as "4O" or "1-2") gives the fallback.
function parseNumber_(v, fallback) {
  const t = String(v).trim().replace(/^[^\d-]*/, '').replace(/\s/g, '').replace(',', '.');
  return /^-?\d+(\.\d+)?$/.test(t) ? parseFloat(t) : fallback;
}

function round2_(n) {
  return Math.round(n * 100) / 100;
}

function money_(n, symbol) {
  return symbol + (Math.floor(n) === n ? String(n) : n.toFixed(2));
}

function nowString_() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "2026-10-28 15:41" -> "28 Oct 2026"
function formatDay_(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || '');
  return m ? Number(m[3]) + ' ' + MONTHS[Number(m[2]) - 1] + ' ' + m[1] : str_(s);
}

// Text for HTML.
function esc_(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ---------------------------------------------------------------------------
// One-off functions, run from the Apps Script editor
// ---------------------------------------------------------------------------

/** Run once. Creates the Orders and Settings tabs and the admin key. Safe to run again. */
function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('Open this script from a Google Sheet (Extensions > Apps Script), then run setup again.');

  // Orders tab
  const orders = ss.getSheetByName(ORDERS_TAB) || ss.insertSheet(ORDERS_TAB);
  if (orders.getMaxColumns() < HEADERS.length) orders.insertColumnsAfter(orders.getMaxColumns(), HEADERS.length - orders.getMaxColumns());
  orders.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
  orders.setFrozenRows(1);
  if (orders.getMaxRows() < 2) orders.insertRowsAfter(1, 998);
  FORMATS.forEach(function (format, i) {
    try {
      orders.getRange(2, i + 1, orders.getMaxRows() - 1, 1).setNumberFormat(format);
      SpreadsheetApp.flush(); // a refused format is only reported when saved
    } catch (err) {
      // A typed column in a table keeps the table's format.
    }
  });
  layout_([110, 130, 70, 160, 160, 260, 200, 50, 80, 90, 80, 120, 130, 130, 120, 200, 130, 70, 130, 130, 110, 80, 90], FLAVOURS.map(function () { return 80; }), 130).forEach(function (w, i) {
    orders.setColumnWidth(i + 1, w);
  });

  // Settings tab. Existing values are never overwritten.
  const settings = ss.getSheetByName(SETTINGS_TAB) || ss.insertSheet(SETTINGS_TAB);
  settings.getRange(1, 1, 1, 3).setValues([['Key', 'Value', 'Note']]).setFontWeight('bold');
  settings.setFrozenRows(1);
  const have = {};
  const last = settings.getLastRow();
  if (last >= 2) {
    settings.getRange(2, 1, last - 1, 1).getValues().forEach(function (r) { have[str_(r[0])] = true; });
  }
  let next = Math.max(last, 1) + 1;
  SETTING_DEFS.forEach(function (d) {
    if (!have[d.key]) {
      settings.getRange(next, 1, 1, 3).setNumberFormat('@').setValues([[d.key, d.value, d.note]]);
      next++;
    }
  });
  // Settings this version no longer reads stay in the sheet, marked so they can be deleted.
  if (last >= 2) {
    settings.getRange(2, 1, last - 1, 1).getValues().forEach(function (r, i) {
      if (OLD_SETTINGS.indexOf(str_(r[0])) !== -1) settings.getRange(i + 2, 3).setValue('No longer used. You can delete this row.');
    });
  }
  settings.getRange(1, 2, settings.getMaxRows(), 1).setNumberFormat('@');
  settings.setColumnWidth(1, 150);
  settings.setColumnWidth(2, 260);
  settings.setColumnWidth(3, 460);

  // Remove the empty default tab.
  const spare = ss.getSheetByName('Sheet1');
  if (spare && spare.getLastRow() === 0 && spare.getLastColumn() === 0 && ss.getSheets().length > 2) ss.deleteSheet(spare);

  // Admin key, created once.
  const props = PropertiesService.getScriptProperties();
  let created = false;
  if (!props.getProperty('ADMIN_KEY')) {
    props.setProperty('ADMIN_KEY', newKey_());
    created = true;
  }
  // The daily collection reminder, at about 17:00.
  installReminderTrigger_();
  // Subscriptions: the tab, and the daily run at about 09:00 that sends the boxes that are due.
  const subs = subsSheet_();
  subs.getRange(1, 1, 1, SUB_HEADERS.length).setValues([SUB_HEADERS]).setFontWeight('bold');
  subs.setFrozenRows(1);
  installSubTrigger_();

  Logger.log(created ? 'Setup done. Admin key created.' : 'Setup done. Admin key already existed.');
  Logger.log('Collection reminders run every day at about 17:00. Subscription boxes go out every day at about 09:00.');
  Logger.log('Admin key: ' + props.getProperty('ADMIN_KEY'));
  Logger.log('Give the key only to the person who runs the orders.');
}

/** Logs the admin key again. */
function showAdminKey() {
  const key = PropertiesService.getScriptProperties().getProperty('ADMIN_KEY');
  Logger.log(key ? 'Admin key: ' + key : 'No admin key yet. Run setup first.');
}

/**
 * Makes the read-only key for the insights dashboard, once, and logs it. Run this from the editor
 * (no need to run setup again). The key only unlocks the insights action: numbers, no customer
 * details, and it can't change anything. Put it in the insights repo's secrets as ORDERS_READ_KEY.
 */
function makeReadKey() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('READ_KEY')) props.setProperty('READ_KEY', newKey_());
  Logger.log('Read-only key (for the insights dashboard): ' + props.getProperty('READ_KEY'));
}

/** Replaces the read-only key. The dashboard stops updating until its secret has the new one. */
function rotateReadKey() {
  const props = PropertiesService.getScriptProperties();
  props.setProperty('READ_KEY', newKey_());
  Logger.log('New read-only key: ' + props.getProperty('READ_KEY'));
}

/** Replaces the admin key. The old key and any saved links stop working. */
function rotateAdminKey() {
  const props = PropertiesService.getScriptProperties();
  props.setProperty('ADMIN_KEY', newKey_());
  Logger.log('New admin key: ' + props.getProperty('ADMIN_KEY'));
}

/** After deleting test orders: makes the next invoice SJ-0001 again. Refuses if any orders remain. */
function resetNumbering() {
  const sheet = ordersSheet_();
  if (sheet.getLastRow() > 1) throw new Error('Delete all the order rows first (keep the header row), then run this again.');
  PropertiesService.getScriptProperties().deleteProperty('LAST_NO');
  Logger.log('Invoice numbers will start again from 1.');
}
