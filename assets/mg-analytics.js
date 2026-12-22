/* Analytics: Google Analytics 4 and Microsoft Clarity, with a visitor's choice.
   - Visitors in Europe (by time zone): nothing loads until they press Accept.
   - Everyone else: analytics runs, a small notice says so, and Decline switches it off.
   - The choice is kept in localStorage (mg-consent) and can be changed from "Cookies" in the footer.
   Scripts load only after the page has finished loading and the browser is idle.
   Google Tag Manager (GTM-P2J33CRL) is not loaded: its container had no tags (Dec 2026). */
(function () {
  var ID = 'G-033585W608', KEY = 'mg-consent', d = document, choice = '';
  try { choice = localStorage.getItem(KEY) || ''; } catch (e) {}
  var zone = '';
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
  var askFirst = /^(Europe|Arctic)\/|^Atlantic\/(Reykjavik|Canary|Madeira|Azores|Faroe|Faeroe)|^Asia\/(Nicosia|Famagusta)/.test(zone);
  var allowed = choice === 'yes' || (choice === '' && !askFirst);

  window.dataLayer = window.dataLayer || [];
  window.gtag = window.gtag || function () { window.dataLayer.push(arguments); };
  window['ga-disable-' + ID] = !allowed;
  window.gtag('consent', 'default', {
    analytics_storage: allowed ? 'granted' : 'denied', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied'
  });
  window.gtag('js', new Date());
  window.gtag('config', ID);

  function addScript(src) {
    var s = document.createElement('script'); s.async = true; s.src = src; document.head.appendChild(s);
  }
  var started = false;
  function start() {
    if (started || !allowed) return; started = true;
    addScript('https://www.googletagmanager.com/gtag/js?id=' + ID);
    (function (c, l, a, r, i, t, y) {
      c[a] = c[a] || function () { (c[a].q = c[a].q || []).push(arguments); };
      t = l.createElement(r); t.async = 1; t.src = 'https://www.clarity.ms/tag/' + i;
      y = l.getElementsByTagName(r)[0]; y.parentNode.insertBefore(t, y);
    })(window, document, 'clarity', 'script', 'z72sclowke');
  }
  function whenIdle() {
    if ('requestIdleCallback' in window) requestIdleCallback(start, { timeout: 2500 });
    else setTimeout(start, 1200);
  }
  if (document.readyState === 'complete') whenIdle();
  else window.addEventListener('load', whenIdle, { once: true });
  // Start early if the visitor interacts or is about to leave, so short visits are still counted.
  ['pointerdown', 'keydown', 'scroll'].forEach(function (e) { window.addEventListener(e, start, { once: true, passive: true }); });
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') start(); });

  function clearCookies() {
    d.cookie.split(';').forEach(function (c) {
      var n = c.split('=')[0].trim();
      if (!/^(_ga|_gid|_clck|_clsk)/.test(n)) return;
      ['', '; domain=' + location.hostname, '; domain=.' + location.hostname.replace(/^www\./, '')].forEach(function (s) {
        d.cookie = n + '=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/' + s;
      });
    });
  }
  function choose(yes) {
    var wasRunning = started;
    try { localStorage.setItem(KEY, yes ? 'yes' : 'no'); } catch (e) {}
    allowed = yes;
    window['ga-disable-' + ID] = !yes;
    window.gtag('consent', 'update', { analytics_storage: yes ? 'granted' : 'denied' });
    if (yes) start();
    else {
      if (window.clarity) { try { window.clarity('consent', false); window.clarity('stop'); } catch (e) {} }
      clearCookies();
    }
    var b = d.getElementById('mg-ck');
    if (b) b.remove();
    // A running recording can only be fully ended by a fresh page.
    if (!yes && wasRunning && !d.querySelector('dialog[open]')) location.reload();
  }
  var DE = (d.documentElement.lang || '').slice(0, 2) === 'de';
  function ask() {
    if (d.getElementById('mg-ck')) return;
    var s = d.createElement('style');
    s.textContent = '#mg-ck{position:fixed;left:16px;bottom:calc(16px + env(safe-area-inset-bottom,0px));z-index:60;width:min(380px,calc(100vw - 32px));box-sizing:border-box;background:#fff;color:#111;border:1px solid #DDE0E7;border-radius:12px;box-shadow:0 12px 34px rgba(17,17,17,.16);padding:14px 16px;font:400 13px/1.5 "Plus Jakarta Sans",Helvetica,Arial,sans-serif}#mg-ck p{margin:0 0 10px;font-size:13px;line-height:1.5;color:#3A3F4D}#mg-ck a{color:#244BDB;text-decoration:underline}#mg-ck div{display:flex;gap:8px}#mg-ck button{flex:1;min-height:40px;border-radius:8px;border:1px solid #244BDB;background:#fff;color:#244BDB;font:600 13px/1 "Plus Jakarta Sans",Helvetica,Arial,sans-serif;cursor:pointer}#mg-ck button:focus-visible{outline:3px solid #111;outline-offset:2px}@media print{#mg-ck{display:none}}';
    d.head.appendChild(s);
    var b = d.createElement('section');
    b.id = 'mg-ck'; b.setAttribute('aria-label', DE ? 'Cookie-Auswahl' : 'Cookie choice');
    b.innerHTML = DE
      ? '<p>Wir nutzen Analyse-Cookies (Google Analytics, Microsoft Clarity), um die Website zu verbessern. <a href="/privacy">Datenschutz</a></p><div><button type="button" data-c="no">Ablehnen</button><button type="button" data-c="yes">Akzeptieren</button></div>'
      : '<p>We use analytics cookies (Google Analytics and Microsoft Clarity) to improve this site. <a href="/privacy">Privacy Policy</a></p><div><button type="button" data-c="no">Decline</button><button type="button" data-c="yes">Accept</button></div>';
    b.addEventListener('click', function (e) { var c = e.target.getAttribute('data-c'); if (c) choose(c === 'yes'); });
    d.body.appendChild(b);
  }
  function footerLink() {
    d.querySelectorAll('.nf-legal').forEach(function (l) {
      var a = d.createElement('a');
      a.href = '#cookies'; a.className = 'mg-ck-open'; a.textContent = 'Cookies';
      l.appendChild(d.createTextNode(' \u00b7 ')); l.appendChild(a);
    });
    d.querySelectorAll('.mg-ck-open').forEach(function (a) {
      a.addEventListener('click', function (e) { e.preventDefault(); ask(); d.querySelector('#mg-ck button').focus(); });
    });
  }
  /* Phones, and pages with a full-screen banner: keep the WhatsApp button out of the way of the first screen's own buttons. */
  function whatsapp() {
    var w = d.querySelector('.mg-wa');
    if (!w || !window.matchMedia) return;
    var small = matchMedia('(max-width:860px)'), banner = d.querySelector('main>section.ihb');
    w.style.transition = 'transform .2s,opacity .2s,visibility .2s';
    function set() {
      var hide = (small.matches || banner) && window.scrollY < window.innerHeight * .75;
      w.style.opacity = hide ? '0' : ''; w.style.visibility = hide ? 'hidden' : '';
    }
    set(); window.addEventListener('scroll', set, { passive: true }); window.addEventListener('resize', set);
  }
  function ui() {
    footerLink(); whatsapp();
    if (!choice) setTimeout(ask, 1500);
  }
  if (d.readyState === 'loading') d.addEventListener('DOMContentLoaded', ui); else ui();
})();
