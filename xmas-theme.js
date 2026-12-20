/* Temporary Christmas theme for Ipoh Hydrotech apps.
   Active 2026-12-21 00:00 through 2026-12-28 23:59 Malaysia time (UTC+8).
   Override: ?xmas=1 forces on, ?xmas=0 forces off.
   Safe to leave in place after the window; it no-ops outside those dates. */
(function () {
  'use strict';

  var MYT_OFFSET_MS = 8 * 60 * 60 * 1000;
  var START_MYT = Date.UTC(2026, 11, 21, 0, 0, 0) - MYT_OFFSET_MS;
  var END_MYT = Date.UTC(2026, 11, 28, 23, 59, 59, 999) - MYT_OFFSET_MS;
  var BANNER_KEY = 'iht_xmas_banner_dismissed';
  var FLAKE_COUNT = 18;

  function malaysiaDateStamp(nowMs) {
    var d = new Date(nowMs + MYT_OFFSET_MS);
    var y = d.getUTCFullYear();
    var m = String(d.getUTCMonth() + 1).padStart(2, '0');
    var day = String(d.getUTCDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
  }

  function xmasOverride() {
    try {
      return new URLSearchParams(window.location.search).get('xmas');
    } catch (e) {
      return null;
    }
  }

  function isThemeActive(nowMs) {
    var override = xmasOverride();
    if (override === '1') return true;
    if (override === '0') return false;
    var t = typeof nowMs === 'number' ? nowMs : Date.now();
    return t >= START_MYT && t <= END_MYT;
  }

  function bannerDismissedToday() {
    try {
      return localStorage.getItem(BANNER_KEY) === malaysiaDateStamp(Date.now());
    } catch (e) {
      return false;
    }
  }

  function dismissBanner() {
    try {
      localStorage.setItem(BANNER_KEY, malaysiaDateStamp(Date.now()));
    } catch (e) {}
    var banner = document.getElementById('xmas-banner');
    if (banner) banner.remove();
  }

  function injectStyles() {
    if (document.getElementById('xmas-theme-style')) return;
    var style = document.createElement('style');
    style.id = 'xmas-theme-style';
    style.textContent = [
      'body.xmas-theme header{background:#B3202A!important;border-bottom:2px solid #1E7B45!important;color:#fff}',
      'body.xmas-theme header h1,body.xmas-theme header .week-label,body.xmas-theme header .rev-box,body.xmas-theme header .sync-status,body.xmas-theme header .user-info,body.xmas-theme header .user-name{color:#fff!important}',
      'body.xmas-theme header .week-nav button{color:#fff}',
      'body.xmas-theme .btn-add,body.xmas-theme .btn-confirm,body.xmas-theme .auth-btn{background:#1E7B45!important;color:#fff!important}',
      'body.xmas-theme .btn-add:hover,body.xmas-theme .btn-confirm:hover,body.xmas-theme .auth-btn:hover{background:#166338!important}',
      '#xmas-banner{display:flex;align-items:center;justify-content:center;gap:10px;background:#1E7B45;color:#fff;font-size:13px;font-weight:600;padding:7px 12px;line-height:1.3;text-align:center;position:relative;z-index:20}',
      '#xmas-banner span{flex:1}',
      '#xmas-banner button{flex-shrink:0;background:transparent;border:none;color:#fff;font-size:18px;line-height:1;cursor:pointer;padding:4px 8px;border-radius:4px}',
      '#xmas-banner button:hover{background:rgba(255,255,255,.15)}',
      '#xmas-snow{position:fixed;inset:0;pointer-events:none;z-index:40;overflow:hidden}',
      '.xmas-flake{position:absolute;top:-12px;color:rgba(255,255,255,.85);text-shadow:0 0 4px rgba(255,255,255,.35);user-select:none;animation-name:xmas-fall;animation-timing-function:linear;animation-iteration-count:infinite}',
      '@keyframes xmas-fall{0%{transform:translateY(-10px) translateX(0)}100%{transform:translateY(110vh) translateX(18px)}}',
      '@media (max-width:640px){',
      '#xmas-banner{font-size:12px;padding:6px 10px;flex-shrink:0}',
      'body.xmas-theme header h1{color:#fff!important}',
      '}',
      '@media (prefers-reduced-motion:reduce){#xmas-snow{display:none!important}}'
    ].join('');
    document.head.appendChild(style);
  }

  function addBanner() {
    if (bannerDismissedToday()) return;
    if (document.getElementById('xmas-banner')) return;
    var header = document.querySelector('header');
    if (!header || !header.parentNode) return;
    var banner = document.createElement('div');
    banner.id = 'xmas-banner';
    banner.setAttribute('role', 'status');
    var text = document.createElement('span');
    text.textContent = '🎄 Merry Christmas from Ipoh Hydrotech';
    var close = document.createElement('button');
    close.type = 'button';
    close.setAttribute('aria-label', 'Dismiss Christmas banner');
    close.textContent = '×';
    close.addEventListener('click', dismissBanner);
    banner.appendChild(text);
    banner.appendChild(close);
    header.parentNode.insertBefore(banner, header.nextSibling);
  }

  function addSnow() {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (document.getElementById('xmas-snow')) return;
    var layer = document.createElement('div');
    layer.id = 'xmas-snow';
    layer.setAttribute('aria-hidden', 'true');
    for (var i = 0; i < FLAKE_COUNT; i++) {
      var flake = document.createElement('span');
      flake.className = 'xmas-flake';
      flake.textContent = '❄';
      flake.style.left = (Math.random() * 100) + '%';
      flake.style.fontSize = (10 + Math.random() * 10) + 'px';
      flake.style.opacity = String(0.45 + Math.random() * 0.45);
      flake.style.animationDuration = (8 + Math.random() * 10) + 's';
      flake.style.animationDelay = (-Math.random() * 12) + 's';
      layer.appendChild(flake);
    }
    document.body.appendChild(layer);
  }

  function applyTheme() {
    if (!isThemeActive()) return;
    injectStyles();
    document.body.classList.add('xmas-theme');
    addBanner();
    addSnow();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', applyTheme);
  } else {
    applyTheme();
  }

  window.__ihtXmasTheme = {
    isThemeActive: isThemeActive,
    malaysiaDateStamp: malaysiaDateStamp,
    START_MYT: START_MYT,
    END_MYT: END_MYT
  };
})();
