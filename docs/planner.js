/*
  The fuel planner (planner.html).

  Three questions (how long, how hard, the weather) and one optional one (salty sweat) give:
    - how many gels to pack, and when to have each one,
    - roughly how much water an hour, and in total,
    - roughly how much sodium (electrolytes) an hour, and in total, on longer or hot sessions.

  The numbers follow the usual sports-science guides:
    - carbs: none needed under ~45 min; ~30-60 g an hour from ~75 min; 60-90 g an hour past
      ~2.5 h (Jeukendrup 2014, ACSM). Less when going easy. A Supa Juice pouch is 40 g.
    - water: drink to thirst, roughly 400-800 ml an hour, more in heat and at higher effort.
    - sodium: roughly 450-900 mg per litre drunk, on sessions over ~2 h or shorter hot ones.
  Everything is worked out here in the browser. Nothing is sent anywhere.
  The answers live in the address (?t=120&e=steady&w=mild&s=average), so a plan can be shared.
*/
(function () {
  'use strict';

  var CARBS_PER_GEL = 40;
  var MIN_ORDER = 5;
  var FLAVOURS = ['Orange', 'Cranberry'];

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function round(n, to) { return Math.round(n / to) * to; }
  function thousands(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

  // 95 -> "1 h 35 min"; 120 -> "2 h"; 45 -> "45 min"
  function longTime(mins) {
    var h = Math.floor(mins / 60), m = mins % 60;
    if (!h) return m + ' min';
    return h + ' h' + (m ? ' ' + m + ' min' : '');
  }
  // For the timeline: 95 -> "1:35"
  function clock(mins) {
    var h = Math.floor(mins / 60), m = mins % 60;
    return h + ':' + (m < 10 ? '0' : '') + m;
  }
  function spokenTime(mins) {
    var h = Math.floor(mins / 60), m = mins % 60;
    var out = [];
    if (h) out.push(h + (h === 1 ? ' hour' : ' hours'));
    if (m) out.push(m + ' minutes');
    return out.join(' ');
  }
  function gelWord(n) { return n === 1 ? 'gel' : 'gels'; }

  // ---------- The maths ----------

  function plan(a) {
    var mins = a.mins, effort = a.effort, temp = a.temp, sweat = a.sweat;
    var hours = mins / 60;

    // Gels an hour, by how long and how hard.
    var rate = 0;
    if (mins >= 75) {
      var band = mins <= 150 ? 0 : mins <= 240 ? 1 : 2;
      var table = {
        easy:   [1,   1,   1.5],
        steady: [1,   1.5, 1.5],
        hard:   [1.5, 1.5, 2]
      };
      rate = table[effort][band];
    }

    var times = [];
    if (rate) {
      // Start early: it takes a while for a gel to get to work.
      var first = effort === 'easy' ? 45 : 30;
      var every = Math.round(60 / rate);
      for (var t = first; t <= mins - 15; t += every) times.push(t);
    } else if (mins >= 45 && effort === 'hard') {
      // About an hour, going hard: one halfway helps.
      times.push(Math.min(30, mins - 15));
    }

    var before = effort === 'hard' && mins >= 90;   // one 15 minutes before the start
    var spare = mins >= 120 ? 1 : 0;                // in case you are out longer
    var during = times.length;
    var pack = during + (before ? 1 : 0) + spare;

    // Water, ml an hour.
    var water = { cool: 400, mild: 500, warm: 650, hot: 800 }[temp] + { easy: -50, steady: 0, hard: 100 }[effort];
    water = Math.max(300, Math.min(900, water));
    var drink = mins >= 60;
    var waterTotal = drink ? round(water * hours, 50) : 0;

    // Sodium, mg an hour, from what you drink.
    var hotDay = temp === 'warm' || temp === 'hot';
    var salty = mins >= 120 || (mins >= 75 && hotDay);
    var perLitre = { light: 450, average: 600, salty: 900 }[sweat];
    var salt = salty ? round(water * perLitre / 1000, 10) : 0;
    var saltTotal = salty ? round(salt * hours, 50) : 0;

    var gramsAnHour = rate ? Math.round(rate * CARBS_PER_GEL) : 0;
    return {
      mins: mins, hours: hours, effort: effort, temp: temp, sweat: sweat,
      rate: rate, gramsAnHour: gramsAnHour, times: times, before: before, spare: spare,
      during: during, pack: pack,
      water: water, drink: drink, waterTotal: waterTotal,
      salty: salty, salt: salt, saltTotal: saltTotal
    };
  }

  // ---------- The answers ----------

  var form = $('pl-form');
  var range = $('pl-time');

  function answers() {
    function pick(name) {
      var on = form.querySelector('input[name="' + name + '"]:checked');
      return on ? on.value : '';
    }
    return {
      mins: parseInt(range.value, 10) || 120,
      effort: pick('effort') || 'steady',
      temp: pick('temp') || 'mild',
      sweat: pick('sweat') || 'average'
    };
  }

  function setRadio(name, value) {
    var r = form.querySelector('input[name="' + name + '"][value="' + value + '"]');
    if (r) r.checked = true;
  }

  // Start from a shared link, if there is one.
  (function readAddress() {
    var q;
    try { q = new URLSearchParams(location.search); } catch (err) { return; }
    var t = parseInt(q.get('t') || '', 10);
    if (t >= 15 && t <= 720) range.value = String(round(t, 15));
    if (/^(easy|steady|hard)$/.test(q.get('e') || '')) setRadio('effort', q.get('e'));
    if (/^(cool|mild|warm|hot)$/.test(q.get('w') || '')) setRadio('temp', q.get('w'));
    if (/^(light|average|salty)$/.test(q.get('s') || '')) {
      setRadio('sweat', q.get('s'));
      if (q.get('s') !== 'average') form.querySelector('.pl-extra').open = true;
    }
  })();

  function writeAddress(a) {
    var q = 't=' + a.mins + '&e=' + a.effort + '&w=' + a.temp + (a.sweat !== 'average' ? '&s=' + a.sweat : '');
    try { history.replaceState(null, '', location.pathname + '?' + q + location.hash); } catch (err) { /* old browser */ }
  }

  // ---------- Showing the plan ----------

  function renderTime(mins) {
    $('pl-time-out').textContent = longTime(mins);
    range.setAttribute('aria-valuetext', spokenTime(mins));
    // Fill the slider up to the thumb.
    var pct = (mins - range.min) / (range.max - range.min) * 100;
    range.style.setProperty('--fill', pct + '%');
    Array.prototype.forEach.call(form.querySelectorAll('.pl-chip'), function (c) {
      var on = parseInt(c.getAttribute('data-mins'), 10) === mins;
      c.classList.toggle('is-on', on);
      c.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function headline(p) {
    if (!p.pack) return 'No gels needed';
    return 'Pack ' + p.pack + ' ' + gelWord(p.pack);
  }

  function subline(p) {
    if (!p.during && !p.before) {
      return p.mins < 45
        ? 'Under 45 minutes your body has plenty of fuel stored. Enjoy it.'
        : 'About an hour at this pace runs fine on breakfast. Pocket one if you like a treat.';
    }
    if (p.during === 1 && !p.rate) return 'Have it about ' + longTime(p.times[0]) + ' in.';
    var every = Math.round(60 / p.rate);
    var gap = every === 60 ? 'hour' : longTime(every);
    var bits = 'One every ' + gap + ', starting ' + longTime(p.times[0]) + ' in.';
    if (p.before) bits = 'One just before you start, then one every ' + gap + '.';
    return bits;
  }

  function renderStats(p) {
    if (p.rate) {
      $('pl-carbs').textContent = p.gramsAnHour + 'g';
      $('pl-carbs-unit').textContent = 'an hour';
    } else {
      var g = p.during * CARBS_PER_GEL;
      $('pl-carbs').textContent = g ? g + 'g' : '0g';
      $('pl-carbs-unit').textContent = g ? 'in total' : 'none needed';
    }
    if (p.drink) {
      $('pl-water').textContent = p.water + 'ml';
      $('pl-water-unit').textContent = 'an hour, to thirst';
    } else {
      $('pl-water').textContent = 'Sips';
      $('pl-water-unit').textContent = 'if thirsty';
    }
    if (p.salty) {
      $('pl-salt').textContent = p.salt + 'mg';
      $('pl-salt-unit').textContent = 'sodium an hour';
    } else {
      $('pl-salt').textContent = 'None';
      $('pl-salt-unit').textContent = 'extra needed';
    }
  }

  function renderLine(p) {
    var track = $('pl-track'), list = $('pl-times');
    track.textContent = '';
    list.textContent = '';
    var any = p.during || p.before;
    $('pl-line').hidden = !any;
    if (!any) return;

    // The bar: start to finish, a pouch for each gel.
    var bar = el('div', 'pl-track-bar');
    track.appendChild(bar);
    var n = 0;
    function dot(at, label, pre) {
      var flavour = FLAVOURS[n % FLAVOURS.length];
      var d = el('span', 'pl-dot pl-dot--' + flavour.toLowerCase() + (pre ? ' pl-dot--pre' : ''));
      d.style.left = (pre ? 0 : at / p.mins * 100) + '%';
      d.style.animationDelay = (n * 60) + 'ms';
      d.appendChild(el('span', 'pl-dot-label', label));
      track.appendChild(d);
      var li = el('li', 'pl-when');
      li.appendChild(el('span', 'pl-time-at', pre ? 'Before' : clock(at)));
      li.appendChild(el('span', 'pl-time-what', (pre ? '15 min before you start' : 'Gel ' + (n + (p.before ? 0 : 1))) + ' · ' + flavour));
      list.appendChild(li);
      n++;
    }
    if (p.before) dot(0, '', true);
    p.times.forEach(function (t) { dot(t, clock(t)); });
    var ends = el('div', 'pl-track-ends');
    ends.appendChild(el('span', '', 'Start'));
    ends.appendChild(el('span', '', 'Finish · ' + clock(p.mins)));
    track.appendChild(ends);
  }

  function renderPack(p) {
    var ul = $('pl-pack');
    ul.textContent = '';
    function item(icon, strong, rest) {
      var li = el('li', 'pl-pack-item');
      li.appendChild(el('span', 'pl-pack-icon pl-pack-icon--' + icon));
      var t = el('span', 'pl-pack-text');
      t.appendChild(el('b', '', strong));
      if (rest) t.appendChild(document.createTextNode(' ' + rest));
      li.appendChild(t);
      ul.appendChild(li);
    }
    if (p.pack) {
      var parts = [];
      if (p.before) parts.push('1 before');
      if (p.during) parts.push(p.during + ' on the go');
      if (p.spare) parts.push('1 spare');
      item('gel', p.pack + ' Supa Juice ' + gelWord(p.pack), parts.length > 1 ? '(' + parts.join(', ') + ')' : '');
    }
    if (p.drink) {
      var bottles = Math.ceil(p.waterTotal / 500);
      var litres = (p.waterTotal / 1000).toFixed(p.waterTotal % 1000 ? 1 : 0);
      item('water', 'About ' + litres + (litres === '1' ? ' litre' : ' litres') + ' of water',
        bottles <= 3 ? '(' + bottles + ' × 500ml ' + (bottles === 1 ? 'bottle' : 'bottles') + ')'
          : '(carry 2 × 500ml and plan where to refill)');
    } else {
      item('water', 'Water if you want it', '(a few sips will do)');
    }
    if (p.salty) {
      item('salt', 'Your own electrolytes: about ' + thousands(p.saltTotal) + 'mg sodium',
        '(Supa Juice has no salt in it, so bring tabs or drink mix for your bottle, or a salty snack. Most tabs have 200–500mg, check yours)');
    }
  }

  function renderTips(p) {
    var tips = [];
    if (p.mins < 45) tips.push('Save the gels for the longer ones, or have one after as a treat.');
    if (p.pack) tips.push('Have each gel with a few sips of water. It goes down easier and gets to work quicker.');
    if (p.effort === 'easy' && p.rate) tips.push('Going easy? Swap a gel for real food now and then. A couple of Oreos does the job.');
    if (p.rate >= 1.5) tips.push('New to fuelling this often? Try it on a training day first, so your stomach knows the drill.');
    if (p.temp === 'hot' || p.temp === 'warm') tips.push('Warm out: start sipping early, and grab your gels straight from the freezer. They soften as you go.');
    if (p.mins >= 240) tips.push('On long days, drink to thirst. Drinking much more than you sweat is risky, and extra salt does not fix it.');
    var ul = $('pl-tips');
    ul.textContent = '';
    tips.slice(0, 3).forEach(function (t) { ul.appendChild(el('li', 'pl-tip', t)); });
    ul.hidden = !tips.length;
  }

  function renderOrder(p) {
    var n = Math.max(MIN_ORDER, p.pack);
    var a = $('pl-order');
    a.href = 'index.html?gels=' + n + '#order';
    a.textContent = 'Order ' + n + ' gels';
    var note = $('pl-cta-note');
    if (p.pack < MIN_ORDER) {
      note.textContent = 'Orders start at ' + MIN_ORDER + ' gels, so you are sorted for the next few sessions too. Free delivery from 20.';
      note.hidden = false;
    } else {
      note.textContent = p.pack < 20 ? 'Free delivery from 20 gels.' : 'You get free delivery.';
      note.hidden = false;
    }
  }

  var last = null;
  function update() {
    var a = answers();
    var p = plan(a);
    last = p;
    renderTime(a.mins);
    $('pl-count').textContent = String(p.pack);
    $('pl-count-unit').textContent = gelWord(p.pack);
    $('pl-plan-title').textContent = headline(p);
    $('pl-plan-sub').textContent = subline(p);
    $('pl-dock-text').textContent = headline(p) + ' · ' + longTime(a.mins);
    renderStats(p);
    renderLine(p);
    renderPack(p);
    renderTips(p);
    renderOrder(p);
    writeAddress(a);
    // A little bounce on the number when it changes.
    var badge = document.querySelector('.pl-big-badge');
    badge.classList.remove('is-bump');
    void badge.offsetWidth;
    badge.classList.add('is-bump');
  }

  form.addEventListener('input', update);
  form.addEventListener('change', update);
  form.addEventListener('submit', function (e) { e.preventDefault(); });
  Array.prototype.forEach.call(form.querySelectorAll('.pl-chip'), function (c) {
    c.addEventListener('click', function () {
      range.value = c.getAttribute('data-mins');
      update();
    });
  });

  // Share: the phone's share sheet if there is one, else copy the link.
  $('pl-share').addEventListener('click', function () {
    var btn = this;
    var url = location.href.split('#')[0];
    var text = last ? headline(last) + ' for ' + longTime(last.mins) + ' (Supa Juice fuel planner)' : 'Supa Juice fuel planner';
    if (navigator.share) {
      navigator.share({ title: 'My fuel plan', text: text, url: url }).catch(function () { /* closed */ });
      return;
    }
    function done(word) {
      btn.textContent = word;
      setTimeout(function () { btn.textContent = 'Share this plan'; }, 2000);
    }
    if (navigator.clipboard) navigator.clipboard.writeText(url).then(function () { done('Link copied'); }, function () { done('Copy the address bar'); });
    else done('Copy the address bar');
  });

  // The phone dock: shown while the plan is off screen below the questions.
  var dock = $('pl-dock');
  var planEl = $('pl-plan');
  if ('IntersectionObserver' in window) {
    var planSeen = false, formSeen = false;
    function syncDock() { dock.hidden = !(formSeen && !planSeen); }
    new IntersectionObserver(function (es) { es.forEach(function (e) { planSeen = e.isIntersecting; }); syncDock(); }, { threshold: 0.08 }).observe(planEl);
    new IntersectionObserver(function (es) { es.forEach(function (e) { formSeen = e.isIntersecting; }); syncDock(); }).observe(form);
  }

  update();
})();
