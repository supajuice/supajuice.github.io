// A change Google refused, reported at the next flush or read/write (see _checkFormattable).
let pendingError = null;
function throwPending() {
  if (pendingError) { const e = pendingError; pendingError = null; throw e; }
}

'use strict';
// A small in-memory stand-in for the parts of Google Apps Script that Code.gs uses.
// It is deliberately strict where the real thing is strict (writes outside the
// sheet grid throw, text-formatted cells keep text, "=..." in other cells becomes
// a formula, numeric-looking text in General cells becomes a number).

const vm = require('vm');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class MockRange {
  constructor(sheet, row, col, numRows, numCols) {
    if (row < 1 || col < 1) throw new Error('The coordinates of the range are invalid.');
    if (numRows < 1 || numCols < 1) throw new Error('The number of rows and columns must be at least 1.');
    Object.assign(this, { sheet, row, col, numRows, numCols });
  }
  _each(fn) {
    for (let i = 0; i < this.numRows; i++) for (let j = 0; j < this.numCols; j++) fn(this.row + i, this.col + j, i, j);
  }
  _checkWritable() {
    throwPending();
    if (this.row + this.numRows - 1 > this.sheet.maxRows) {
      throw new Error('The coordinates of the range are outside the dimensions of the sheet.');
    }
  }
  getValues() {
    throwPending();
    const out = [];
    for (let i = 0; i < this.numRows; i++) {
      const line = [];
      for (let j = 0; j < this.numCols; j++) {
        const cell = this.sheet.cells.get((this.row + i) + ',' + (this.col + j));
        line.push(cell ? cell.v : '');
      }
      out.push(line);
    }
    return out;
  }
  getValue() {
    return this.getValues()[0][0];
  }
  _write(cell, v) {
    if (v === undefined || v === null) v = '';
    if (typeof v === 'string' && v.length > 50000) {
      throw new Error('Your input contains more than the maximum of 50000 characters in a single cell.');
    }
    if (cell.fmt === '@') {
      cell.v = String(v);
      cell.formula = false;
    } else if (typeof v === 'string' && v.startsWith('=')) {
      cell.v = v;
      cell.formula = true;
    } else if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) {
      cell.v = Number(v);
      cell.formula = false;
    } else {
      cell.v = v;
      cell.formula = false;
    }
  }
  setValues(values) {
    this._checkWritable();
    if (values.length !== this.numRows || values[0].length !== this.numCols) {
      throw new Error('The number of rows in the range is ' + this.numRows + ', but the number of rows in the data is ' + values.length + '.');
    }
    this._each((r, c, i, j) => this._write(this.sheet._cell(r, c), values[i][j]));
    return this;
  }
  setValue(v) {
    this._checkWritable();
    this._each((r, c) => this._write(this.sheet._cell(r, c), v));
    return this;
  }
  getSheet() { return this.sheet; }
  getRow() { return this.row; }
  getColumn() { return this.col; }
  // Like a Google Sheets table: a typed column refuses any new number format.
  // Google batches changes, so the refusal only shows up at the next flush or read/write.
  _checkFormattable() {
    for (let j = 0; j < this.numCols; j++) {
      if (this.sheet.typedCols.has(this.col + j)) {
        pendingError = new Error("Exception: You can't set the number format of cells in a typed column.");
        return false;
      }
    }
    return true;
  }
  setNumberFormat(f) {
    if (!this._checkFormattable()) return this;
    this._each((r, c) => { this.sheet._cell(r, c).fmt = f; });
    return this;
  }
  setNumberFormats(formats) {
    if (!this._checkFormattable()) return this;
    this._each((r, c, i, j) => { this.sheet._cell(r, c).fmt = formats[i][j]; });
    return this;
  }
  setFontWeight() { return this; }
  clearContent() {
    this._each((r, c) => { const cell = this.sheet._cell(r, c); cell.v = ''; cell.formula = false; });
    return this;
  }
}

