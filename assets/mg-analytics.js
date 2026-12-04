/* Analytics: Google Analytics 4 and Microsoft Clarity.
   The queue is set up at once (so events and the page view are never lost), but the
   scripts themselves load only after the page has finished loading and the browser
   is idle, so they never compete with the visitor's first view.
   Google Tag Manager (GTM-P2J33CRL) is not loaded: its container had no tags (Dec 2026).
   To bring it back, re-add: addScript('https://www.googletagmanager.com/gtm.js?id=GTM-P2J33CRL'); */
(function () {
  window.dataLayer = window.dataLayer || [];
  window.gtag = window.gtag || function () { window.dataLayer.push(arguments); };
  window.gtag('consent', 'default', {
    analytics_storage: 'granted', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied'
  });
  window.gtag('js', new Date());
  window.gtag('config', 'G-033585W608');

  function addScript(src) {
    var s = document.createElement('script'); s.async = true; s.src = src; document.head.appendChild(s);
  }
  var started = false;
  function start() {
    if (started) return; started = true;
    addScript('https://www.googletagmanager.com/gtag/js?id=G-033585W608');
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
})();
