/*
  The page index in the header (home page only).
  Marks the chip for the part of the page in view, keeps that chip visible in the
  scrolling row, and shows the Reviews chip only once reviews.js has shown reviews.
*/
(function () {
  'use strict';
  var list = document.getElementById('sx-list');
  if (!list) return;

  var links = Array.prototype.slice.call(list.querySelectorAll('a.sx-link[href^="#"]'));
  var parts = links.map(function (a) { return document.getElementById(a.getAttribute('href').slice(1)); });
  var revChip = list.querySelector('[data-sx-reviews]');
  var revs = document.getElementById('reviews');

  function syncReviews() {
    if (revChip && revs) revChip.hidden = revs.hidden;
  }
  syncReviews();
  if (revs && 'MutationObserver' in window) {
    new MutationObserver(syncReviews).observe(revs, { attributes: true, attributeFilter: ['hidden'] });
  }

  var current = null;
  function mark(i) {
    if (current === i) return;
    current = i;
    links.forEach(function (a, n) {
      var on = n === i;
      a.classList.toggle('is-here', on);
      if (on) a.setAttribute('aria-current', 'location'); else a.removeAttribute('aria-current');
    });
    if (i < 0) return;
    // Scroll the chip row sideways only, never the page.
    var chip = links[i];
    var left = chip.offsetLeft - 20;
    var right = chip.offsetLeft + chip.offsetWidth - list.clientWidth + 40;
    if (list.scrollLeft > left) list.scrollTo({ left: left, behavior: 'smooth' });
    else if (list.scrollLeft < right) list.scrollTo({ left: right, behavior: 'smooth' });
  }

  // The part whose top has passed a line just under the header is the one in view.
  function update() {
    var line = document.querySelector('.bar').getBoundingClientRect().bottom + 40;
    var found = -1;
    parts.forEach(function (el, n) {
      if (!el || el.hidden) return;
      if (el.getBoundingClientRect().top <= line) found = n;
    });
    // At the very bottom the order form is in view, even if it is short.
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) found = parts.length - 1;
    mark(found);
  }

  var ticking = false;
  window.addEventListener('scroll', function () {
    if (ticking) return;
    ticking = true;
    window.requestAnimationFrame(function () { ticking = false; update(); });
  }, { passive: true });
  window.addEventListener('resize', update);
  update();
})();