class MockSheet {
  constructor(name, maxRows) {
    this.name = name;
    this.maxRows = maxRows || 1000;
    this.cells = new Map();
    this.frozen = 0;
    this.typedCols = new Set(); // columns of a table with a type, as numbers from 1
  }
  _cell(r, c) {
    const k = r + ',' + c;
    if (!this.cells.has(k)) this.cells.set(k, { v: '', fmt: 'General', formula: false });
    return this.cells.get(k);
  }
  getMaxRows() { return this.maxRows; }
  getMaxColumns() { return 26; }
  getLastRow() {
    let last = 0;
    for (const [k, cell] of this.cells) if (cell.v !== '') last = Math.max(last, Number(k.split(',')[0]));
    return last;
  }
  getLastColumn() {
    let last = 0;
    for (const [k, cell] of this.cells) if (cell.v !== '') last = Math.max(last, Number(k.split(',')[1]));
    return last;
  }
  getRange(r, c, nr, nc) { return new MockRange(this, r, c, nr === undefined ? 1 : nr, nc === undefined ? 1 : nc); }
  setFrozenRows(n) { throwPending(); this.frozen = n; }
  setColumnWidth() {}
  insertRowsAfter(after, n) { this.maxRows += n; }
  insertColumnsAfter() {}
  hideSheet() { this.hidden = true; return this; }
  isSheetHidden() { return !!this.hidden; }
}

class MockSpreadsheet {
  constructor() { this.sheets = [new MockSheet('Sheet1')]; }
  getSheetByName(n) { return this.sheets.find((s) => s.name === n) || null; }
  insertSheet(n) { const s = new MockSheet(n); this.sheets.push(s); return s; }
  getSheets() { return this.sheets.slice(); }
  deleteSheet(s) { this.sheets = this.sheets.filter((x) => x !== s); }
}

// A blob that remembers its source. Converting HTML to PDF keeps the HTML, so tests can read what the PDF shows.
class MockBlob {
  constructor(data, type, name) {
    Object.assign(this, { data: String(data), type, name });
  }
  getAs(type) {
    if (type === 'application/pdf' && this.type !== 'text/html') throw new Error('mock only converts HTML to PDF');
    return new MockBlob(this.data, type, this.name);
  }
  setName(name) { this.name = name; return this; }
  getName() { return this.name; }
  getContentType() { return this.type; }
  getDataAsString() { return this.data; }
}

function formatDate(date, tz, fmt) {
  if (fmt !== 'yyyy-MM-dd HH:mm') throw new Error('mock formatDate only supports yyyy-MM-dd HH:mm');
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date).reduce((o, p) => { o[p.type] = p.value; return o; }, {});
  return parts.year + '-' + parts.month + '-' + parts.day + ' ' + parts.hour + ':' + parts.minute;
}

