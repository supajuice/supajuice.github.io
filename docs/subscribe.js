/*
  Supa Subscriptions (subscribe.html).

  1. Six questions suggest a box: Supa 10, 15, 25 or 40 gels a month (the plans and their
     prices come from the order service, set on the admin page under sub_plans).
  2. The customer sets up the box (flavours, delivery, their details) and pays for the first
     box on Paystack's page, through the same ?pay= link the invoice emails use.
  3. subscribe.html#manage=<token> (the link in every box email) shows their subscription:
     pay the box that is due, change box size or flavours, set a race date, skip, pause, cancel.

  The estimate, in gels a month:
    - the longest session: one gel for every hour after the first 45 minutes, at their rate
      (about 1 an hour if they are not sure, a bit less if they don't fuel yet),
    - one gel for each other session over an hour,
    - x 4.3 weeks, plus 10% while building towards an event (2 to 4 months out, or closer),
    - plus the race itself if it is this month.
  Then the smallest box that covers at least 85% of it (they can always add a one-off order).
*/
(function () {
  'use strict';

  var RETAIL = 25;                 // the usual price of one gel, for the savings shown (the live price once loaded)
  var FALLBACK_PLANS = [{ qty: 10, price: 22 }, { qty: 15, price: 21 }, { qty: 25, price: 20 }, { qty: 40, price: 19 }];
  var FLAVOURS = ['orange', 'cranberry'];

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function money(n) { return SJ.money(n, cfg && cfg.currency); }
  function show(node, on) { node.hidden = !on; }

  var cfg = null;                  // the order service's public config
  var plans = FALLBACK_PLANS.slice();
  var chosen = 10;                 // the box picked on the quiz
  var picked = false;              // the customer picked a box themselves (not the suggestion)

  // ---------- The questions ----------

  var form = $('sb-form');

  function pick(name) {
    var on = form.querySelector('input[name="' + name + '"]:checked');
    return on ? on.value : '';
  }

  function answers() {
    return {
      sport: pick('sport'), event: pick('event'), when: pick('when'),
      sessions: Number(pick('sessions')) || 1, longest: Number(pick('longest')) || 2, rate: pick('rate') || 'unsure',
      race: $('sb-race').value
    };
  }

  var LONG_HOURS = { 1: 1.25, 2: 2, 3: 3.25, 4: 4.75 };
  var RATE = { none: 0.75, one: 1, more: 1.5, max: 2, unsure: 1 };
  var RACE_GELS = { short: 2, mid: 5, long: 10 };

  function estimate(a) {
    var hours = LONG_HOURS[a.longest];
    var rate = RATE[a.rate];
    var longGels = Math.max(1, Math.ceil((hours - 0.75) * rate));
    var others = Math.max(0, (a.sessions === 4 ? 4.5 : a.sessions) - 1);
    var weekly = longGels + others;
    var monthly = weekly * 4.3;
    var event = a.event !== 'none';
    var building = event && (a.when === 'build' || a.when === 'near');
    if (building) monthly *= 1.1;
    var raceNow = event && a.when === 'now';
    if (raceNow) monthly += RACE_GELS[a.event] || 0;
    return { longGels: longGels, others: others, weekly: weekly, monthly: Math.round(monthly), building: building, raceNow: raceNow, event: event };
  }

  function planFor(est) {
    for (var i = 0; i < plans.length; i++) if (plans[i].qty >= est * 0.85) return plans[i];
    return plans[plans.length - 1];
  }
  function planOf(qty) {
    for (var i = 0; i < plans.length; i++) if (plans[i].qty === qty) return plans[i];
    return null;
  }
  function bigger(qty) {
    for (var i = 0; i < plans.length; i++) if (plans[i].qty > qty) return plans[i];
    return null;
  }

  function why(e, a) {
    var bits = [];
    bits.push('About ' + e.longGels + ' ' + (e.longGels === 1 ? 'gel' : 'gels') + ' on your long one');
    if (e.others > 0) bits.push(Math.round(e.others) + ' more for your other long sessions');
    var line = bits.join(' and ') + ', so roughly ' + e.monthly + ' a month';
    if (e.raceNow) line += ', race day included';
    else if (e.building) line += ', with a little extra while you build up';
    line += '.';
    if (a.rate === 'none') line += ' New to fuelling? Start with one an hour on your long session.';
    return line;
  }

  // ---------- The box panel ----------

  function renderPlans(box, current, onPick, light) {
    box.textContent = '';
    plans.forEach(function (p) {
      var b = el('button', 'sb-plan-btn' + (p.qty === current ? ' is-on' : ''));
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', p.qty === current ? 'true' : 'false');
      b.appendChild(el('b', '', String(p.qty)));
      b.appendChild(el('small', '', money(p.price) + ' each'));
      b.addEventListener('click', function () { onPick(p.qty); });
      box.appendChild(b);
    });
    if (light) box.classList.add('sb-plans--light');
  }

  function freeFrom() { return cfg && cfg.freeDeliveryFrom > 0 ? cfg.freeDeliveryFrom : 0; }

  function renderBox() {
    var a = answers();
    var e = estimate(a);
    var suggested = planFor(e.monthly);
    if (!picked) chosen = suggested.qty;
    var p = planOf(chosen) || suggested;
    chosen = p.qty;

    $('sb-count').textContent = String(p.qty);
    $('sb-plan-title').textContent = 'Supa ' + p.qty;
    var sub = p.qty === suggested.qty ? why(e, a) : 'Our pick for you was Supa ' + suggested.qty + '. ' + why(e, a);
    if (p.qty === plans[plans.length - 1].qty && e.monthly > p.qty * 1.15) sub += ' Big month? Top up with a one-off order any time.';
    $('sb-plan-sub').textContent = sub;
    $('sb-each').textContent = money(p.price);
    $('sb-each-unit').textContent = 'instead of ' + money(RETAIL);
    $('sb-month').textContent = money(p.price * p.qty);
    $('sb-month-unit').textContent = freeFrom() && p.qty >= freeFrom() ? 'free delivery' : 'plus delivery';
    $('sb-save').textContent = money((RETAIL - p.price) * p.qty);
    $('sb-go').textContent = 'Choose Supa ' + p.qty;
    renderPlans($('sb-plans'), p.qty, function (q) { picked = q !== suggested.qty; chosen = q; renderBox(); });

    // The event questions come and go; the numbers after them follow.
    var event = a.event !== 'none';
    show($('sb-q-when'), event);
    Array.prototype.forEach.call(form.querySelectorAll('.kicker-num[data-num]'), function (k) {
      k.textContent = String(Number(k.getAttribute('data-num')) - (event ? 0 : 1));
    });

    var badge = document.querySelector('.sb-plan .pl-big-badge');
    badge.classList.remove('is-bump');
    void badge.offsetWidth;
    badge.classList.add('is-bump');
  }

  form.addEventListener('change', function () { picked = false; renderBox(); });
  form.addEventListener('submit', function (ev) { ev.preventDefault(); });

  // ---------- Step 2: set up the box ----------

  var setup = $('sb-setup');
  var counts = { orange: 5, cranberry: 5 };
  var quote = null;        // { fee } from The Courier Guy for the door address, or null
  var quoteFor = '';       // the address + qty that quote is for
  var requestId = SJ.newRequestId();

  function evenSplit(qty) {
    counts.orange = Math.ceil(qty / 2);
    counts.cranberry = qty - counts.orange;
  }

  function renderFlavours() {
    $('sb-orange').textContent = String(counts.orange);
    $('sb-cranberry').textContent = String(counts.cranberry);
  }

  // + on one flavour takes one from the other, so they always add up to the box.
  Array.prototype.forEach.call(document.querySelectorAll('[data-flav]'), function (b) {
    b.addEventListener('click', function () {
      var f = b.getAttribute('data-flav');
      var other = f === 'orange' ? 'cranberry' : 'orange';
      var d = Number(b.getAttribute('data-d'));
      if (d > 0 && counts[other] > 0) { counts[f]++; counts[other]--; }
      if (d < 0 && counts[f] > 0) { counts[f]--; counts[other]++; }
      renderFlavours();
    });
  });

  function ship() {
    var on = setup.querySelector('input[name="ship"]:checked');
    return on ? on.value : 'locker';
  }

  function lockerFee(qty) {
    var fees = (cfg && cfg.lockerFees) || [];
    for (var i = 0; i < fees.length; i++) if (qty <= fees[i].upTo) return fees[i].fee;
    return null;
  }

  function door() {
    return {
      street: $('sb-street').value.trim(), unit: $('sb-unit').value.trim(), suburb: $('sb-suburb').value.trim(),
      city: $('sb-city').value.trim(), code: $('sb-code').value.trim(), province: $('sb-province').value
    };
  }
  function doorComplete(d) { return d.street && d.suburb && d.city && /^\d{4}$/.test(d.code) && d.province; }

  // The delivery fee for the first box: { fee, known }. known false: worked out after ordering.
  function deliveryFee() {
    var s = ship();
    if (s === 'collect') return { fee: 0, known: true };
    if (freeFrom() && chosen >= freeFrom()) return { fee: 0, known: true, free: true };
    if (s === 'locker') {
      var lf = lockerFee(chosen);
      return lf === null ? { fee: 0, known: false } : { fee: lf, known: true };
    }
    if (quote && quoteFor === JSON.stringify(door()) + chosen) return { fee: quote.fee, known: true };
    return { fee: 0, known: false };
  }

  function renderShip() {
    var s = ship();
    show($('sb-locker-field'), s === 'locker');
    show($('sb-door-fields'), s === 'door');
    show($('sb-collect-hint'), s === 'collect');
    var free = freeFrom() && chosen >= freeFrom();
    var lf = lockerFee(chosen);
    $('sb-fee-locker').textContent = free ? 'free' : lf !== null ? money(lf) : 'locker';
    $('sb-fee-door').textContent = free ? 'free' : 'priced for you';
    if (cfg && cfg.collectNote) $('sb-collect-note').textContent = cfg.collectNote;
  }

  function renderTotal() {
    var p = planOf(chosen);
    var lines = $('sb-total-lines');
    lines.textContent = '';
    function line(a, b) {
      var row = el('p', 'sb-total-line');
      row.appendChild(el('span', '', a));
      row.appendChild(el('span', '', b));
      lines.appendChild(row);
    }
    line(p.qty + ' gels at ' + money(p.price), money(p.qty * p.price));
    var d = deliveryFee();
    var s = ship();
    line(s === 'collect' ? 'Collection' : 'Delivery', s === 'collect' ? 'free' : d.free ? 'free' : d.known ? money(d.fee) : 'to come');
    var total = p.qty * p.price + (d.known ? d.fee : 0);
    $('sb-total-sum').textContent = money(total) + (d.known ? '' : ' + delivery');
    $('sb-submit').textContent = d.known && cfg && cfg.cardPay ? 'Subscribe and pay ' + money(total) : 'Subscribe';
    return { total: total, known: d.known };
  }

  function refreshSetup() {
    $('sb-setup-plan').textContent = 'Supa ' + chosen;
    renderShip();
    renderTotal();
  }

  Array.prototype.forEach.call(setup.querySelectorAll('input[name="ship"]'), function (r) {
    r.addEventListener('change', function () { refreshSetup(); askQuote(); });
  });

  // The Courier Guy's price for the door, once the address is filled in.
  var quoteTimer = null;
  function askQuote() {
    clearTimeout(quoteTimer);
    if (ship() !== 'door' || (freeFrom() && chosen >= freeFrom())) { $('sb-door-msg').textContent = ''; return; }
    var d = door();
    if (!doorComplete(d)) { $('sb-door-msg').textContent = 'Fill in your address to see the delivery price.'; return; }
    if (!cfg || !cfg.courier) { $('sb-door-msg').textContent = 'We email you the delivery price for your address, then you pay.'; return; }
    var key = JSON.stringify(d) + chosen;
    if (quote && quoteFor === key) return;
    quoteTimer = setTimeout(function () {
      $('sb-door-msg').textContent = 'Getting the delivery price…';
      SJ.api('deliveryQuote', { qty: chosen, door: d }).then(function (res) {
        quote = res.quote; quoteFor = key;
        $('sb-door-msg').textContent = 'Delivery to this address: ' + money(res.quote.fee) + '.';
        renderTotal();
      }).catch(function (err) {
        quote = null; quoteFor = '';
        $('sb-door-msg').textContent = err.code === 'invalid' ? err.message : 'We could not price this address just now. You can still subscribe: we email you the delivery fee.';
        renderTotal();
      });
    }, 500);
  }
  ['sb-street', 'sb-unit', 'sb-suburb', 'sb-city', 'sb-code', 'sb-province'].forEach(function (id) {
    $(id).addEventListener('change', askQuote);
    $(id).addEventListener('input', function () { renderTotal(); });
  });

  $('sb-go').addEventListener('click', function () {
    evenSplit(chosen);
    renderFlavours();
    refreshSetup();
    askQuote();
    setup.hidden = false;
    setup.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setTimeout(function () { try { $('sb-setup-title').focus({ preventScroll: true }); } catch (err) { /* old browser */ } }, 400);
  });
  $('sb-setup-title').tabIndex = -1;
  $('sb-back').addEventListener('click', function () {
    $('sb-plan').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  function summary(a) {
    var names = { run: 'Running', ride: 'Riding', hike: 'Hiking', multi: 'A mix', other: 'Gym and more' };
    var events = { none: 'no event', short: 'event up to 2h', mid: 'event 2-5h', long: 'event 5h+' };
    var whens = { far: '4+ months out', build: '2-4 months out', near: 'under 2 months out', now: 'this month' };
    var rates = { none: 'doesn\'t fuel yet', one: '~1 gel/h', more: '1-2 gels/h', max: '2+ gels/h', unsure: 'not sure how much' };
    var longs = { 1: 'longest under 1.5h', 2: 'longest 1.5-2.5h', 3: 'longest 2.5-4h', 4: 'longest 4h+' };
    var bits = [names[a.sport], events[a.event] + (a.event !== 'none' ? ' ' + whens[a.when] : ''),
      (a.sessions === 4 ? '4+' : a.sessions === 1 ? '0-1' : a.sessions) + ' sessions over 1h a week', longs[a.longest], rates[a.rate]];
    return bits.join(' · ') + ' (suggested Supa ' + planFor(estimate(a).monthly).qty + ')';
  }

  function setupError(msg) {
    var e = $('sb-error');
    e.textContent = msg || '';
    e.hidden = !msg;
    if (msg) e.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  var sending = false;
  $('sb-setup-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    if (sending) return;
    setupError('');
    var s = ship();
    var name = $('sb-name').value.trim();
    var email = $('sb-email').value.trim();
    if (s === 'locker' && !$('sb-address').value.trim()) return setupError('Please add your address, so we can pick your nearest Pudo locker.');
    if (s === 'door' && !doorComplete(door())) return setupError('Please fill in your full delivery address.');
    if (!name) return setupError('Please add your name.');
    if (!SJ.isEmail(email)) return setupError('Please add an email address that works: your box emails go there.');
    var a = answers();
    var t = renderTotal();
    var body = {
      plan: chosen, name: name, email: email, contact: $('sb-phone').value.trim(),
      flavours: { orange: counts.orange, cranberry: counts.cranberry },
      collect: s === 'collect', ship: s === 'locker' ? 'locker' : '',
      address: s === 'locker' ? $('sb-address').value.trim() : '',
      door: s === 'door' ? door() : null,
      raceDate: a.event !== 'none' ? a.race : '',
      answers: summary(a), requestId: requestId, website: $('sb-website').value
    };
    if (t.known) body.expectedTotal = t.total;
    sending = true;
    var btn = $('sb-submit');
    var label = btn.textContent;
    btn.textContent = 'One moment…';
    btn.disabled = true;
    SJ.api('subscribe', body).then(function (res) {
      var o = res.order;
      if (o && o.status === 'Awaiting payment' && cfg && cfg.cardPay) {
        // Pay the first box on Paystack, the same way as an invoice email's pay link.
        window.location.assign('index.html?pay=' + encodeURIComponent(o.invoice) + '#' + encodeURIComponent(o.email));
        return;
      }
      // No card payments (or the delivery fee comes later): straight to their subscription.
      sending = false;
      window.scrollTo(0, 0);
      openManage({ manage: res.token });
    }).catch(function (err) {
      sending = false;
      btn.disabled = false;
      btn.textContent = label;
      if (err.data && err.data.config) { cfg = err.data.config; loadPlans(); refreshSetup(); }
      if (err.code === 'quote_changed') { quote = err.data && err.data.quote; quoteFor = quote ? JSON.stringify(door()) + chosen : ''; renderTotal(); }
      setupError(err.message);
    });
  });

  // ---------- Managing a subscription ----------

  var token = '';
  var mine = null;      // the subscription, as the order service shows it
  var mcounts = { orange: 0, cranberry: 0 };

  function readHash() {
    var h = location.hash.replace(/^#/, '');
    var out = {};
    h.split('&').forEach(function (kv) {
      var i = kv.indexOf('=');
      if (i > 0) out[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1));
    });
    return out;
  }

  function mError(msg) {
    var e = $('sb-m-error');
    e.textContent = msg || '';
    e.hidden = !msg;
  }
  function mDone(msg) {
    var m = $('sb-m-msg');
    m.textContent = msg || '';
    m.hidden = !msg;
  }

  function statusText(s) {
    if (s.status === 'Active') return s.nextBoxLabel ? 'Active. Next box: ' + s.nextBoxLabel + '.' : 'Active.';
    if (s.status === 'Paused') return s.pausedUntilLabel ? 'Paused until ' + s.pausedUntilLabel + '. Boxes start again by themselves.' : 'Paused until you restart it.';
    return 'Cancelled. Restart any time below.';
  }

  function renderManage(s) {
    mine = s;
    plans = s.plans && s.plans.length ? s.plans : plans;
    $('sb-manage-title').textContent = 'Hi ' + s.name.split(' ')[0] + ', you’re on Supa ' + s.qty;
    $('sb-status').textContent = statusText(s) + ' ' + s.qty + ' gels at ' + SJ.money(s.price, s.currency) + ' each.';
    $('sb-manage-body').hidden = false;

    var due = s.box && s.box.unpaid;
    show($('sb-due'), !!due);
    if (due) {
      $('sb-due-text').textContent = 'Your box ' + s.box.invoice + ' (' + s.box.qty + ' gels) is ready: ' + SJ.money(s.box.total, s.currency) + '.';
      $('sb-due-pay').href = 'index.html?pay=' + encodeURIComponent(s.box.invoice) + '#' + encodeURIComponent(s.email);
      $('sb-due-pay').textContent = 'Pay ' + SJ.money(s.box.total, s.currency);
    }

    var cancelled = s.status === 'Cancelled';
    renderPlans($('sb-m-plans'), s.qty, function (q) { if (q !== mine.qty) change({ op: 'plan', qty: q }, 'Done: you’re now on Supa ' + q + '.'); }, true);
    $('sb-m-plan-hint').textContent = due ? 'Changing size now also changes the box waiting for payment.' : 'A new size starts with your next box.';

    mcounts.orange = (s.flavours && s.flavours.orange) || 0;
    mcounts.cranberry = (s.flavours && s.flavours.cranberry) || 0;
    if (mcounts.orange + mcounts.cranberry !== s.qty) { mcounts.orange = Math.ceil(s.qty / 2); mcounts.cranberry = s.qty - mcounts.orange; }
    $('sb-m-orange').textContent = String(mcounts.orange);
    $('sb-m-cranberry').textContent = String(mcounts.cranberry);
    $('sb-m-flav-save').hidden = true;
    $('sb-m-race').value = s.raceDate || '';

    show($('sb-m-pause'), s.status === 'Active');
    show($('sb-m-resume'), s.status !== 'Active');
    $('sb-m-resume').textContent = cancelled ? 'Restart my subscription' : 'Restart my boxes now';
    show($('sb-m-cancel'), !cancelled);
    $('sb-m-cancel-confirm').hidden = true;
    Array.prototype.forEach.call(document.querySelectorAll('#sb-manage .sb-step, #sb-m-race-save, #sb-m-race'), function (b) { b.disabled = cancelled; });
    Array.prototype.forEach.call(document.querySelectorAll('#sb-m-plans button'), function (b) { b.disabled = cancelled; });
  }

  // The race-month link in a box email: #manage=...&plan=25 offers the switch, one tap.
  function offerPlan(qty) {
    var p = planOf(qty);
    if (!p || !mine || mine.status !== 'Active' || qty === mine.qty) return;
    $('sb-offer-text').textContent = 'Race month! Switch to Supa ' + p.qty + ' (' + p.qty + ' gels at ' + SJ.money(p.price, mine.currency) + ' each)' +
      (mine.box && mine.box.unpaid ? ' for the box waiting now?' : ' from your next box?');
    $('sb-offer-yes').textContent = 'Switch to Supa ' + p.qty;
    $('sb-offer').hidden = false;
    $('sb-offer-yes').onclick = function () { change({ op: 'plan', qty: p.qty }, 'Done: you’re on Supa ' + p.qty + '. Good luck on race day!'); };
  }
  $('sb-offer-no').addEventListener('click', function () { $('sb-offer').hidden = true; });

  var busy = false;
  function change(body, okText) {
    if (busy) return;
    busy = true;
    mError('');
    mDone('');
    document.getElementById('sb-manage').classList.add('is-busy');
    SJ.api('subChange', Object.assign({ token: token }, body)).then(function (res) {
      $('sb-offer').hidden = true;
      renderManage(res.sub);
      mDone(okText + (res.order && res.order.status === 'Awaiting payment' ? ' Your box is ready to pay above, and in your email.' : ''));
    }).catch(function (err) {
      mError(err.message);
    }).then(function () {
      busy = false;
      document.getElementById('sb-manage').classList.remove('is-busy');
    });
  }

  Array.prototype.forEach.call(document.querySelectorAll('[data-mflav]'), function (b) {
    b.addEventListener('click', function () {
      var f = b.getAttribute('data-mflav');
      var other = f === 'orange' ? 'cranberry' : 'orange';
      var d = Number(b.getAttribute('data-d'));
      if (d > 0 && mcounts[other] > 0) { mcounts[f]++; mcounts[other]--; }
      if (d < 0 && mcounts[f] > 0) { mcounts[f]--; mcounts[other]++; }
      $('sb-m-orange').textContent = String(mcounts.orange);
      $('sb-m-cranberry').textContent = String(mcounts.cranberry);
      var same = mine && mine.flavours && mine.flavours.orange === mcounts.orange && mine.flavours.cranberry === mcounts.cranberry;
      $('sb-m-flav-save').hidden = !!same;
    });
  });
  $('sb-m-flav-save').addEventListener('click', function () {
    change({ op: 'flavours', flavours: { orange: mcounts.orange, cranberry: mcounts.cranberry } }, 'Flavours saved.');
  });
  $('sb-m-race-save').addEventListener('click', function () {
    var v = $('sb-m-race').value;
    change({ op: 'race', raceDate: v }, v ? 'Race day saved. We’ll check in before race month.' : 'Race day removed.');
  });
  Array.prototype.forEach.call(document.querySelectorAll('#sb-m-pause [data-op]'), function (b) {
    b.addEventListener('click', function () {
      var op = b.getAttribute('data-op');
      var months = Number(b.getAttribute('data-months'));
      change(op === 'skip' ? { op: 'skip' } : { op: 'pause', months: months },
        op === 'skip' ? 'Skipped. See you the month after.' : months ? 'Paused. Enjoy the break.' : 'Paused until you restart it.');
    });
  });
  $('sb-m-resume').addEventListener('click', function () { change({ op: 'resume' }, 'Welcome back!'); });
  $('sb-m-cancel').addEventListener('click', function () { $('sb-m-cancel-confirm').hidden = false; $('sb-m-cancel').hidden = true; });
  $('sb-m-cancel-no').addEventListener('click', function () { $('sb-m-cancel-confirm').hidden = true; $('sb-m-cancel').hidden = false; });
  $('sb-m-cancel-yes').addEventListener('click', function () { change({ op: 'cancel' }, 'Cancelled. Thanks for fuelling with us.'); });

  function openManage(h) {
    token = h.manage;
    // Keep the token out of the address bar (and so out of screenshots and shared links).
    try { history.replaceState(null, '', location.pathname); } catch (err) { /* old browser */ }
    $('sb-quiz').hidden = true;
    $('sb-setup').hidden = true;
    $('sb-manage').hidden = false;
    document.querySelector('.pl-promise').hidden = true;
    $('sb-hero-text').textContent = 'Pay your box, change it, or take a break. It’s all here.';
    SJ.api('subView', { token: token }).then(function (res) {
      renderManage(res.sub);
      if (h.plan) offerPlan(Number(h.plan));
    }).catch(function (err) {
      $('sb-manage-title').textContent = 'We could not open your subscription';
      mError(err.message + ' If it keeps happening, reply to any box email and we will help.');
    });
  }

  // ---------- Start ----------

  function loadPlans() {
    if (cfg && cfg.subPlans && cfg.subPlans.length) plans = cfg.subPlans;
    if (cfg && cfg.price > 0) RETAIL = cfg.price;
    var best = plans.reduce(function (m, p) { return Math.max(m, (RETAIL - p.price) / RETAIL); }, 0);
    $('sb-save-most').textContent = Math.round(best * 100) + '%';
  }

  var h = readHash();
  if (h.manage) {
    openManage(h);
  } else {
    renderBox();
    SJ.api('config').then(function (res) {
      cfg = res.config;
      if (!cfg.subPlans || !cfg.subPlans.length || !cfg.ready) {
        $('sb-go').disabled = true;
        $('sb-go').textContent = 'Opening soon';
      }
      loadPlans();
      renderBox();
    }).catch(function () {
      // The questions still work with the usual plans. Subscribing needs the service.
      loadPlans();
    });
  }
  window.addEventListener('hashchange', function () {
    var x = readHash();
    if (x.manage) openManage(x);
  });
})();