// opts.sheets: other spreadsheets the script can open with SpreadsheetApp.openById, by ID,
// such as the Feedback Sheet the review requests read.
function createGas(opts) {
  opts = opts || {};
  const ss = new MockSpreadsheet();
  const clock = { now: Date.UTC(2026, 9, 28, 13, 41, 0) }; // 15:41 in Cape Town
  const mail = [];
  const logs = [];
  const errors = [];
  const sleeps = [];
  const store = new Map();
  const cacheStore = new Map();
  const lock = { failNext: false, held: false };
  const mailQuota = { left: 100 }; // a consumer Gmail account's daily limit

  // A stand-in for Paystack's API: transactions start unpaid, and a test pays them.
  const paystack = {
    tx: new Map(), requests: [], down: false,
    pay(reference, over) { Object.assign(this.tx.get(reference), { status: 'success' }, over || {}); },
    last() { return Array.from(this.tx.values()).pop(); }
  };
  function paystackFetch(url, opts) {
    opts = opts || {};
    paystack.requests.push({ url, method: opts.method || 'get', headers: opts.headers || {}, payload: opts.payload });
    if (paystack.down) throw new Error('Address unavailable: ' + url);
    const reply = (code, obj) => ({ getResponseCode: () => code, getContentText: () => JSON.stringify(obj) });
    const auth = (opts.headers || {}).Authorization;
    if (!auth || auth !== 'Bearer ' + store.get('PAYSTACK_SECRET_KEY')) return reply(401, { status: false, message: 'Invalid key' });
    const u = new URL(url);
    if (u.pathname === '/transaction/initialize' && opts.method === 'post') {
      const b = JSON.parse(opts.payload);
      if (paystack.tx.has(b.reference)) return reply(400, { status: false, message: 'Duplicate Transaction Reference' });
      paystack.tx.set(b.reference, Object.assign({ status: 'abandoned' }, b));
      return reply(200, { status: true, data: { authorization_url: 'https://checkout.paystack.com/' + b.reference, reference: b.reference } });
    }
    const m = /^\/transaction\/verify\/(.+)$/.exec(u.pathname);
    if (m) {
      const t = paystack.tx.get(decodeURIComponent(m[1]));
      if (!t) return reply(404, { status: false, message: 'Transaction reference not found' });
      return reply(200, { status: true, data: { status: t.status, reference: t.reference, amount: t.amount, currency: t.currency, metadata: t.metadata } });
    }
    return reply(404, { status: false, message: 'Not found' });
  }

  // A stand-in for The Courier Guy's Ship Logic API. Cape Town postal codes (7000 to 8099) cost
  // less than the rest of the country. Postal code 0000 is an address it cannot find.
  const courier = {
    requests: [], down: false,
    // Rates for a request body: change it in a test to price differently.
    rates(body) {
      const code = Number(body.delivery_address.code);
      if (body.delivery_address.code === '0000') return null;
      const local = code >= 7000 && code <= 8099;
      return [
        { rate: 49, service_level: { code: 'LPF', name: 'Local Priority Flyer' } },
        { rate: local ? 142.1 : 210.5, rate_excluding_vat: 0, service_level: { code: 'OVN', name: 'Overnight', delivery_date_from: '2026-10-29T00:00:00+02:00', delivery_date_to: '2026-10-29T00:00:00+02:00' } },
        { rate: local ? '89.5' : '145.2', rate_excluding_vat: 0, service_level: { code: 'ECO', name: 'Economy', delivery_date_from: '2026-10-30T00:00:00+02:00', delivery_date_to: '2026-11-02T00:00:00+02:00' } }
      ];
    },
    last() { return this.requests[this.requests.length - 1]; }
  };
  function courierFetch(url, opts) {
    opts = opts || {};
    const body = opts.payload ? JSON.parse(opts.payload) : null;
    courier.requests.push({ url, method: opts.method || 'get', headers: opts.headers || {}, body });
    if (courier.down) throw new Error('Address unavailable: ' + url);
    const reply = (code, obj) => ({ getResponseCode: () => code, getContentText: () => (typeof obj === 'string' ? obj : JSON.stringify(obj)) });
    const auth = (opts.headers || {}).Authorization;
    if (!auth || auth !== 'Bearer ' + store.get('COURIER_API_KEY')) return reply(401, 'Unauthorized');
    if (new URL(url).pathname !== '/rates' || opts.method !== 'post') return reply(404, 'Not found');
    const rates = courier.rates(body);
    if (!rates) return reply(400, { message: 'Could not find the delivery address' });
    return reply(200, { message: '', rates });
  }

  function fetchAny(url, opts) {
    const host = new URL(url).host;
    return host === 'api.paystack.co' ? paystackFetch(url, opts) : courierFetch(url, opts);
  }

  const triggers = [];

  class FakeDate extends Date {
    constructor(...a) { if (a.length === 0) super(clock.now); else super(...a); }
    static now() { return clock.now; }
  }

  const sandbox = {
    Date: FakeDate,
    console: { log() {}, error: (m) => errors.push(String(m)), warn() {} },
    Logger: { log: (m) => logs.push(String(m)) },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ss,
      openById: (id) => {
        const other = opts.sheets && opts.sheets[id];
        if (!other) throw new Error('Unexpected error while getting the method or property openById on object SpreadsheetApp.');
        return other;
      },
      flush() { throwPending(); }
    },
    ScriptApp: {
      getService: () => ({ getUrl: () => 'https://script.google.com/macros/s/TEST/exec' }),
      // Time-driven triggers: kept in the triggers list so tests can see what setup made.
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: (t) => { const i = triggers.indexOf(t); if (i !== -1) triggers.splice(i, 1); },
      newTrigger: (handler) => {
        const spec = { handler };
        const b = {
          timeBased() { return b; },
          everyDays(n) { spec.everyDays = n; return b; },
          atHour(h) { spec.atHour = h; return b; },
          nearMinute(m) { spec.nearMinute = m; return b; },
          create() {
            const t = Object.assign({ getHandlerFunction: () => handler }, spec);
            triggers.push(t);
            return t;
          }
        };
        return b;
      }
    },
    HtmlService: {
      createHtmlOutput: (html) => ({ html, title: '', setTitle(t) { this.title = t; return this; }, getContent() { return this.html; } })
    },
    LockService: {
      getScriptLock: () => ({
        waitLock() {
          if (lock.failNext) { lock.failNext = false; throw new Error('Could not obtain lock after 20000 milliseconds.'); }
          if (lock.held) throw new Error('Lock already held (not re-entrant in this mock).');
          lock.held = true;
        },
        releaseLock() { lock.held = false; }
      })
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (store.has(k) ? store.get(k) : null),
        setProperty: (k, v) => { store.set(k, String(v)); },
        deleteProperty: (k) => { store.delete(k); }
      })
    },
    CacheService: {
      getScriptCache: () => ({
        get: (k) => (cacheStore.has(k) ? cacheStore.get(k) : null),
        put: (k, v) => { cacheStore.set(k, String(v)); }
      })
    },
    ContentService: {
      MimeType: { JSON: 'JSON' },
      createTextOutput: (s) => ({ content: s, setMimeType() { return this; }, getContent() { return this.content; } })
    },
    Utilities: {
      getUuid: () => crypto.randomUUID(),
      formatDate,
      sleep: (ms) => sleeps.push(ms),
      newBlob: (data, type, name) => new MockBlob(data, type, name),
      // Like Apps Script: signed bytes, and an error for text that is not base64.
      base64Decode: (s) => {
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 === 1) throw new Error('Could not decode string.');
        return Array.from(Buffer.from(s, 'base64'), (b) => (b > 127 ? b - 256 : b));
      }
    },
    Session: { getScriptTimeZone: () => 'Africa/Johannesburg' },
    UrlFetchApp: { fetch: fetchAny },
    MailApp: {
      // Both forms Apps Script accepts: (to, subject, body) and ({ to, subject, body, attachments, ... }).
      sendEmail: (to, subject, body) => {
        if (mailQuota.left < 1) throw new Error('Service invoked too many times for one day: email.');
        mailQuota.left--;
        mail.push(typeof to === 'object' ? Object.assign({}, to) : { to, subject, body });
      },
      getRemainingDailyQuota: () => mailQuota.left
    }
  };

  const ctx = vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(__dirname, '..', 'apps-script', 'Code.gs'), 'utf8');
  vm.runInContext(code, ctx, { filename: 'Code.gs' });

  const gas = {
    ctx, ss, clock, mail, mailQuota, triggers, paystack, courier, logs, errors, sleeps, lock, store, cacheStore,
    // Send one request through doPost, like the pages do.
    call(body) {
      const out = ctx.doPost({ postData: { contents: JSON.stringify(body), type: 'text/plain' } });
      return JSON.parse(out.getContent());
    },
    raw(contents) {
      return JSON.parse(ctx.doPost({ postData: { contents, type: 'text/plain' } }).getContent());
    },
    get(params) {
      return JSON.parse(ctx.doGet({ parameter: params || {} }).getContent());
    },
    run(expr) { return vm.runInContext(expr, ctx); },
    key() { return store.get('ADMIN_KEY'); },
    // Rows of a tab as objects keyed by the header row.
    rows(tab) {
      const sheet = ss.getSheetByName(tab);
      const last = sheet.getLastRow();
      if (last < 1) return [];
      const lastCol = sheet.getLastColumn();
      const header = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
      const out = [];
      for (let r = 2; r <= last; r++) {
        const vals = sheet.getRange(r, 1, 1, lastCol).getValues()[0];
        const o = {};
        header.forEach((h, i) => { o[h] = vals[i]; });
        out.push(o);
      }
      return out;
    },
    sheet(tab) { return ss.getSheetByName(tab); }
  };
  return gas;
}

module.exports = { createGas, MockSpreadsheet };
