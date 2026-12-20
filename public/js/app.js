/* ============================================================
 * JARVIS OS - gesture launcher (frontend)
 * Hand tracking: MediaPipe HandLandmarker (local, vendored)
 * ============================================================ */

import { FilesetResolver, HandLandmarker } from '/vendor/vision_bundle.mjs';

// ------------------------------------------------------------ tiny utils

const $ = (s) => document.querySelector(s);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
const TAU = Math.PI * 2;
const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);

const PARAMS = new URLSearchParams(location.search);
const SHOT = PARAMS.get('shot') || '';
const SIM = PARAMS.get('sim') === '1'; // dev/testing: gestures are fed from script instead of the camera
const UI_KIND = PARAMS.get('ui') || '';
const UI_MOUSE = UI_KIND === 'mouse' || UI_KIND === 'desktop'; // no camera: plain mouse + keyboard interface
const UI_DESKTOP = UI_KIND === 'desktop'; // desktop launcher: background image, stays above the taskbar
if (UI_MOUSE) document.body.classList.add('mouse-mode');
if (UI_DESKTOP) document.body.classList.add('desktop-mode');

// ------------------------------------------------------------ state

const state = {
  apps: [],
  appsById: new Map(),
  favorites: [],
  defaultFavorites: [],
  maxFavorites: 10,
  settings: { gain: 1.8, pinch: 0.42, pinchPair: 'thumb-middle', selectMode: 'both', cursorFinger: 'index', smooth: 0.32, skeleton: false, sound: true, bgDim: 25, bgBlur: 0 },
  background: '',
  backgroundName: '',
  autostart: false,
  iconStyles: new Map(),
  windows: [],
  windowsLoaded: false,
  runningExes: new Set(),
  mode: 'home', // home | library | workspace | settings
  libTab: 'apps', // apps
  libPage: 0,
  winPage: 0,
  search: '',
  kbEl: null,
  // "Прозорци" workspace: browser-like tabs for web pages and running programs
  tabs: [],
  activeTabId: null,
  tabSeq: 1,
  wsNewTabOpen: false,
  thumbOk: null,
  launching: false,
  cooldownUntil: 0,
  overlayBusyUntil: 0,
  camLive: false,
  camDevices: [],
  camDeviceId: (() => { try { return localStorage.getItem('jarvis.cam') || ''; } catch { return ''; } })(),
  autoCam: false,
  camLastError: '',
  modelReady: false,
  booted: false,
};

const APPS_PER_PAGE = 18;
const WINS_PER_PAGE = 8;

// ------------------------------------------------------------ dom refs

const els = {};
function cacheEls() {
  const ids = [
    'cam', 'camFallback', 'camVignette', 'home', 'homeLeft', 'homeRight', 'scrim', 'library', 'settings',
    'tabAppsCount', 'tabWinCount', 'libGrid', 'winList', 'emptyState', 'pagerPrev', 'pagerNext', 'pagerDots', 'libTip',
    'rescanBtn', 'setSubtitle', 'setGain', 'outGain', 'setPinch', 'outPinch', 'setSmooth', 'outSmooth',
    'setSkeleton', 'setSound', 'setAppsInfo', 'setCamInfo', 'setCamBtn', 'setCamSelect', 'setPinchPair', 'setSelectMode', 'setCursorFinger',
    'pinchMeterFill', 'pinchMeterText', 'tapMeterText', 'island', 'islandIcon', 'islandTitle', 'islandMsg',
    'labelPill', 'pillIcon', 'pillName', 'pillSub', 'dock', 'statusChip', 'statusDot', 'statusText', 'hint', 'hintGest', 'hintMouse',
    'libSearch', 'libSearchClear',
    'desktopBg', 'desktopDim', 'setBgName', 'bgFile', 'bgPickBtn', 'bgClearBtn', 'setBgDim', 'outBgDim', 'setBgBlur', 'outBgBlur', 'setAutostart',
    'fx', 'launchLayer', 'flash', 'camError', 'camErrorTitle', 'camErrorText', 'camRetry', 'camDismiss', 'boot', 'bootSub',
    'workspace', 'wsTopline', 'wsTabs', 'wsWebviews', 'wsStage', 'wsPreview', 'wsPreviewIcon', 'wsPreviewTitle', 'wsPreviewSub',
    'wsPreviewBody', 'wsThumbSlot', 'wsThumbFallback', 'wsThumbHit', 'wsPreviewMsg', 'wsPreviewMsgText', 'wsRelaunch',
    'wsEmpty', 'wsEmptyChips', 'wsNewTabBox', 'newTabInput', 'wsNewTabChips', 'wsTabList', 'wsCount', 'wsChips', 'wsSubMeta', 'wsSubText',
  ];
  for (const id of ids) els[id] = document.getElementById(id);
}

// ------------------------------------------------------------ api

async function api(path, opts) {
  const res = await fetch(path, opts);
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) throw new Error((data && data.error) || 'HTTP ' + res.status);
  return data;
}
const postJson = (path, body) =>
  api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

// ------------------------------------------------------------ icon styling

function loadImage(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

const FALLBACK_BG = 'linear-gradient(150deg,#57688c 0%,#28324a 100%)';

async function analyzeIcons(apps) {
  const todo = apps.filter((a) => !state.iconStyles.has(a.id));
  if (!todo.length) return;
  const canvas = document.createElement('canvas');
  canvas.width = 24;
  canvas.height = 24;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  await Promise.all(
    todo.map(async (app) => {
      if (!app.icon) {
        state.iconStyles.set(app.id, { pad: true, dark: true, bg: FALLBACK_BG, letter: true });
        return;
      }
      const img = await loadImage(app.icon);
      let data = null;
      if (img) {
        try {
          ctx.clearRect(0, 0, 24, 24);
          ctx.drawImage(img, 0, 0, 24, 24);
          data = ctx.getImageData(0, 0, 24, 24).data;
        } catch { data = null; }
      }
      if (!data) {
        state.iconStyles.set(app.id, { pad: true, dark: true, bg: FALLBACK_BG, letter: true });
        return;
      }
      let trans = 0, opaque = 0, lum = 0, lumN = 0;
      for (let i = 0; i < data.length; i += 4) {
        const a = data[i + 3];
        if (a < 40) trans++;
        else {
          opaque++;
          if (a > 140) {
            lum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
            lumN++;
          }
        }
      }
      const transparentRatio = trans / (24 * 24);
      const avgLum = lumN ? lum / lumN : 0;
      if (transparentRatio > 0.14) {
        const dark = avgLum > 158;
        state.iconStyles.set(app.id, {
          pad: true,
          dark,
          bg: dark ? 'linear-gradient(150deg,#3b3e48 0%,#17181d 100%)' : '#ffffff',
        });
      } else {
        state.iconStyles.set(app.id, { pad: false, dark: false, bg: '#ffffff' });
      }
    })
  );
}

function styleOf(app) {
  return state.iconStyles.get(app.id) || { pad: true, dark: false, bg: '#ffffff' };
}

function tileHTML(app, opts = {}) {
  const st = styleOf(app);
  const cls = ['tile'];
  if (st.pad && !st.letter) cls.push('pad');
  if (opts.extra) cls.push(opts.extra);
  const inner = !st.letter && app.icon
    ? `<img src="${esc(app.icon)}" alt="" draggable="false">`
    : `<span class="tile-letter">${esc((app.name || '?').trim().charAt(0).toUpperCase())}</span>`;
  return `<span class="${cls.join(' ')}" data-app-id="${esc(app.id)}" style="background:${st.bg}">${inner}<span class="dot-run"></span></span>`;
}

function tileButtonHTML(app) {
  const st = styleOf(app);
  const cls = ['tile', 'hit'];
  if (st.pad && !st.letter) cls.push('pad');
  const inner = !st.letter && app.icon
    ? `<img src="${esc(app.icon)}" alt="" draggable="false">`
    : `<span class="tile-letter">${esc((app.name || '?').trim().charAt(0).toUpperCase())}</span>`;
  return `<button class="${cls.join(' ')}" data-hit data-action="launch" data-id="${esc(app.id)}" data-app-id="${esc(app.id)}" style="background:${st.bg}" aria-label="${esc(app.name)}" tabindex="-1">${inner}<span class="dot-run"></span></button>`;
}

function isAppRunning(app) {
  if (!app || !app.exe) return false;
  const base = app.exe.replace(/\.exe$/i, '').toLowerCase();
  return state.runningExes.has(base);
}

function updateRunningDots() {
  document.querySelectorAll('.tile[data-app-id]').forEach((tileEl) => {
    const app = state.appsById.get(tileEl.dataset.appId);
    tileEl.classList.toggle('running', isAppRunning(app));
  });
}

// ------------------------------------------------------------ sound

const sfx = (() => {
  let ctx = null;
  function ac() {
    if (!state.settings.sound) return null;
    try {
      if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (ctx.state === 'suspended') ctx.resume();
      return ctx;
    } catch { return null; }
  }
  function tone(freq, dur, { type = 'sine', gain = 0.05, freqEnd = null, delay = 0 } = {}) {
    const c = ac();
    if (!c) return;
    try {
      const t0 = c.currentTime + delay;
      const o = c.createOscillator();
      const g = c.createGain();
      o.type = type;
      o.frequency.setValueAtTime(Math.max(20, freq), t0);
      if (freqEnd) o.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), t0 + dur);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(gain, t0 + 0.014);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g).connect(c.destination);
      o.start(t0);
      o.stop(t0 + dur + 0.04);
    } catch { /* ignore */ }
  }
  return {
    unlock() { ac(); },
    tick() { tone(1480, 0.035, { type: 'triangle', gain: 0.02 }); },
    page() { tone(520, 0.16, { type: 'sine', gain: 0.045, freqEnd: 960 }); },
    select() { tone(880, 0.08, { type: 'triangle', gain: 0.05 }); tone(1320, 0.13, { type: 'sine', gain: 0.04, delay: 0.045 }); },
    launch() {
      tone(170, 0.5, { type: 'sawtooth', gain: 0.03, freqEnd: 760 });
      tone(700, 0.36, { type: 'sine', gain: 0.055, freqEnd: 1760, delay: 0.1 });
      tone(1760, 0.26, { type: 'triangle', gain: 0.028, delay: 0.24 });
    },
    close() { tone(720, 0.16, { type: 'sine', gain: 0.04, freqEnd: 320 }); },
    chime() { tone(1040, 0.13, { type: 'sine', gain: 0.035 }); tone(1560, 0.18, { type: 'sine', gain: 0.03, delay: 0.075 }); },
    error() { tone(220, 0.18, { type: 'square', gain: 0.025 }); tone(176, 0.24, { type: 'square', gain: 0.025, delay: 0.12 }); },
  };
})();

// ------------------------------------------------------------ island notifications

let islandTimer = 0;
let islandHideTimer = 0;

function showIsland({ title = 'JARVIS', msg = '', icon = '', pad = false, bg = '#ffffff', letter = '', error = false, dur = 4200, chime = false } = {}) {
  const el = els.island;
  clearTimeout(islandTimer);
  clearTimeout(islandHideTimer);
  el.classList.remove('show');
  el.classList.toggle('error', !!error);
  els.islandTitle.textContent = title;
  els.islandMsg.textContent = msg;
  const ic = els.islandIcon;
  ic.className = 'island-icon' + (pad ? ' pad' : '');
  ic.style.background = bg || '#fff';
  ic.innerHTML = icon ? `<img src="${esc(icon)}" alt="">` : letter ? `<span class="tile-letter">${esc(letter)}</span>` : '';
  void el.offsetWidth;
  el.style.setProperty('--dur', Math.max(1500, dur) + 'ms');
  el.classList.add('show');
  islandTimer = setTimeout(hideIsland, dur);
  if (chime) sfx.chime();
}

function hideIsland() {
  clearTimeout(islandTimer);
  clearTimeout(islandHideTimer);
  els.island.classList.remove('show');
}

function bindIsland() {
  els.island.addEventListener('mouseenter', () => {
    clearTimeout(islandTimer);
    clearTimeout(islandHideTimer);
  });
  els.island.addEventListener('mouseleave', () => {
    clearTimeout(islandHideTimer);
    islandHideTimer = setTimeout(hideIsland, 1000);
  });
  els.island.addEventListener('click', hideIsland);
}

// ------------------------------------------------------------ quips

const QUIPS = [
  { re: /^chatgpt$/i, title: 'ChatGPT', msg: 'Кой е най-умен? Аз, разбира се. Отварям чата.' },
  { re: /^claude$/i, title: 'Claude', msg: 'Отварям Claude. Учтив, умен... почти колкото мен.' },
  { re: /^perplexity$/i, title: 'Perplexity', msg: 'Търся отговори. С една щипка на пръстите.' },
  { re: /microsoft edge/i, title: 'JARVIS', msg: 'Браузърът е готов, сър.' },
  { re: /visual studio code/i, title: 'JARVIS', msg: 'Отварям кода. Да напишем нещо гениално.' },
  { re: /^opencode$/i, title: 'JARVIS', msg: 'OpenCode е на линия. Време е за магия.' },
  { re: /^telegram$/i, title: 'Telegram', msg: 'Съобщенията те чакат. С щипка, не с палец.' },
  { re: /^viber$/i, title: 'Viber', msg: 'Вдигам Viber. Обажданията са под контрол.' },
  { re: /^steam$/i, title: 'Steam', msg: 'Steam се зарежда. Игрите няма да се играят сами.' },
  { re: /^obsidian$/i, title: 'Obsidian', msg: 'Отварям бележките. Идеите не бива да чакат.' },
  { re: /^ollama$/i, title: 'JARVIS', msg: 'Локалният AI се събужда. Без облак, без грижи.' },
  { re: /^spotify$/i, title: 'Spotify', msg: 'Пускам музиката. Жестовете са по-добри с ритъм.' },
  { re: /^anydesk$/i, title: 'AnyDesk', msg: 'Готов за дистанционна помощ.' },
  { re: /^notepad$|^бележник$/i, title: 'JARVIS', msg: 'Бележникът е отворен. Какво пишем?' },
  { re: /^калкулатор$|^calculator$/i, title: 'JARVIS', msg: 'Калкулаторът е готов. Сметките - с щипка.' },
  { re: /^терминал$|^terminal$/i, title: 'JARVIS', msg: 'Терминалът е твой. Използвай го разумно.' },
  { re: /^настройки$|^settings$/i, title: 'JARVIS', msg: 'Настройките са отворени.' },
  { re: /^paint$|^рисуване$/i, title: 'JARVIS', msg: 'Отварям четката. Нарисувай нещо.' },
];

function quipFor(app) {
  const q = QUIPS.find((x) => x.re.test(app.name));
  return q || { title: 'JARVIS', msg: `Отворих ${app.name} с една щипка.` };
}

// ------------------------------------------------------------ targets & hover

let targets = [];
let hovered = null;
let lastTickAt = 0;
let pillW = 160;
let pillH = 40;

function prettyExe(exe) {
  if (!exe) return '';
  return String(exe).replace(/\.exe$/i, '');
}

function pillSubFor(app) {
  const exe = prettyExe(app.exe);
  if (!exe) return app.source === 'uwp' ? 'приложение' : '';
  if (exe.toLowerCase() === app.name.toLowerCase()) return '';
  return exe;
}

function buildPillFor(t) {
  if (t.action === 'launch') {
    const app = state.appsById.get(t.id);
    if (!app) return null;
    const st = styleOf(app);
    return {
      icon: st.letter ? '' : app.icon,
      pad: !!st.pad && !st.letter,
      bg: st.bg,
      letter: (app.name || '?').trim().charAt(0).toUpperCase(),
      name: app.name,
      sub: pillSubFor(app),
    };
  }
  if (t.action === 'win-focus') {
    const w = state.windows.find((x) => String(x.hwnd) === String(t.hwnd));
    if (!w) return null;
    return {
      icon: w.icon || '',
      pad: true,
      bg: '#ffffff',
      letter: (w.title || '?').trim().charAt(0).toUpperCase(),
      name: w.title,
      sub: prettyExe(w.exe),
    };
  }
  return {
    icon: '',
    pad: false,
    bg: '#ffffff',
    letter: '',
    name: t.label || '',
    sub: t.sub || '',
  };
}

function refreshTargets() {
  const W = innerWidth, H = innerHeight;
  const list = [];
  document.querySelectorAll('.hit').forEach((el) => {
    if (el.closest('.hidden')) return;
    // only the currently visible screen is clickable (home is faded behind overlays, workspace panels cover it)
    if (el.closest('#home') && state.mode !== 'home') return;
    if (el.closest('#library') && state.mode !== 'library') return;
    if (el.closest('#workspace') && state.mode !== 'workspace') return;
    if (el.closest('#settings') && state.mode !== 'settings') return;
    if (el.classList.contains('disabled')) return;
    if (el.getAttribute('aria-disabled') === 'true') return;
    const cs = getComputedStyle(el);
    if (cs.pointerEvents === 'none' || cs.visibility === 'hidden') return;
    const r = el.getBoundingClientRect();
    if (r.width < 6 || r.height < 6) return;
    if (r.bottom < 0 || r.top > H || r.right < 0 || r.left > W) return;
    const ds = el.dataset;
    const t = {
      el,
      r,
      cx: r.left + r.width / 2,
      cy: r.top + r.height / 2,
      size: Math.max(r.width, r.height),
      action: ds.action || '',
      id: ds.id || '',
      hwnd: ds.hwnd || '',
      dir: Number(ds.dir || 0),
      tab: ds.tab || '',
      url: ds.url || '',
      label: ds.label || '',
      sub: ds.sub || '',
    };
    t.pill = buildPillFor(t);
    if (t.action) list.push(t);
  });
  targets = list;
  // make sure hovered still points to a live target
  if (hovered && !targets.some((t) => t.el === hovered.el)) {
    clearHover();
  } else if (hovered) {
    const fresh = targets.find((t) => t.el === hovered.el);
    if (fresh) {
      hovered.r = fresh.r;
      hovered.cx = fresh.cx;
      hovered.cy = fresh.cy;
      hovered.size = fresh.size;
      hovered.pill = fresh.pill;
    }
  }
}

function clearHover() {
  if (hovered) {
    hovered.el.classList.remove('hovered');
    hovered = null;
  }
  els.labelPill.classList.remove('show');
  hand.pinchDwellEl = null;
}

function setPillContent(t) {
  const p = t.pill;
  if (!p || !p.name) {
    els.labelPill.classList.remove('show');
    return;
  }
  const pill = els.labelPill;
  pill.classList.toggle('has-icon', !!p.icon);
  pill.classList.toggle('no-icon', !p.icon);
  if (p.icon) {
    els.pillIcon.className = 'pill-icon' + (p.pad ? ' pad' : '');
    els.pillIcon.style.background = p.bg || '#fff';
    els.pillIcon.innerHTML = `<img src="${esc(p.icon)}" alt="">`;
  } else {
    els.pillIcon.innerHTML = '';
  }
  els.pillName.textContent = p.name;
  els.pillSub.textContent = p.sub ? '· ' + p.sub : '';
  // force layout to measure
  pill.style.left = '-9999px';
  pill.style.top = '-9999px';
  pill.classList.add('show');
  pillW = pill.offsetWidth || 160;
  pillH = pill.offsetHeight || 38;
}

function positionPill(x, y) {
  const W = innerWidth, H = innerHeight;
  let px = x + 28 + pillW / 2;
  let py = y - 30;
  if (px + pillW / 2 > W - 10) px = x - 28 - pillW / 2;
  px = clamp(px, pillW / 2 + 10, W - pillW / 2 - 10);
  py = clamp(py, pillH / 2 + 10, H - pillH / 2 - 10);
  els.labelPill.style.left = px + 'px';
  els.labelPill.style.top = py + 'px';
}

function setHovered(t, now) {
  if (hovered === t) return;
  if (hovered) hovered.el.classList.remove('hovered');
  hovered = t;
  hand.pinchDwellEl = null;
  if (t) {
    t.el.classList.add('hovered');
    setPillContent(t);
    if (state.settings.sound && now - lastTickAt > 70) {
      sfx.tick();
      lastTickAt = now;
    }
  } else {
    els.labelPill.classList.remove('show');
  }
}

function distToRect(x, y, r) {
  const dx = Math.max(r.left - x, 0, x - r.right);
  const dy = Math.max(r.top - y, 0, y - r.bottom);
  return Math.hypot(dx, dy);
}

function updateHover(now, dt, allowHover) {
  if (!allowHover || !targets.length) {
    setHovered(null, now);
    return;
  }
  // while pinching or tapping, the icon that was chosen when the gesture started stays locked
  const pinchLock = pinchSelectEnabled() && hand.pinch && hand.pinchTarget && targets.includes(hand.pinchTarget) ? hand.pinchTarget : null;
  const tapLock = tapSelectEnabled() && hand.tapDown && hand.tapTarget && targets.includes(hand.tapTarget) ? hand.tapTarget : null;
  const locked = pinchLock || tapLock;
  if (locked) {
    if (hovered !== locked) setHovered(locked, now);
    else {
      const a = 1 - Math.pow(1 - (tapLock ? 0.34 : 0.26), dt / 16.667);
      hand.cur.x += (locked.cx - hand.cur.x) * a;
      hand.cur.y += (locked.cy - hand.cur.y) * a;
    }
    positionPill(hand.cur.x, hand.cur.y);
    return;
  }
  const x = hand.cur.x, y = hand.cur.y;
  // sticky: keep the current target while the cursor is still near it
  if (hovered) {
    const r = hovered.r;
    const near = x >= r.left - 16 && x <= r.right + 16 && y >= r.top - 16 && y <= r.bottom + 16;
    if (!near) {
      // re-evaluate with magnet below
      const best = findTarget(x, y, hovered);
      if (best !== hovered) setHovered(best, now);
    } else {
      // gentle magnet pull toward the target centre
      const a = 1 - Math.pow(1 - 0.16, dt / 16.667);
      hand.cur.x += (hovered.cx - hand.cur.x) * a;
      hand.cur.y += (hovered.cy - hand.cur.y) * a;
    }
  } else {
    const best = findTarget(x, y, null);
    if (best) setHovered(best, now);
  }
  if (hovered) positionPill(hand.cur.x, hand.cur.y);
}

function findTarget(x, y, exclude) {
  let best = null;
  let bestScore = Infinity;
  for (const t of targets) {
    if (t === exclude) continue;
    const r = t.r;
    const size = t.size;
    const dRect = distToRect(x, y, r);
    const dCenter = Math.hypot(x - t.cx, y - t.cy);
    const magnet = size * 0.72;
    if (dRect > 20 && dCenter > magnet) continue;
    const score = Math.min(dCenter / size, 2 + dRect / size);
    if (score < bestScore) {
      bestScore = score;
      best = t;
    }
  }
  return best;
}

// ------------------------------------------------------------ actions

function performAction(t, source) {
  const now = performance.now();
  if (state.launching || now < state.cooldownUntil) return;
  if (now < state.overlayBusyUntil && (source === 'pinch' || source === 'tap')) return;
  switch (t.action) {
    case 'launch': {
      const app = state.appsById.get(t.id);
      if (app) launchApp(app, t.el, source);
      break;
    }
    case 'page': {
      turnPage(t.dir);
      break;
    }
    case 'tab': {
      setLibTab(t.tab);
      break;
    }
    case 'open-library': {
      openLibrary(t.tab || 'apps');
      break;
    }
    case 'open-settings': {
      if (state.mode === 'settings') closeOverlay(); else openSettings();
      break;
    }
    case 'home': {
      closeOverlay();
      break;
    }
    case 'rescan': {
      rescanApps(t.el);
      break;
    }
    case 'fav-reset': {
      resetFavorites();
      break;
    }
    case 'win-focus': {
      focusWindow(t.hwnd);
      break;
    }
    case 'quit-app': {
      quitApp();
      break;
    }
    case 'minimize-app': {
      if (window.jarvisShell && typeof window.jarvisShell.minimize === 'function') window.jarvisShell.minimize();
      break;
    }
    case 'open-workspace': {
      toggleWorkspace();
      break;
    }
    case 'ws-tab': {
      activateTab(t.id);
      break;
    }
    case 'ws-close': {
      closeTab(t.id);
      break;
    }
    case 'ws-newtab': {
      openNewTabBox();
      break;
    }
    case 'ws-newtabclose': {
      closeNewTabBox();
      break;
    }
    case 'ws-newtabgo': {
      openNewTabFromInput();
      break;
    }
    case 'ws-openurl': {
      openWebTab(t.url, t.label || '');
      break;
    }
    case 'ws-focus': {
      const tabF = activeTab();
      if (tabF && tabF.type === 'app') focusAppTab(tabF);
      break;
    }
    case 'ws-min': {
      const tabM = activeTab();
      if (tabM && tabM.type === 'app' && tabM.hwnd) {
        postJson('/api/window', { action: 'minimize', hwnd: String(tabM.hwnd) }).catch(() => {});
        sfx.tick();
        setTimeout(() => refreshWindows(), 500);
      }
      break;
    }
    case 'ws-kill': {
      const tabK = activeTab();
      if (tabK && tabK.type === 'app') {
        const hwndK = tabK.hwnd;
        tabK.dead = true;
        tabK.hwnd = '';
        sfx.close();
        if (state.mode === 'workspace') renderWorkspace();
        if (hwndK) {
          postJson('/api/window', { action: 'close', hwnd: String(hwndK) }).catch(() => {});
          setTimeout(() => refreshWindows(), 600);
        }
      }
      break;
    }
    case 'ws-relaunch': {
      const tabR = activeTab();
      if (tabR && tabR.type === 'app') relaunchAppTab(tabR);
      break;
    }
    default:
      break;
  }
}

function quitApp() {
  if (state.quitting) return;
  state.quitting = true;
  hideIsland();
  sfx.close();
  postJson('/api/quit', {}).catch(() => {});
  setTimeout(() => { try { window.close(); } catch { /* ignore */ } }, 200);
}

// ------------------------------------------------------------ launch animation

function launchApp(app, el, source) {
  const now = performance.now();
  if (state.launching || now < state.cooldownUntil) return;
  if (!el) return;

  // already open and alive as a tab -> just jump to it (like clicking its browser tab)
  const existing = findAppTab(app.id);
  if (existing && existing.hwnd && !existing.dead) {
    state.activeTabId = existing.id;
    sfx.tick();
    if (state.mode !== 'workspace') openWorkspace(); else renderWorkspace();
    return;
  }

  state.launching = true;
  const rect = el.getBoundingClientRect();
  const st = styleOf(app);
  clearHover();
  sfx.launch();

  const cx = innerWidth / 2;
  const cy = innerHeight / 2;

  // flying clone
  const fly = document.createElement('div');
  fly.className = 'fly' + (st.pad && !st.letter ? ' pad' : '');
  fly.style.left = rect.left + 'px';
  fly.style.top = rect.top + 'px';
  fly.style.width = rect.width + 'px';
  fly.style.height = rect.height + 'px';
  fly.style.background = st.bg;
  fly.innerHTML = !st.letter && app.icon
    ? `<img src="${esc(app.icon)}" alt="">`
    : `<span class="tile-letter">${esc((app.name || '?').trim().charAt(0).toUpperCase())}</span>`;
  els.launchLayer.appendChild(fly);

  // hide the original while the clone is flying
  const original = el.classList.contains('tile') ? el : el.querySelector('.tile');
  if (original) original.classList.add('lifting');

  const dx = cx - (rect.left + rect.width / 2);
  const dy = cy - (rect.top + rect.height / 2);
  const big = Math.min(innerWidth, innerHeight) * 0.38;
  const k = Math.max(2.0, big / Math.max(1, rect.width));

  const anim = fly.animate(
    [
      { transform: 'translate(0px, 0px) scale(1)', opacity: 1, offset: 0 },
      { transform: 'translate(0px, 0px) scale(1.2)', opacity: 1, offset: 0.14 },
      { transform: `translate(${dx}px, ${dy}px) scale(${k})`, opacity: 1, offset: 0.6 },
      { transform: `translate(${dx}px, ${dy}px) scale(${k * 1.22})`, opacity: 0, offset: 1 },
    ],
    { duration: 940, easing: 'cubic-bezier(.22,.82,.22,1)', fill: 'forwards' }
  );

  const endFly = () => {
    fly.remove();
    if (original) original.classList.remove('lifting');
  };
  anim.onfinish = endFly;
  setTimeout(endFly, 1150);

  // ripple + flash + burst
  spawnRipple(rect.left + rect.width / 2, rect.top + rect.height / 2, 0.7);
  els.flash.animate(
    [{ opacity: 0 }, { opacity: 0.85, offset: 0.42 }, { opacity: 0 }],
    { duration: 760, delay: 480, easing: 'ease-out' }
  );
  setTimeout(() => {
    spawnBurst(cx, cy, 38);
    spawnRipple(cx, cy, 1.6);
  }, 520);

  // the app becomes a TAB in the "Прозорци" workspace (kept running, switchable with one click)
  let tab = existing;
  if (!tab) {
    tab = { id: newTabId(), type: 'app', appId: app.id, title: app.name, icon: app.icon, hwnd: '', dead: false, starting: true };
    state.tabs.push(tab);
  } else {
    tab.starting = true;
    tab.dead = false;
    tab.hwnd = '';
  }
  state.activeTabId = tab.id;
  saveTabs();

  // notification (dynamic island)
  const q = quipFor(app);
  setTimeout(() => {
    showIsland({
      title: q.title,
      msg: q.msg,
      icon: st.letter ? '' : app.icon,
      pad: !!st.pad && !st.letter,
      bg: st.bg,
      letter: (app.name || '?').trim().charAt(0).toUpperCase(),
      dur: 4200,
    });
  }, 340);

  // open the tabbed workspace inside the camera while the icon is flying
  setTimeout(() => {
    if (state.mode !== 'workspace') openWorkspace();
    else renderWorkspace();
  }, 430);

  // real launch: the app keeps running behind the launcher; its live window is shown inside the tab
  postJson('/api/launch', { id: app.id, embed: true })
    .then((res) => {
      tab = findAppTab(app.id) || tab;
      tab.starting = false;
      if (res && res.hwnd) {
        tab.hwnd = String(res.hwnd);
        tab.dead = false;
      } else {
        tab.hwnd = '';
        tab.dead = true;
      }
      if (state.mode === 'workspace' && activeTab() && activeTab().id === tab.id) renderWorkspace();
      setTimeout(() => refreshWindows(), 250);
    })
    .catch((err) => {
      const cur = findAppTab(app.id);
      if (cur) { cur.starting = false; cur.dead = true; cur.hwnd = ''; }
      sfx.error();
      if (state.mode === 'workspace') renderWorkspace();
      showIsland({
        title: 'Грешка',
        msg: `Не успях да стартирам ${app.name}: ${err.message || err}`,
        icon: st.letter ? '' : app.icon,
        pad: !!st.pad && !st.letter,
        bg: st.bg,
        error: true,
        dur: 4600,
      });
    });

  setTimeout(() => {
    state.launching = false;
    state.cooldownUntil = performance.now() + 450;
    setTimeout(() => refreshWindows(), 900);
    setTimeout(() => refreshWindows(), 2600);
  }, 1000);
}

// ------------------------------------------------------------ home

function renderHome() {
  const favs = state.favorites.map((id) => state.appsById.get(id)).filter(Boolean);
  const leftEl = els.homeLeft;
  const rightEl = els.homeRight;
  kbClear();
  leftEl.innerHTML = '';
  rightEl.innerHTML = '';
  if (!favs.length) {
    leftEl.innerHTML =
      '<div class="home-empty"><b>Няма любими програми</b><span>Отвори „Всички“ (или натисни <kbd>A</kbd>) и натисни ★ върху икона, за да я покажеш тук.</span></div>';
    return;
  }
  const n = favs.length;
  const leftN = Math.min(5, Math.ceil(n / 2));
  const left = favs.slice(0, leftN);
  const right = favs.slice(leftN);

  const W = innerWidth;
  const H = innerHeight;
  const cx = W / 2;
  const cy = H / 2;
  const R = Math.min(0.41 * W, 0.72 * H);
  const tile = Math.min(110, Math.max(62, 0.056 * W));
  const margin = tile / 2 + 8;

  const place = (apps, side) => {
    const count = apps.length;
    return apps
      .map((app, i) => {
        const angleDeg = side === 'left'
          ? 180 + ((count - 1) / 2 - i) * 15
          : -((count - 1) / 2) * 15 + i * 15;
        const rad = (angleDeg * Math.PI) / 180;
        let x = cx + R * Math.cos(rad);
        let y = cy + R * Math.sin(rad);
        x = clamp(x, margin, W - margin);
        y = clamp(y, margin + 26, H - margin - 34);
        const delay = i * 55 + (side === 'right' ? 40 : 0);
        return `<div class="home-slot" style="left:${x.toFixed(1)}px; top:${y.toFixed(1)}px; --delay:${delay}ms">${tileButtonHTML(app)}</div>`;
      })
      .join('');
  };

  leftEl.innerHTML = place(left, 'left');
  rightEl.innerHTML = place(right, 'right');
  updateRunningDots();
  requestAnimationFrame(refreshTargets);
}

// ------------------------------------------------------------ library

function visibleApps() {
  if (!UI_MOUSE) return state.apps;
  const q = state.search.trim().toLowerCase();
  if (!q) return state.apps;
  const parts = q.split(/\s+/);
  return state.apps.filter((a) => {
    const hay = (a.name + ' ' + (a.exe || '')).toLowerCase();
    return parts.every((p) => hay.includes(p));
  });
}
function itemCount(tab) {
  return tab === 'apps' ? visibleApps().length : state.windows.length;
}
function pageSizeFor(tab) {
  return tab === 'apps' ? APPS_PER_PAGE : WINS_PER_PAGE;
}
function pageCount(tab) {
  return Math.max(1, Math.ceil(itemCount(tab) / pageSizeFor(tab)));
}
function getPage(tab) {
  return tab === 'apps' ? state.libPage : state.winPage;
}
function setPage(tab, p) {
  if (tab === 'apps') state.libPage = p;
  else state.winPage = p;
}
function clampPages() {
  state.libPage = clamp(state.libPage, 0, pageCount('apps') - 1);
  state.winPage = clamp(state.winPage, 0, pageCount('windows') - 1);
}

function renderLibrary() {
  clampPages();
  clearHover();
  kbClear();
  const tab = state.libTab;
  document.querySelectorAll('#library .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  const appsList = visibleApps();
  const searching = UI_MOUSE && tab === 'apps' && state.search.trim().length > 0;
  els.tabAppsCount.textContent = UI_MOUSE && state.search.trim() ? `${appsList.length}/${state.apps.length}` : String(state.apps.length);
  els.tabWinCount.textContent = String(state.windows.length);
  if (els.libSearch) {
    if (document.activeElement !== els.libSearch && els.libSearch.value !== state.search) els.libSearch.value = state.search;
    if (els.libSearchClear) els.libSearchClear.classList.toggle('show', !!state.search);
    const sw = els.libSearch.closest('.lib-search');
    if (sw) sw.classList.toggle('hidden', tab !== 'apps');
  }

  const grid = els.libGrid;
  const winList = els.winList;
  const empty = els.emptyState;
  const total = itemCount(tab);
  const per = pageSizeFor(tab);
  const page = getPage(tab);
  const pages = pageCount(tab);
  const isApps = tab === 'apps';

  grid.classList.toggle('hidden', !isApps || total === 0);
  winList.classList.toggle('hidden', isApps || total === 0);
  empty.classList.toggle('hidden', total > 0);

  if (total === 0) {
    if (isApps) {
      empty.innerHTML = searching
        ? '<div><b>Няма намерени програми</b>Промени текста за търсене или го изчисти с ✕.</div>'
        : '<div><b>Няма намерени програми</b>Натисни „Обнови“ или „Пресканирай“ от настройките, за да сканирам отново.</div>';
    } else if (!state.windowsLoaded) {
      empty.innerHTML = '<div><b>Зареждам прозорците...</b>Един момент.</div>';
    } else {
      empty.innerHTML = '<div><b>Няма отворени прозорци</b>Отвори програма от началния екран и се върни тук.</div>';
    }
  }

  if (isApps && total > 0) {
    const slice = appsList.slice(page * per, page * per + per);
    const favSet = new Set(state.favorites);
    grid.innerHTML = slice
      .map((app, i) => {
        const fav = favSet.has(app.id);
        const name = esc(app.name);
        return (
          `<div class="hit lib-item" data-hit data-action="launch" data-id="${esc(app.id)}" style="--delay:${i * 18}ms" role="button" tabindex="0" aria-label="${name}">` +
          `<div class="tile-wrap">${tileHTML(app)}` +
          `<button class="star${fav ? ' on' : ''}" data-id="${esc(app.id)}" title="${fav ? 'Махни от любими' : 'Добави в любими'}" aria-label="Любими" tabindex="-1">★</button>` +
          `</div>` +
          `<div class="tile-name">${name}</div>` +
          `</div>`
        );
      })
      .join('');
  } else if (!isApps && total > 0) {
    const slice = state.windows.slice(page * per, page * per + per);
    winList.innerHTML = slice
      .map((w, i) => {
        const icon = w.icon
          ? `<span class="tile pad" style="background:#fff"><img src="${esc(w.icon)}" alt="" draggable="false"></span>`
          : `<span class="tile" style="background:${FALLBACK_BG}"><span class="tile-letter">${esc((w.title || '?').trim().charAt(0).toUpperCase())}</span></span>`;
        return (
          `<div class="hit win-card" data-hit data-action="win-focus" data-hwnd="${esc(w.hwnd)}" style="--delay:${i * 26}ms" role="button" tabindex="0" aria-label="${esc(w.title)}">` +
          icon +
          `<div class="win-meta"><div class="win-title">${esc(w.title)}</div>` +
          `<div class="win-sub">${esc(prettyExe(w.exe) || 'Windows приложение')}${w.minimized ? ' · минимизиран' : ''}</div></div>` +
          `<div class="win-actions">` +
          `<button class="win-act" data-act="minimize" title="Минимизирай" aria-label="Минимизирай">–</button>` +
          `<button class="win-act close" data-act="close" title="Затвори" aria-label="Затвори">✕</button>` +
          `</div></div>`
        );
      })
      .join('');
  } else {
    grid.innerHTML = '';
    winList.innerHTML = '';
  }

  updateRunningDots();

  // pager
  const canPrev = page > 0;
  const canNext = page < pages - 1;
  els.pagerPrev.classList.toggle('disabled', !canPrev);
  els.pagerNext.classList.toggle('disabled', !canNext);
  els.pagerDots.innerHTML = Array.from({ length: pages }, (_, i) => `<i class="pdot${i === page ? ' on' : ''}"></i>`).join('');
  if (UI_MOUSE) {
    els.libTip.textContent = isApps
      ? 'Клик или Enter = отвори • ↑↓←→ = избор • пиши за търсене • Esc = назад'
      : 'Клик или Enter = фокус на прозореца • ↑↓←→ = избор • Esc = назад';
  } else {
    els.libTip.textContent = isApps
      ? 'Щипни икона, за да я отвориш • Длан наляво/надясно = смяна на страница • Юмрук = назад'
      : 'Щипни прозорец, за да го фокусирам • Длан наляво/надясно = страница • Юмрук = назад';
  }

  // keyboard mode: while filtering, the first match is pre-selected (Enter opens it right away)
  if (searching && isApps) {
    const first = grid.querySelector('.lib-item');
    if (first) kbHighlight(first, false);
  }

  requestAnimationFrame(refreshTargets);
  setTimeout(refreshTargets, 430);
}

function setLibTab(tab, opts = {}) {
  if (tab === 'windows') { openWorkspace(); return; }
  if (tab !== 'apps') return;
  if (state.libTab === tab && !opts.force) return;
  state.libTab = tab;
  if (opts.reset) setPage(tab, 0);
  sfx.tick();
  updateDock();
  renderLibrary();
}

function turnPage(dir) {
  const tab = state.libTab;
  const pages = pageCount(tab);
  const cur = getPage(tab);
  const next = clamp(cur + dir, 0, pages - 1);
  if (next === cur) return;
  setPage(tab, next);
  sfx.page();
  renderLibrary();
}

// ------------------------------------------------------------ keyboard navigation (mouse + keyboard edition)

function kbClear() {
  if (state.kbEl && state.kbEl.classList) state.kbEl.classList.remove('kbfocus');
  state.kbEl = null;
}

function kbHighlight(el, blurSearch = true) {
  if (state.kbEl && state.kbEl !== el && state.kbEl.classList) state.kbEl.classList.remove('kbfocus');
  state.kbEl = el || null;
  if (!el) return;
  el.classList.add('kbfocus');
  if (blurSearch && els.libSearch && document.activeElement === els.libSearch) els.libSearch.blur();
}

function kbItems() {
  if (state.mode === 'library') {
    return state.libTab === 'apps'
      ? [...document.querySelectorAll('#libGrid .lib-item')]
      : [...document.querySelectorAll('#winList .win-card')];
  }
  if (state.mode === 'home') return [...document.querySelectorAll('#home .tile.hit')];
  return [];
}

function kbActive(el) {
  if (el && typeof el.click === 'function') el.click();
}

function kbMoveGrid(list, cols, dir) {
  if (!list.length) { kbClear(); return; }
  const idx = list.indexOf(state.kbEl);
  if (idx < 0) {
    kbHighlight(dir === 'left' || dir === 'up' ? list[list.length - 1] : list[0]);
    return;
  }
  let next = idx;
  if (dir === 'left') { if (idx % cols !== 0) next = idx - 1; }
  else if (dir === 'right') { if (idx % cols !== cols - 1 && idx + 1 < list.length) next = idx + 1; }
  else if (dir === 'up') { if (idx - cols >= 0) next = idx - cols; }
  else if (dir === 'down') { if (idx + cols < list.length) next = idx + cols; }
  kbHighlight(list[next]);
}

function kbMoveHome(dir) {
  const list = kbItems();
  if (!list.length) { kbClear(); return; }
  if (!state.kbEl || !list.includes(state.kbEl)) { kbHighlight(list[0], false); return; }
  const r0 = state.kbEl.getBoundingClientRect();
  const x0 = r0.left + r0.width / 2;
  const y0 = r0.top + r0.height / 2;
  const vx = dir === 'left' ? -1 : dir === 'right' ? 1 : 0;
  const vy = dir === 'up' ? -1 : dir === 'down' ? 1 : 0;
  let best = null;
  let bestScore = Infinity;
  for (const el of list) {
    if (el === state.kbEl) continue;
    const r = el.getBoundingClientRect();
    const dx = r.left + r.width / 2 - x0;
    const dy = r.top + r.height / 2 - y0;
    const dot = dx * vx + dy * vy;
    if (dot < 10) continue;
    const perp = Math.abs(dx * vy - dy * vx);
    const score = dot + perp * 2.2;
    if (score < bestScore) { bestScore = score; best = el; }
  }
  if (best) kbHighlight(best, false);
}

function setSearch(v, keepFocus) {
  state.search = v;
  state.libPage = 0;
  renderLibrary();
  if (keepFocus && els.libSearch) {
    try { els.libSearch.focus({ preventScroll: true }); } catch { /* ignore */ }
    const n = state.search.length;
    try { els.libSearch.setSelectionRange(n, n); } catch { /* ignore */ }
  }
}

function kbTypeChar(ch) {
  if (state.mode !== 'library' || state.libTab !== 'apps' || !els.libSearch) return;
  els.libSearch.focus({ preventScroll: true });
  setSearch(state.search + ch, true);
}

// ------------------------------------------------------------ "Прозорци" workspace (browser-like tabs inside the camera)

const NEWS_SITES = [
  { title: 'Google Новини', url: 'https://news.google.com/?hl=bg&gl=BG&ceid=BG:bg', letter: 'G', color: '#1a73e8' },
  { title: 'BBC News', url: 'https://www.bbc.com/news', letter: 'B', color: '#b80000' },
  { title: 'Нова', url: 'https://nova.bg', letter: 'Н', color: '#e2001a' },
  { title: 'Дневник', url: 'https://www.dnevnik.bg', letter: 'Д', color: '#0a5db8' },
  { title: 'Сега', url: 'https://www.segabg.com', letter: 'С', color: '#c8321e' },
  { title: 'YouTube', url: 'https://www.youtube.com', letter: '▶', color: '#ff0033' },
  { title: 'Google', url: 'https://www.google.com', letter: 'G', color: '#34a853' },
  { title: 'Wikipedia', url: 'https://bg.wikipedia.org', letter: 'W', color: '#333333' },
];
const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const webviews = new Map(); // tabId -> { wrap, wv }

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}
function colorFor(str) {
  let h = 0;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  const palette = ['#2f6fed', '#0a8f6a', '#c2410c', '#7c3aed', '#be123c', '#0e7490', '#4d7c0f', '#b45309', '#4338ca', '#9d174d'];
  return palette[h % palette.length];
}
function normUrl(url) {
  let u = String(url || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  try { return new URL(u).href; } catch { return ''; }
}
function newTabId() {
  return 't' + (state.tabSeq++) + '_' + Date.now().toString(36);
}
function activeTab() {
  return state.tabs.find((t) => t.id === state.activeTabId) || null;
}
function findAppTab(appId) {
  return state.tabs.find((t) => t.type === 'app' && t.appId === appId) || null;
}
function findWebTab(url) {
  const u = normUrl(url);
  return state.tabs.find((t) => t.type === 'web' && normUrl(t.url) === u) || null;
}

function restoreTabs(raw) {
  state.tabs = [];
  state.tabSeq = 1;
  for (const t of Array.isArray(raw) ? raw : []) {
    if (!t || (t.type !== 'web' && t.type !== 'app')) continue;
    if (t.type === 'app') {
      const app = state.appsById.get(t.appId);
      if (!app) continue;
      state.tabs.push({ id: newTabId(), type: 'app', appId: app.id, title: app.name, icon: app.icon, hwnd: '', dead: false, starting: true });
    } else if (t.type === 'web' && /^https?:\/\//i.test(t.url || '')) {
      state.tabs.push({ id: newTabId(), type: 'web', title: String(t.title || hostOf(t.url) || 'Нов таб').slice(0, 160), url: t.url, loading: true });
    }
    if (state.tabs.length >= 20) break;
  }
  state.activeTabId = state.tabs.length ? state.tabs[state.tabs.length - 1].id : null;
}

function tabsSnapshot() {
  return state.tabs.map((t) => (t.type === 'app'
    ? { type: 'app', title: t.title, appId: t.appId }
    : { type: 'web', title: t.title, url: t.url }));
}
let saveTabsTimer = 0;
function saveTabs() {
  clearTimeout(saveTabsTimer);
  saveTabsTimer = setTimeout(() => {
    postJson('/api/config', { tabs: tabsSnapshot() }).catch(() => {});
  }, 450);
}

function tabFavHTML(tab, cls) {
  if (tab.type === 'app') {
    const app = state.appsById.get(tab.appId);
    const st = app ? styleOf(app) : null;
    if (app && app.icon && st && !st.letter) {
      return `<span class="${cls}${st.dark ? ' dark' : ''}"><img src="${esc(app.icon)}" alt=""></span>`;
    }
    const ch = esc(((app && app.name) || tab.title || '?').trim().charAt(0).toUpperCase());
    return `<span class="${cls} dark">${ch}</span>`;
  }
  const host = hostOf(tab.url || '');
  const letter = esc((host.replace(/^www\./, '').charAt(0) || 'W').toUpperCase());
  return `<span class="${cls}" style="background:${colorFor(host)};color:#fff">${letter}</span>`;
}

function tabTabHTML(t, active) {
  return `<button class="ws-tab hit${active ? ' active' : ''}" data-action="ws-tab" data-id="${esc(t.id)}" data-label="${esc(t.type === 'app' ? 'Към таба: ' + t.title : t.title)}" role="tab" aria-selected="${active ? 'true' : 'false'}" title="${esc(t.title)}">` +
    tabFavHTML(t, 'ws-fav') +
    `<span class="ws-tab-title">${esc(t.title || 'Таб')}</span>` +
    `<span class="ws-tab-x hit" data-action="ws-close" data-id="${esc(t.id)}" data-label="Затвори таба" role="button" aria-label="Затвори таба">✕</span>` +
    `</button>`;
}

function tabCardHTML(t, active) {
  const isApp = t.type === 'app';
  const alive = isApp && !!t.hwnd && !t.dead;
  const sub = isApp
    ? (t.starting ? 'стартира…' : alive ? 'програма · работи' : 'не работи · клик за отваряне')
    : (t.loading ? 'зарежда…' : hostOf(t.url) || 'уеб таб');
  const deadCls = isApp && !alive && !t.starting ? ' dead' : '';
  return `<div class="ws-card hit${active ? ' active' : ''}" data-action="ws-tab" data-id="${esc(t.id)}" data-label="${esc(t.title || 'Таб')}" role="button" tabindex="0">` +
    tabFavHTML(t, 'ws-card-ico') +
    `<div class="ws-card-meta"><div class="ws-card-title">${esc(t.title || 'Таб')}</div><div class="ws-card-sub${deadCls}">${esc(sub)}</div></div>` +
    `<span class="ws-card-x hit" data-action="ws-close" data-id="${esc(t.id)}" data-label="Затвори таба" role="button" aria-label="Затвори таба">✕</span>` +
    `</div>`;
}

function buildChips() {
  const html = NEWS_SITES.map((s) => `<button class="ws-chip hit" data-action="ws-openurl" data-url="${esc(s.url)}" data-title="${esc(s.title)}" data-label="${esc(s.title)}"><span class="cico" style="background:${s.color}">${esc(s.letter)}</span><span>${esc(s.title)}</span></button>`).join('');
  for (const id of ['wsChips', 'wsEmptyChips', 'wsNewTabChips']) {
    const el = els[id];
    if (el) el.innerHTML = html;
  }
}

function ensureWebview(tab) {
  if (!tab || tab.type !== 'web') return null;
  if (webviews.has(tab.id)) return webviews.get(tab.id);
  if (!els.wsWebviews) return null;
  const wrap = document.createElement('div');
  wrap.className = 'wv-wrap';
  wrap.dataset.tabid = tab.id;
  const wv = document.createElement('webview');
  wv.setAttribute('src', tab.url);
  wv.setAttribute('partition', 'persist:jarvis-web');
  wv.setAttribute('useragent', WEB_UA);
  wv.setAttribute('webpreferences', 'contextIsolation=yes, nodeIntegration=no');
  let titleTimer = 0;
  wv.addEventListener('page-title-updated', (e) => {
    const t = e && e.title ? String(e.title) : '';
    if (!t) return;
    tab.title = t.slice(0, 160);
    clearTimeout(titleTimer);
    titleTimer = setTimeout(() => {
      if (state.mode === 'workspace') renderWorkspace();
      saveTabs();
    }, 180);
  });
  wv.addEventListener('did-start-loading', () => {
    tab.loading = true;
    if (state.mode === 'workspace' && activeTab() && activeTab().id === tab.id) updateCaption(tab);
  });
  wv.addEventListener('did-stop-loading', () => {
    tab.loading = false;
    if (state.mode === 'workspace' && activeTab() && activeTab().id === tab.id) renderWorkspace();
  });
  wv.addEventListener('did-navigate', (e) => {
    if (e && e.url) {
      tab.url = e.url;
      saveTabs();
      if (state.mode === 'workspace' && activeTab() && activeTab().id === tab.id) renderWorkspace();
    }
  });
  wv.addEventListener('did-fail-load', (e) => {
    if (e && e.errorCode !== -3) {
      tab.loading = false;
      if (state.mode === 'workspace' && activeTab() && activeTab().id === tab.id) updateCaption(tab);
    }
  });
  wrap.appendChild(wv);
  els.wsWebviews.appendChild(wrap);
  const ref = { wrap, wv };
  webviews.set(tab.id, ref);
  return ref;
}

function destroyWebview(id) {
  const ref = webviews.get(id);
  if (!ref) return;
  try { ref.wrap.remove(); } catch { /* ignore */ }
  webviews.delete(id);
}

function syncWebviewVisibility(act) {
  for (const [id, ref] of webviews) {
    ref.wrap.classList.toggle('active', !!(act && act.type === 'web' && act.id === id));
  }
}

function tabAlive(tab) {
  return !!(tab && tab.type === 'app' && tab.hwnd && !tab.dead);
}

function updateCaption(act) {
  if (!els.wsSubMeta || !els.wsSubText) return;
  if (!act) {
    els.wsSubMeta.textContent = 'JARVIS OS / ПРОЗОРЦИ';
    els.wsSubText.textContent = 'Отвори новина, сайт или програма — всичко остава като таб и работи, докато сменяш.';
    return;
  }
  const idx = state.tabs.findIndex((t) => t.id === act.id) + 1;
  if (act.type === 'web') {
    els.wsSubMeta.textContent = `ТАБ ${String(idx).padStart(2, '0')} / ${hostOf(act.url).toUpperCase()} / УЕБ ТАБ`;
    els.wsSubText.textContent = `${act.title || hostOf(act.url)}${act.loading ? ' — зарежда…' : ''}`;
  } else {
    els.wsSubMeta.textContent = `ТАБ ${String(idx).padStart(2, '0')} / ${String(act.title || '').toUpperCase()} / ПРОГРАМА`;
    if (act.starting) els.wsSubText.textContent = `„${act.title}“ стартира…`;
    else if (tabAlive(act)) els.wsSubText.textContent = `„${act.title}“ работи в таб. Клик върху прозореца го отваря отпред — или просто смени таба.`;
    else els.wsSubText.textContent = `„${act.title}“ не работи. Натисни „Стартирай отново“ и ще продължи в същия таб.`;
  }
}

function updatePreviewHeaderAndState(tab) {
  const app = state.appsById.get(tab.appId);
  const alive = tabAlive(tab);
  if (els.wsPreviewIcon) els.wsPreviewIcon.innerHTML = tabFavHTML(tab, 'ws-fav');
  if (els.wsPreviewTitle) els.wsPreviewTitle.textContent = tab.title || (app && app.name) || 'Програма';
  if (els.wsPreviewSub) {
    els.wsPreviewSub.textContent = tab.starting ? 'стартира…' : alive ? 'работи в таб · клик върху прозореца го отваря' : 'не работи в момента';
  }
  if (els.wsThumbFallback) {
    const st = app ? styleOf(app) : null;
    const iconHtml = app && app.icon && st && !st.letter ? `<img src="${esc(app.icon)}" alt="">` : '';
    let text = 'Живият изглед на прозореца се показва тук';
    if (tab.starting) text = 'Стартирам програмата…';
    else if (!alive) text = 'Прозорецът не работи';
    els.wsThumbFallback.innerHTML = `${iconHtml}<span>${esc(text)}</span>`;
  }
  const showMsg = !alive && !tab.starting;
  if (els.wsPreviewMsg) els.wsPreviewMsg.classList.toggle('hidden', !showMsg);
  if (showMsg && els.wsPreviewMsgText) {
    els.wsPreviewMsgText.textContent = `„${tab.title}“ не работи в момента. Стартирай я отново — ще продължи в същия таб.`;
  }
  if (els.wsThumbHit) els.wsThumbHit.classList.toggle('hidden', !alive);
  if (els.wsRelaunch) els.wsRelaunch.classList.toggle('hidden', !!tab.starting);
  if (els.wsPreview) els.wsPreview.classList.toggle('no-live', !alive);
}

function renderWorkspace() {
  if (!els.workspace) return;
  if (state.mode !== 'workspace') { clearThumb(); return; }
  if (!state.tabs.length) state.activeTabId = null;
  let act = activeTab();
  if (!act && state.tabs.length) { act = state.tabs[0]; state.activeTabId = act.id; }

  if (els.wsTopline) els.wsTopline.textContent = act ? `JARVIS / ПРОЗОРЦИ / ${String(act.title || '').toUpperCase()}` : 'JARVIS / ПРОЗОРЦИ';

  if (els.wsTabs) {
    els.wsTabs.innerHTML = state.tabs.map((t) => tabTabHTML(t, !!act && t.id === act.id)).join('') +
      '<button class="ws-newtab hit" data-action="ws-newtab" data-label="Нов таб" aria-label="Нов таб" title="Нов таб">+</button>';
  }
  if (els.wsCount) els.wsCount.textContent = state.tabs.length ? String(state.tabs.length) : '';
  if (els.wsTabList) {
    els.wsTabList.innerHTML = state.tabs.length
      ? state.tabs.map((t) => tabCardHTML(t, !!act && t.id === act.id)).join('')
      : '<div class="ws-tablist-empty">Още няма отворени табове. Натисни „+“ или избери новина отдолу.</div>';
  }

  const empty = state.tabs.length === 0;
  if (els.wsEmpty) els.wsEmpty.classList.toggle('hidden', !empty);
  const isApp = !!act && act.type === 'app';
  if (els.wsPreview) els.wsPreview.classList.toggle('hidden', !isApp);
  if (!empty && act && act.type === 'web') ensureWebview(act);
  syncWebviewVisibility(act);
  if (isApp) updatePreviewHeaderAndState(act);
  updateCaption(act);

  if (isApp) scheduleThumbSoon(); else clearThumb();
  requestAnimationFrame(refreshTargets);
  setTimeout(refreshTargets, 280);
}

function activateTab(id) {
  if (!state.tabs.some((t) => t.id === id)) return;
  if (state.mode !== 'workspace') { state.activeTabId = id; openWorkspace(); return; }
  state.activeTabId = id;
  closeNewTabBox();
  sfx.tick();
  renderWorkspace();
}

function closeTab(id) {
  const idx = state.tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  destroyWebview(id);
  const wasActive = state.activeTabId === id;
  state.tabs.splice(idx, 1);
  if (wasActive) state.activeTabId = state.tabs.length ? state.tabs[Math.max(0, idx - 1)].id : null;
  sfx.close();
  saveTabs();
  if (state.mode === 'workspace') renderWorkspace();
}

function switchTabBy(dir) {
  if (!state.tabs.length) return;
  const idx = state.tabs.findIndex((t) => t.id === state.activeTabId);
  const next = (idx + dir + state.tabs.length) % state.tabs.length;
  activateTab(state.tabs[next].id);
}

function openWebTab(url, title) {
  const clean = normUrl(url);
  if (!/^https?:\/\//i.test(clean)) return;
  const existing = findWebTab(clean);
  if (existing) { activateTab(existing.id); return; }
  if (state.tabs.length >= 20) {
    showIsland({ title: 'Прозорци', msg: 'Достигнат е максимумът от 20 таба. Затвори някой таб.', error: true, dur: 3200 });
    return;
  }
  const tab = { id: newTabId(), type: 'web', title: String(title || hostOf(clean) || 'Нов таб').slice(0, 160), url: clean, loading: true };
  state.tabs.push(tab);
  state.activeTabId = tab.id;
  closeNewTabBox();
  saveTabs();
  sfx.page();
  if (state.mode !== 'workspace') openWorkspace(); else renderWorkspace();
}

function openNewTabBox() {
  state.wsNewTabOpen = true;
  if (els.wsNewTabBox) els.wsNewTabBox.classList.remove('hidden');
  if (els.newTabInput) {
    els.newTabInput.value = '';
    setTimeout(() => { try { els.newTabInput.focus({ preventScroll: true }); } catch { /* ignore */ } }, 40);
  }
  sfx.tick();
  setTimeout(refreshTargets, 60);
}

function closeNewTabBox() {
  if (!state.wsNewTabOpen) return;
  state.wsNewTabOpen = false;
  if (els.wsNewTabBox) els.wsNewTabBox.classList.add('hidden');
  if (els.newTabInput) els.newTabInput.blur();
  setTimeout(refreshTargets, 60);
}

function openNewTabFromInput() {
  const inp = els.newTabInput;
  if (!inp) return;
  const raw = String(inp.value || '').trim();
  if (!raw) return;
  const looksUrl = /^https?:\/\//i.test(raw) || (/^[\w-]+(\.[\w-]+)+(\/[^\s]*)?$/i.test(raw) && !/\s/.test(raw));
  let url = '';
  let title = '';
  if (looksUrl) {
    url = normUrl(raw);
    title = hostOf(url);
  } else {
    url = 'https://www.google.com/search?q=' + encodeURIComponent(raw) + '&hl=bg';
    title = raw;
  }
  inp.value = '';
  openWebTab(url, title);
}

async function focusAppTab(tab) {
  if (!tab || tab.type !== 'app') return;
  if (!tabAlive(tab)) { relaunchAppTab(tab); return; }
  try {
    await postJson('/api/window', { action: 'focus', hwnd: String(tab.hwnd) });
    sfx.select();
    showIsland({ title: tab.title, msg: 'Отворих прозореца отпред. Върни се с Alt+Tab или от лентата на Windows.', dur: 2600 });
  } catch {
    sfx.error();
  }
}

async function relaunchAppTab(tab) {
  if (!tab || tab.type !== 'app' || state.launching) return;
  const app = state.appsById.get(tab.appId);
  if (!app) return;
  tab.starting = true;
  tab.dead = false;
  tab.hwnd = '';
  if (state.mode === 'workspace') renderWorkspace();
  sfx.launch();
  try {
    const res = await postJson('/api/launch', { id: app.id, embed: true });
    tab.starting = false;
    if (res && res.hwnd) {
      tab.hwnd = String(res.hwnd);
      tab.dead = false;
    } else {
      tab.hwnd = '';
      tab.dead = true;
    }
    if (state.mode === 'workspace' && activeTab() && activeTab().id === tab.id) renderWorkspace();
    setTimeout(() => refreshWindows(), 300);
    setTimeout(() => refreshWindows(), 1600);
  } catch (e) {
    tab.starting = false;
    tab.dead = true;
    sfx.error();
    showIsland({ title: 'Грешка', msg: `Не успях да стартирам ${app.name}: ${e.message || e}`, error: true, dur: 3600 });
    if (state.mode === 'workspace') renderWorkspace();
  }
}

function syncTabsWithWindows() {
  let changed = false;
  const wins = state.windows || [];
  const used = new Set();
  for (const t of state.tabs) {
    if (t.type !== 'app') continue;
    const app = state.appsById.get(t.appId);
    let w = t.hwnd ? wins.find((x) => String(x.hwnd) === String(t.hwnd)) : null;
    if (!w && app) {
      const base = String(app.exe || '').replace(/\.exe$/i, '').toLowerCase();
      if (base) {
        w = wins.find((x) => String(x.exe || '').toLowerCase() === base && !used.has(String(x.hwnd))) || null;
      } else {
        const nm = String(app.name || '').toLowerCase();
        w = wins.find((x) => {
          const title = String(x.title || '').toLowerCase();
          return String(x.exe || '') === '' && title.length > 1 && !used.has(String(x.hwnd)) &&
            (title === nm || (nm.length >= 4 && title.includes(nm)) || (title.length >= 4 && nm.includes(title)));
        }) || null;
      }
    }
    const newHwnd = w ? String(w.hwnd) : '';
    const wasStarting = !!t.starting;
    if (w) used.add(newHwnd);
    if (newHwnd !== String(t.hwnd || '') || !!t.dead !== !w || wasStarting) {
      t.hwnd = newHwnd;
      t.dead = !w;
      t.starting = false;
      changed = true;
    }
  }
  if (changed && state.mode === 'workspace') renderWorkspace();
}

// live window thumbnails (DWM) inside the workspace
let thumbTimer = 0;
let lastThumbSyncAt = 0;
function clearThumb() {
  clearTimeout(thumbTimer);
  postJson('/api/thumb/clear', {}).catch(() => {});
}
function scheduleThumbSoon() {
  clearTimeout(thumbTimer);
  thumbTimer = setTimeout(() => { syncThumbNow(); }, 70);
}
async function syncThumbNow() {
  if (state.mode !== 'workspace') { postJson('/api/thumb/clear', {}).catch(() => {}); return; }
  const tab = activeTab();
  if (!tabAlive(tab) || !els.wsThumbSlot || !els.wsPreview || els.wsPreview.classList.contains('hidden')) {
    postJson('/api/thumb/clear', {}).catch(() => {});
    return;
  }
  const r = els.wsThumbSlot.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  try {
    const res = await postJson('/api/thumb', {
      slot: 'main', hwnd: String(tab.hwnd),
      x: Math.round(r.left * dpr), y: Math.round(r.top * dpr), w: Math.round(r.width * dpr), h: Math.round(r.height * dpr),
      opacity: 255,
    });
    state.thumbOk = !!(res && res.ok);
  } catch {
    state.thumbOk = false;
  }
  els.wsPreview.classList.toggle('no-thumb', !state.thumbOk);
}

// gesture mode: a pinch over a web tab clicks the page at the cursor position
function webviewAtCursor() {
  const tab = activeTab();
  if (!tab || tab.type !== 'web' || state.mode !== 'workspace') return null;
  const ref = webviews.get(tab.id);
  if (!ref) return null;
  const r = ref.wrap.getBoundingClientRect();
  const x = hand.cur.x, y = hand.cur.y;
  if (x < r.left || x > r.right || y < r.top || y > r.bottom) return null;
  return { tab, wv: ref.wv, x: x - r.left, y: y - r.top, cx: x, cy: y };
}
function webviewClickAt(hit) {
  try {
    const x = Math.round(hit.x), y = Math.round(hit.y);
    hit.wv.sendInputEvent({ type: 'mouseMove', x, y });
    hit.wv.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    hit.wv.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  } catch { /* ignore */ }
}

// ------------------------------------------------------------ overlays / modes

function updateDock() {
  document.querySelectorAll('#dock .dock-btn').forEach((b) => {
    const act = b.dataset.action;
    const tab = b.dataset.tab;
    let active = false;
    if (act === 'open-library') active = state.mode === 'library' && state.libTab === tab;
    else if (act === 'open-workspace') active = state.mode === 'workspace';
    else if (act === 'open-settings') active = state.mode === 'settings';
    b.classList.toggle('active', active);
  });
}

function setMode(mode) {
  if (state.mode === mode) return;
  state.mode = mode;
  const overlay = mode !== 'home';
  document.body.classList.toggle('overlay-open', overlay);
  els.scrim.classList.toggle('show', overlay);
  els.library.classList.toggle('hidden', mode !== 'library');
  els.workspace.classList.toggle('hidden', mode !== 'workspace');
  els.settings.classList.toggle('hidden', mode !== 'settings');
  document.body.classList.toggle('workspace-open', mode === 'workspace');
  if (mode !== 'workspace') {
    closeNewTabBox();
    clearThumb();
  }
  state.overlayBusyUntil = performance.now() + 420;
  clearHover();
  kbClear();
  updateDock();
  requestAnimationFrame(refreshTargets);
  setTimeout(refreshTargets, 450);
}

function openLibrary(tab = 'apps', opts = {}) {
  if (tab === 'windows') { openWorkspace(); return; }
  state.libTab = 'apps';
  if (opts.reset) setPage('apps', 0);
  const wasHome = state.mode === 'home';
  setMode('library');
  updateDock();
  renderLibrary();
  if (wasHome) sfx.page();
  if (UI_MOUSE) {
    // ready to type a program name right away
    setTimeout(() => {
      try {
        if (state.mode === 'library' && state.libTab === 'apps' && els.libSearch) els.libSearch.focus({ preventScroll: true });
      } catch { /* ignore */ }
    }, 90);
  }
}

function openSettings() {
  setMode('settings');
  syncSettingsUI();
  refreshAutostart();
  listCameras().then(() => updateCamInfo()).catch(() => {});
  sfx.tick();
}

function closeOverlay() {
  if (state.mode === 'home') return;
  setMode('home');
  sfx.close();
  // refresh home tiles in case favourites changed while overlay was open
  renderHome();
}

function toggleLibrary(tab) {
  if (state.mode === 'library') closeOverlay();
  else openLibrary(tab || 'apps', { reset: true });
}

function toggleSettings() {
  if (state.mode === 'settings') closeOverlay();
  else openSettings();
}

function openWorkspace() {
  state.libTab = 'apps';
  if (state.mode !== 'workspace') {
    setMode('workspace');
    updateDock();
    renderWorkspace();
    refreshWindows();
    sfx.page();
  } else {
    renderWorkspace();
  }
}

function toggleWorkspace() {
  if (state.mode === 'workspace') closeOverlay();
  else openWorkspace();
}

// ------------------------------------------------------------ favourites & rescan

let saveFavTimer = 0;
async function saveFavorites(favs) {
  try {
    const res = await postJson('/api/config', { favorites: favs });
    state.favorites = Array.isArray(res.favorites) ? res.favorites : favs;
    state.defaultFavorites = Array.isArray(res.defaultFavorites) ? res.defaultFavorites : state.defaultFavorites;
  } catch (e) {
    sfx.error();
    showIsland({ title: 'Грешка', msg: 'Не успях да запазя любимите.', error: true, dur: 3000 });
  }
}

function toggleFavorite(appId, starEl) {
  const app = state.appsById.get(appId);
  if (!app) return;
  const favs = state.favorites.slice();
  const idx = favs.indexOf(appId);
  if (idx >= 0) {
    favs.splice(idx, 1);
  } else {
    if (favs.length >= state.maxFavorites) {
      sfx.error();
      showIsland({
        title: 'Любими',
        msg: `Максимум ${state.maxFavorites} програми на началния екран. Махни ★ от друга първо.`,
        icon: app.icon,
        pad: styleOf(app).pad,
        bg: styleOf(app).bg,
        error: true,
        dur: 3600,
      });
      return;
    }
    favs.push(appId);
  }
  state.favorites = favs;
  document.querySelectorAll(`.star[data-id="${CSS.escape(appId)}"]`).forEach((s) => {
    s.classList.toggle('on', idx < 0);
    s.classList.add('pop');
    setTimeout(() => s.classList.remove('pop'), 360);
  });
  sfx.select();
  renderHome();
  if (starEl) {
    const favNow = idx < 0;
    starEl.title = favNow ? 'Махни от любими' : 'Добави в любими';
  }
  saveFavorites(favs);
  renderSettingsInfo();
}

async function resetFavorites() {
  try {
    const res = await postJson('/api/config', { favorites: null });
    state.favorites = Array.isArray(res.favorites) ? res.favorites : [];
    state.defaultFavorites = Array.isArray(res.defaultFavorites) ? res.defaultFavorites : state.defaultFavorites;
    sfx.page();
    renderHome();
    if (state.mode === 'library') renderLibrary();
    renderSettingsInfo();
    showIsland({ title: 'Любими', msg: 'Върнах програмите по подразбиране.', dur: 2600, chime: true });
  } catch (e) {
    sfx.error();
  }
}

async function rescanApps(btnEl) {
  if (btnEl) btnEl.classList.add('busy');
  showIsland({ title: 'JARVIS', msg: 'Сканирам инсталираните програми...', dur: 20000 });
  try {
    const res = await postJson('/api/rescan', {});
    state.apps = Array.isArray(res.apps) ? res.apps : state.apps;
    state.defaultFavorites = Array.isArray(res.defaultFavorites) ? res.defaultFavorites : state.defaultFavorites;
    state.favorites = Array.isArray(res.favorites) ? res.favorites : state.favorites;
    state.appsById = new Map(state.apps.map((a) => [a.id, a]));
    await analyzeIcons(state.apps);
    clampPages();
    renderHome();
    renderSettingsInfo();
    if (state.mode === 'library') renderLibrary();
    sfx.page();
    showIsland({ title: 'JARVIS', msg: `Готово. Открити ${state.apps.length} програми.`, dur: 3200, chime: true });
  } catch (e) {
    sfx.error();
    showIsland({ title: 'Грешка', msg: 'Сканирането не успя: ' + (e.message || e), error: true, dur: 4200 });
  } finally {
    if (btnEl) btnEl.classList.remove('busy');
  }
}

// ------------------------------------------------------------ windows

let windowsBusy = false;

async function refreshWindows() {
  if (windowsBusy) return;
  windowsBusy = true;
  try {
    const data = await api('/api/windows');
    const list = Array.isArray(data.windows) ? data.windows : [];
    state.windows = list;
    state.windowsLoaded = true;
    state.runningExes = new Set(list.map((w) => String(w.exe || '').toLowerCase()));
    els.tabWinCount.textContent = String(list.length);
    updateRunningDots();
    syncTabsWithWindows();
  } catch { /* ignore */ }
  finally {
    windowsBusy = false;
  }
}

async function focusWindow(hwnd) {
  const now = performance.now();
  if (now < state.overlayBusyUntil) return;
  state.overlayBusyUntil = now + 900;
  const w = state.windows.find((x) => String(x.hwnd) === String(hwnd));
  try {
    await postJson('/api/window', { action: 'focus', hwnd: String(hwnd) });
    sfx.select();
    if (state.mode !== 'home') setTimeout(() => { if (state.mode !== 'home') setMode('home'); }, 140);
    if (w) {
      showIsland({
        title: w.title,
        msg: `Превключих на ${prettyExe(w.exe) || 'прозореца'}.`,
        icon: w.icon,
        pad: true,
        bg: '#ffffff',
        letter: (w.title || '?').trim().charAt(0).toUpperCase(),
        dur: 2600,
      });
    }
    setTimeout(() => refreshWindows(), 1300);
  } catch (e) {
    sfx.error();
  }
}

async function windowAction(act, hwnd) {
  if (!act || !hwnd) return;
  try {
    await postJson('/api/window', { action: act, hwnd: String(hwnd) });
    sfx.tick();
    if (act === 'close') {
      // optimistic remove
      state.windows = state.windows.filter((w) => String(w.hwnd) !== String(hwnd));
      winSig = '';
    }
    setTimeout(() => refreshWindows(true), 450);
  } catch { /* ignore */ }
}

// ------------------------------------------------------------ settings UI

let settingsTimer = 0;
function scheduleSaveSettings() {
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(async () => {
    try {
      const res = await postJson('/api/config', { settings: state.settings });
      if (res && res.settings) {
        // keep local values live, just trust the server-normalised numbers
        state.settings = { ...state.settings, ...res.settings };
      }
    } catch { /* ignore */ }
  }, 300);
}

function renderSettingsInfo() {
  const when = state.scannedAt ? new Date(state.scannedAt) : null;
  const dateStr = when ? when.toLocaleString('bg-BG', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '-';
  if (els.setAppsInfo) {
    els.setAppsInfo.textContent = `Открити ${state.apps.length} програми · любими ${state.favorites.length}/${state.maxFavorites} · последно сканиране: ${dateStr}`;
  }
}

function applyBackground() {
  const url = state.background || '';
  if (els.desktopBg) {
    els.desktopBg.style.backgroundImage = url ? `url("${url.replace(/"/g, '%22')}")` : 'none';
    els.desktopBg.classList.toggle('on', !!url);
  }
  const dim = Number(state.settings.bgDim);
  const blur = Number(state.settings.bgBlur);
  document.documentElement.style.setProperty('--bg-dim', String(clamp(isFinite(dim) ? dim : 25, 0, 85) / 100));
  document.documentElement.style.setProperty('--bg-blur', String(clamp(isFinite(blur) ? blur : 0, 0, 20)) + 'px');
  if (els.setBgName) {
    els.setBgName.textContent = state.backgroundName
      ? `Избрана снимка: ${state.backgroundName} (JPG, PNG, WEBP, GIF или BMP до 20 MB).`
      : 'По подразбиране (тъмен градиент). Избери своя снимка от компютъра — JPG, PNG, WEBP, GIF или BMP до 20 MB.';
  }
}

function refreshAutostart() {
  if (!els.setAutostart) return;
  let on = !!state.autostart;
  try {
    if (window.jarvisShell && typeof window.jarvisShell.getLogin === 'function') on = !!window.jarvisShell.getLogin();
  } catch { /* ignore */ }
  state.autostart = on;
  els.setAutostart.classList.toggle('on', on);
  els.setAutostart.setAttribute('aria-checked', String(on));
}

function syncSettingsUI() {
  const s = state.settings;
  if (els.setSubtitle) {
    els.setSubtitle.textContent = UI_DESKTOP
      ? 'Работен плот, фон и любими програми'
      : UI_MOUSE
        ? 'Мишка, клавиатура и любими програми'
        : 'Жестове, чувствителност и любими програми';
  }
  if (els.setBgDim) {
    els.setBgDim.value = s.bgDim;
    els.outBgDim.textContent = Math.round(Number(s.bgDim) || 0) + '%';
    els.setBgBlur.value = s.bgBlur;
    els.outBgBlur.textContent = Math.round(Number(s.bgBlur) || 0) + ' px';
  }
  applyBackground();
  els.setGain.value = s.gain;
  els.outGain.textContent = Number(s.gain).toFixed(2) + '×';
  els.setPinch.value = s.pinch;
  els.outPinch.textContent = Number(s.pinch).toFixed(2);
  els.setSmooth.value = s.smooth;
  els.outSmooth.textContent = Number(s.smooth).toFixed(2);
  els.setSkeleton.classList.toggle('on', !!s.skeleton);
  els.setSkeleton.setAttribute('aria-checked', String(!!s.skeleton));
  els.setSound.classList.toggle('on', !!s.sound);
  els.setSound.setAttribute('aria-checked', String(!!s.sound));
  if (els.setPinchPair) els.setPinchPair.value = s.pinchPair || 'thumb-middle';
  updateGestureTexts();
  renderSettingsInfo();
  updateCamInfo();
}

function bindSettings() {
  const bindRange = (input, out, key, fmt) => {
    input.addEventListener('input', () => {
      const v = Number(input.value);
      state.settings[key] = v;
      out.textContent = fmt(v);
      scheduleSaveSettings();
    });
  };
  bindRange(els.setGain, els.outGain, 'gain', (v) => v.toFixed(2) + '×');
  bindRange(els.setPinch, els.outPinch, 'pinch', (v) => v.toFixed(2));
  bindRange(els.setSmooth, els.outSmooth, 'smooth', (v) => v.toFixed(2));

  els.setSkeleton.addEventListener('click', () => {
    state.settings.skeleton = !state.settings.skeleton;
    els.setSkeleton.classList.toggle('on', state.settings.skeleton);
    els.setSkeleton.setAttribute('aria-checked', String(state.settings.skeleton));
    sfx.tick();
    scheduleSaveSettings();
  });
  els.setSound.addEventListener('click', () => {
    state.settings.sound = !state.settings.sound;
    els.setSound.classList.toggle('on', state.settings.sound);
    els.setSound.setAttribute('aria-checked', String(state.settings.sound));
    if (state.settings.sound) sfx.tick();
    scheduleSaveSettings();
  });
  els.setCamBtn.addEventListener('click', () => {
    els.setCamInfo.textContent = 'Свързвам се с камерата...';
    state.autoCam = true;
    startCamera();
  });
  els.setCamSelect.addEventListener('change', () => {
    const id = els.setCamSelect.value || '';
    state.camDeviceId = id;
    try {
      if (id) localStorage.setItem('jarvis.cam', id);
      else localStorage.removeItem('jarvis.cam');
    } catch { /* ignore */ }
    state.autoCam = true;
    startCamera();
  });
  els.setPinchPair.addEventListener('change', () => {
    state.settings.pinchPair = els.setPinchPair.value;
    updateGestureTexts();
    clearHover();
    sfx.select();
    scheduleSaveSettings();
  });
  els.setSelectMode.addEventListener('change', () => {
    state.settings.selectMode = els.setSelectMode.value;
    hand.tapDown = false;
    hand.tapTarget = null;
    hand.tapSeq = 0;
    hand.tapSeqTarget = null;
    hand.pinch = false;
    hand.pinchTarget = null;
    hand.pinchActivated = false;
    updateGestureTexts();
    clearHover();
    sfx.select();
    scheduleSaveSettings();
  });
  els.setCursorFinger.addEventListener('change', () => {
    state.settings.cursorFinger = els.setCursorFinger.value;
    hand.newHand = true;
    hand.tapDown = false;
    hand.tapTarget = null;
    hand.tapSeq = 0;
    hand.tapSeqTarget = null;
    updateGestureTexts();
    clearHover();
    sfx.select();
    scheduleSaveSettings();
  });

  // ---- desktop launcher: background image, dimming, auto-start ----
  if (els.bgPickBtn && els.bgFile) {
    els.bgPickBtn.addEventListener('click', () => els.bgFile.click());
    els.bgFile.addEventListener('change', () => {
      const file = els.bgFile.files && els.bgFile.files[0];
      if (!file) return;
      if (!/^image\/(png|jpe?g|webp|gif|bmp)$/i.test(file.type)) {
        sfx.error();
        showIsland({ title: 'Фон', msg: 'Поддържат се само изображения PNG, JPG, WEBP, GIF или BMP.', error: true, dur: 3600 });
        els.bgFile.value = '';
        return;
      }
      if (file.size > 20 * 1024 * 1024) {
        sfx.error();
        showIsland({ title: 'Фон', msg: 'Снимката е твърде голяма (максимум 20 MB).', error: true, dur: 3600 });
        els.bgFile.value = '';
        return;
      }
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          showIsland({ title: 'Фон', msg: 'Слагам снимката за фон...', dur: 20000 });
          const res = await postJson('/api/background', { dataUrl: String(reader.result || ''), name: file.name });
          state.background = res.background || '';
          state.backgroundName = res.backgroundName || file.name;
          applyBackground();
          sfx.page();
          showIsland({ title: 'Фон', msg: `Готово — „${state.backgroundName}“ е фонът на десктопа.`, dur: 3200, chime: true });
        } catch (e) {
          sfx.error();
          showIsland({ title: 'Фон', msg: 'Не успях да сложа снимката: ' + (e.message || e), error: true, dur: 4200 });
        }
      };
      reader.onerror = () => {
        sfx.error();
        showIsland({ title: 'Фон', msg: 'Не успях да прочета файла.', error: true, dur: 3000 });
      };
      reader.readAsDataURL(file);
      els.bgFile.value = '';
    });
  }
  if (els.bgClearBtn) {
    els.bgClearBtn.addEventListener('click', async () => {
      try {
        const res = await postJson('/api/background/clear', {});
        state.background = res.background || '';
        state.backgroundName = res.backgroundName || '';
        applyBackground();
        sfx.page();
        showIsland({ title: 'Фон', msg: 'Върнах фона по подразбиране.', dur: 2600 });
      } catch {
        sfx.error();
      }
    });
  }
  if (els.setBgDim) {
    els.setBgDim.addEventListener('input', () => {
      const v = clamp(Number(els.setBgDim.value) || 0, 0, 85);
      state.settings.bgDim = v;
      els.outBgDim.textContent = Math.round(v) + '%';
      applyBackground();
      scheduleSaveSettings();
    });
  }
  if (els.setBgBlur) {
    els.setBgBlur.addEventListener('input', () => {
      const v = clamp(Number(els.setBgBlur.value) || 0, 0, 20);
      state.settings.bgBlur = v;
      els.outBgBlur.textContent = Math.round(v) + ' px';
      applyBackground();
      scheduleSaveSettings();
    });
  }
  if (els.setAutostart) {
    els.setAutostart.addEventListener('click', () => {
      state.autostart = !state.autostart;
      els.setAutostart.classList.toggle('on', state.autostart);
      els.setAutostart.setAttribute('aria-checked', String(state.autostart));
      try {
        if (window.jarvisShell && typeof window.jarvisShell.setLogin === 'function') window.jarvisShell.setLogin(state.autostart);
      } catch { /* ignore */ }
      sfx.tick();
      showIsland({
        title: 'JARVIS OS',
        msg: state.autostart ? 'Ще се пуска автоматично при влизане в Windows.' : 'Няма да се пуска автоматично с Windows.',
        dur: 2600,
      });
    });
  }
}

// ------------------------------------------------------------ camera & hand tracking

const tracker = {
  landmarker: null,
  modelPromise: null,
  stream: null,
  videoReady: false,
  starting: false,
  lastDetectT: 0,
  activeTrack: null,
  retryTimer: null,
};

// known virtual cameras (they only work when their host app is running, otherwise they fail or show a logo)
const VIRTUAL_CAM_RE = /(obs virtual|lsvcam|virtual|manycam|youcam|snap camera|droidcam|iriun|epoccam|nvidia broadcast|streamlabs)/i;

async function listCameras() {
  let cams = [];
  try {
    if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
      const all = await navigator.mediaDevices.enumerateDevices();
      cams = all
        .filter((d) => d.kind === 'videoinput')
        .map((d, i) => {
          const label = (d.label || '').trim() || `Камера ${i + 1}`;
          return { id: d.deviceId || 'cam' + i, label, virtual: VIRTUAL_CAM_RE.test(label) };
        });
    }
  } catch { cams = []; }
  state.camDevices = cams;
  updateCamOptions();
  return cams;
}

function updateCamOptions() {
  const sel = els.setCamSelect;
  if (!sel) return;
  const cams = state.camDevices || [];
  const cur = state.camDeviceId || '';
  const opts = ['<option value="">Автоматично</option>'].concat(
    cams.map((c) => `<option value="${esc(c.id)}">${esc(c.label)}${c.virtual ? ' (виртуална)' : ''}</option>`)
  );
  if (cur && !cams.some((c) => c.id === cur)) opts.push(`<option value="${esc(cur)}">Запазена камера</option>`);
  sel.innerHTML = opts.join('');
  sel.value = cur;
}

function stopStream() {
  const s = tracker.stream;
  tracker.stream = null;
  tracker.activeTrack = null;
  tracker.videoReady = false;
  if (s) {
    try {
      s.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
    } catch { /* ignore */ }
  }
  try { els.cam.srcObject = null; } catch { /* ignore */ }
}

function stopCamRetry() {
  if (tracker.retryTimer) {
    clearInterval(tracker.retryTimer);
    tracker.retryTimer = null;
  }
}

function ensureCamRetry() {
  if (tracker.retryTimer) return;
  tracker.retryTimer = setInterval(() => {
    if (state.camLive) { stopCamRetry(); return; }
    if (!state.autoCam || tracker.starting || document.hidden) return;
    startCamera();
  }, 4000);
}

function onCameraEnded() {
  if (!state.camLive && !tracker.stream) return;
  stopStream();
  state.camLive = false;
  document.body.classList.remove('cam-live');
  setStatus('err', 'JARVIS OS · Камерата прекъсна');
  const err = new Error('camera-lost');
  err.name = 'CameraLost';
  state.camLastError = 'CameraLost';
  state.autoCam = true;
  showCamError(err, state.camDevices);
  updateCamInfo();
  ensureCamRetry();
}

function initCameraWatch() {
  try {
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', () => {
        clearTimeout(initCameraWatch._t);
        initCameraWatch._t = setTimeout(async () => {
          await listCameras();
          updateCamInfo();
          if (!state.camLive && state.autoCam && !tracker.starting) startCamera();
        }, 350);
      });
    }
  } catch { /* ignore */ }
}

async function loadModel() {
  if (tracker.landmarker) return tracker.landmarker;
  if (tracker.modelPromise) return tracker.modelPromise;
  tracker.modelPromise = (async () => {
    const vision = await FilesetResolver.forVisionTasks('/vendor/wasm');
    const makeOpts = (delegate) => ({
      baseOptions: { modelAssetPath: '/vendor/hand_landmarker.task', delegate },
      runningMode: 'VIDEO',
      numHands: 1,
      minHandDetectionConfidence: 0.5,
      minHandPresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
    });
    try {
      tracker.landmarker = await HandLandmarker.createFromOptions(vision, makeOpts('GPU'));
    } catch (e) {
      tracker.landmarker = await HandLandmarker.createFromOptions(vision, makeOpts('CPU'));
    }
    state.modelReady = true;
    return tracker.landmarker;
  })();
  try {
    return await tracker.modelPromise;
  } catch (e) {
    tracker.modelPromise = null;
    throw e;
  }
}

function setStatus(kind, text) {
  els.statusChip.classList.toggle('live', kind === 'live');
  els.statusChip.classList.toggle('hand', kind === 'hand');
  els.statusChip.classList.toggle('err', kind === 'err');
  els.statusText.textContent = text;
}

function hideCamError() {
  els.camError.classList.add('hidden');
}

function showCamError(err, cams) {
  cams = Array.isArray(cams) ? cams : [];
  const name = (err && err.name) || '';
  const physical = cams.filter((c) => !c.virtual);
  const virtual = cams.filter((c) => c.virtual);
  const virtNames = virtual.map((c) => c.label).slice(0, 3).join(', ');
  let title = 'Камерата не може да стартира';
  let text = 'Провери връзката на камерата и натисни „Опитай отново“. Можеш да продължиш и с мишката.';

  if (name === 'InsecureContext' || (err && err.message === 'insecure')) {
    title = 'Нужен е localhost';
    text = 'Камерата работи само на http://127.0.0.1 или https. Стартирай приложението JARVIS OS.';
  } else if (name === 'NoPhysicalCamera' || name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    title = 'Няма свързана камера';
    if (virtual.length) {
      text = `Физическата уеб камера не е открита — Windows вижда само виртуални камери (${virtNames}). Включи камерата в USB порт: щом я открия, ще се свържа автоматично. Или я избери ръчно от Настройки → Камера.`;
    } else {
      text = 'Не откривам уеб камера. Включи я в USB порт — приложението ще се свърже автоматично, щом я открие. Можеш да продължиш и с мишката.';
    }
  } else if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    title = 'Няма достъп до камерата';
    text = 'Разреши камерата (Настройки на Windows → Поверителност → Камера) и натисни „Опитай отново“. Можеш да продължиш и с мишката.';
  } else if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError' || name === 'CameraLost') {
    title = name === 'CameraLost' ? 'Връзката с камерата прекъсна' : 'Камерата не може да стартира';
    const nm = physical.length ? `„${physical[0].label}“` : 'камерата';
    text = `${nm} не може да се отвори — вероятно я използва друга програма (Zoom, Teams, OBS, TikTok LIVE Studio...) или USB връзката е лоша. Затвори другата програма или включи камерата отново: ще опитам автоматично.`;
  }
  els.camErrorTitle.textContent = title;
  els.camErrorText.textContent = text;
  els.camError.classList.remove('hidden');
}

async function startCamera() {
  if (tracker.starting) return;
  tracker.starting = true;
  hideCamError();
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const e = new Error('insecure');
      e.name = 'InsecureContext';
      throw e;
    }
    stopStream();
    state.camLive = false;
    document.body.classList.remove('cam-live');

    const base = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 60 } };
    const cams = await listCameras();
    const saved = state.camDeviceId && cams.some((c) => c.id === state.camDeviceId) ? state.camDeviceId : '';
    const physical = cams.filter((c) => !c.virtual);
    const order = [];
    if (saved) order.push(saved);
    for (const c of physical) if (!order.includes(c.id)) order.push(c.id);

    // only broken/virtual placeholder cameras exist and none was chosen explicitly → explain instead of opening a logo
    if (!order.length && cams.length > 0) {
      const e = new Error('no-physical-camera');
      e.name = 'NoPhysicalCamera';
      e.camDiag = cams;
      throw e;
    }

    let stream = null;
    let lastErr = null;
    if (!cams.length) {
      // no explicit list: let the browser pick its default (also triggers the permission prompt in normal browsers)
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'user', ...base } });
      } catch (e) { lastErr = e; }
    } else {
      for (const id of order) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { deviceId: { exact: id }, ...base } });
          if (stream) break;
        } catch (e) { lastErr = e; }
      }
    }
    if (!stream) {
      const e = lastErr || new Error('no-camera');
      e.camDiag = cams;
      throw e;
    }

    tracker.stream = stream;
    tracker.videoReady = true;
    state.camLive = true;
    state.autoCam = false;
    state.camLastError = '';
    stopCamRetry();
    els.cam.srcObject = stream;
    const track = stream.getVideoTracks()[0];
    tracker.activeTrack = track || null;
    if (track) {
      track.onended = onCameraEnded;
      try {
        const st = track.getSettings ? track.getSettings() : {};
        const lbl = (track.label || '').toLowerCase();
        if (st.deviceId && !lbl.includes('fake_device')) {
          state.camDeviceId = st.deviceId;
          try { localStorage.setItem('jarvis.cam', st.deviceId); } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
    try { await els.cam.play(); } catch { /* autoplay */ }
    document.body.classList.add('cam-live');
    setStatus('live', 'JARVIS OS · Камерата е включена');
    listCameras().catch(() => {});

    loadModel()
      .then(() => {
        if (state.camLive) setStatus('live', 'JARVIS OS · Готов съм');
        updateCamInfo();
      })
      .catch((err) => {
        console.warn('model error', err);
        setStatus('err', 'JARVIS OS · Моделът не се зареди');
        updateCamInfo();
        showIsland({
          title: 'JARVIS',
          msg: 'Не успях да заредя модела за ръце. Можеш да управляваш с мишката.',
          error: true,
          dur: 4200,
        });
      });
    updateCamInfo();
  } catch (err) {
    console.warn('camera error', err);
    state.camLive = false;
    tracker.videoReady = false;
    document.body.classList.remove('cam-live');
    setStatus('err', 'JARVIS OS · Няма камера');
    state.camLastError = (err && (err.name || err.message)) || 'Error';
    state.autoCam = state.camLastError !== 'InsecureContext' && state.camLastError !== 'insecure';
    showCamError(err, err && err.camDiag ? err.camDiag : state.camDevices);
    updateCamInfo();
    if (state.autoCam) ensureCamRetry();
  } finally {
    tracker.starting = false;
  }
}

function updateCamInfo() {
  if (!els.setCamInfo) return;
  const cams = state.camDevices || [];
  const physical = cams.filter((c) => !c.virtual);
  const virtual = cams.filter((c) => c.virtual);
  const active = tracker.activeTrack && tracker.stream ? tracker.activeTrack.label : '';
  if (state.camLive) {
    els.setCamInfo.textContent = state.modelReady
      ? `Свързана: ${active || 'камера'} · моделът за ръце е зареден.`
      : `Свързана: ${active || 'камера'} · зареждам модела за ръце...`;
  } else if (physical.length === 0 && virtual.length > 0) {
    els.setCamInfo.textContent = `Няма открита физическа камера. Виждам само виртуални: ${virtual.map((c) => c.label).join(', ')}. Включи USB камерата или я избери ръчно по-горе.`;
  } else if (!cams.length) {
    els.setCamInfo.textContent = 'Няма открита камера. Свържи уеб камера — ще опитам автоматично, щом я открия.';
  } else {
    els.setCamInfo.textContent = 'Камерата не е свързана в момента. Ще опитам автоматично, щом я открия.';
  }
}

// ------------------------------------------------------------ hand state & math

// pinch pairs: which two fingertips must meet for a "pinch click"
const PINCH_PAIRS = {
  'thumb-index': { a: 4, b: 8, label: 'палец + показалец' },
  'thumb-middle': { a: 4, b: 12, label: 'палец + среден пръст' },
  'thumb-ring': { a: 4, b: 16, label: 'палец + безименен пръст' },
  'index-middle': { a: 8, b: 12, label: 'показалец + среден пръст' },
};
// which finger drives the cursor and performs double taps
const FINGER_TIPS = { index: 8, middle: 12, ring: 16 };
const FINGER_LABELS = { index: 'показалец', middle: 'среден пръст', ring: 'безименен пръст' };

function getPinchPair() {
  return PINCH_PAIRS[state.settings.pinchPair] || PINCH_PAIRS['thumb-middle'];
}
function getCursorTip() {
  return FINGER_TIPS[state.settings.cursorFinger] || 8;
}
function selectMode() {
  const m = state.settings.selectMode;
  return m === 'tap' || m === 'pinch' || m === 'both' ? m : 'both';
}
function pinchSelectEnabled() {
  const m = selectMode();
  return m === 'pinch' || m === 'both';
}
function tapSelectEnabled() {
  const m = selectMode();
  return m === 'tap' || m === 'both';
}

function updateGestureTexts() {
  const pair = getPinchPair();
  const finger = FINGER_LABELS[state.settings.cursorFinger] || 'показалец';
  const mode = selectMode();
  let hint;
  if (mode === 'tap') hint = `Покажи ръка към камерата • Посочи с ${finger} и почукай два пъти върху иконата`;
  else if (mode === 'pinch') hint = `Покажи ръка към камерата • Щипни с ${pair.label}, за да избереш`;
  else hint = `Посочи с ${finger} и почукай два пъти върху иконата — или я щипни (${pair.label})`;
  if (UI_MOUSE) {
    if (els.hintGest) els.hintGest.textContent = 'Клик с мишката = отваряне • ↑↓←→ + Enter = избор • 1–9 = любими • A = всички, W = прозорци, S = настройки';
  } else if (els.hintGest) {
    els.hintGest.textContent = hint;
  } else if (els.hint) {
    els.hint.textContent = hint;
  }
  if (els.setPinchPair && els.setPinchPair.value !== state.settings.pinchPair) els.setPinchPair.value = state.settings.pinchPair;
  if (els.setSelectMode && els.setSelectMode.value !== mode) els.setSelectMode.value = mode;
  if (els.setCursorFinger && els.setCursorFinger.value !== (state.settings.cursorFinger || 'index')) {
    els.setCursorFinger.value = state.settings.cursorFinger || 'index';
  }
}

const hand = {
  landmarks: null,
  active: false,
  lastSeen: 0,
  opacity: 0,
  hasCursor: false,
  cur: { x: innerWidth / 2, y: innerHeight / 2 },
  ratioSmooth: 1,
  pinchOutSmooth: 1.4,
  indexOut: 1.2,
  pinch: false,
  pinchActivated: false,
  pinchDwellEl: null,
  pinchTarget: null,
  pinchDwellStart: 0,
  // double-tap ("knock on the screen") detection on the pointing finger
  newHand: true,
  reachMax: 1.8,
  reachSlow: 1.8,
  scaleSlow: 0.17,
  depthSmooth: 0,
  pokeSmooth: 0,
  pushSmooth: 0,
  tapDown: false,
  tapDownAt: 0,
  tapTarget: null,
  tapSeq: 0,
  tapSeqTarget: null,
  lastTapAt: -1e9,
  tapFiredAt: -1e9,
  gesture: 'none',
  rawGesture: 'none',
  gestureStable: 0,
  gestureStart: 0,
  gestureFired: false,
  palmStart: null,
  palmSwipedAt: -1e9,
  ext: { index: false, middle: false, ring: false, pinky: false, thumb: false },
  missingFrames: 0,
  lastPinchSoundAt: 0,
};

const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

function analyzeLandmarks(lm, ar, pair, cursorTip) {
  const p = pair || getPinchPair();
  const tipIdx = cursorTip || getCursorTip();
  const D = (a, b) => Math.hypot((a.x - b.x) * ar, a.y - b.y);
  const wrist = lm[0];
  const scale = Math.max(0.035, D(lm[9], wrist));
  const pinchDist = D(lm[p.a], lm[p.b]);
  const ratio = pinchDist / scale;
  // how far the meeting point of the two fingers is from the wrist (a fist tucks it into the palm,
  // a real pinch keeps it out in front of the palm)
  const mid = { x: (lm[p.a].x + lm[p.b].x) / 2, y: (lm[p.a].y + lm[p.b].y) / 2 };
  const pinchOut = D(mid, wrist) / scale;
  const cursorOut = D(lm[tipIdx], wrist) / scale;
  const ext = {
    index: D(lm[8], wrist) > D(lm[6], wrist) * 1.07,
    middle: D(lm[12], wrist) > D(lm[10], wrist) * 1.07,
    ring: D(lm[16], wrist) > D(lm[14], wrist) * 1.07,
    pinky: D(lm[20], wrist) > D(lm[18], wrist) * 1.07,
    thumb: D(lm[4], lm[5]) > D(lm[3], lm[5]) * 1.04,
  };
  return { ratio, pinchOut, indexOut: cursorOut, cursorOut, scale, ext, pair: p, cursorTip: tipIdx };
}

function processDetection(res, now) {
  const hands = res && res.landmarks ? res.landmarks : [];
  if (!hands.length) {
    hand.landmarks = null;
    return;
  }
  let lm = hands[0];
  if (hands.length > 1 && hand.landmarks) {
    // keep tracking the hand that is closest to the previous wrist position
    const pw = hand.landmarks[0];
    let bestD = Infinity;
    for (const h of hands) {
      const d = Math.hypot(h[0].x - pw.x, h[0].y - pw.y);
      if (d < bestD) { bestD = d; lm = h; }
    }
  }
  hand.landmarks = lm;
  hand.lastSeen = now;
}

function classifyGesture(ext, pinching) {
  if (pinching) return 'pinch';
  const { index, middle, ring, pinky } = ext;
  if (index && middle && ring && pinky) return 'palm';
  if (index && middle && !ring && !pinky) return 'peace';
  if (!index && !middle && !ring && !pinky) return 'fist';
  return 'none';
}

const DOUBLE_TAP_MS = 900;

function onTapComplete(now, target) {
  if (!target) {
    hand.tapSeq = 0;
    hand.tapSeqTarget = null;
    return;
  }
  const same = hand.tapSeq === 1 && hand.tapSeqTarget === target.el && now - hand.lastTapAt <= DOUBLE_TAP_MS;
  if (same) {
    // second tap on the same icon within the window -> "double click" as if tapping on a screen
    hand.tapSeq = 0;
    hand.tapSeqTarget = null;
    hand.lastTapAt = -1e9;
    hand.tapFiredAt = now;
    spawnRipple(hand.cur.x, hand.cur.y, 1.05);
    sfx.select();
    performAction(target, 'tap');
    state.overlayBusyUntil = Math.max(state.overlayBusyUntil, now + 380);
  } else {
    hand.tapSeq = 1;
    hand.tapSeqTarget = target.el;
    hand.lastTapAt = now;
    spawnRipple(hand.cur.x, hand.cur.y, 0.5);
    sfx.tick();
  }
}

function processHand(now, dt) {
  const fresh = !!hand.landmarks && now - hand.lastSeen < 200 && tracker.videoReady;
  const W = innerWidth, H = innerHeight;

  if (!fresh) {
    hand.active = false;
    if (hand.opacity > 0.02) hand.opacity = Math.max(0, hand.opacity - dt / 180);
    else hand.opacity = 0;
    if (hand.pinch || hand.pinchDwellEl || hand.pinchTarget) {
      hand.pinch = false;
      hand.pinchDwellEl = null;
      hand.pinchTarget = null;
      hand.pinchActivated = false;
    }
    hand.tapDown = false;
    hand.tapDownAt = 0;
    hand.tapTarget = null;
    hand.tapSeq = 0;
    hand.tapSeqTarget = null;
    hand.newHand = true;
    hand.gesture = 'none';
    hand.rawGesture = 'none';
    hand.gestureStable = 0;
    hand.gestureFired = false;
    hand.palmStart = null;
    setHovered(null, now);
    els.labelPill.classList.remove('show');
    hand._statusTxt = '';
    if (state.camLive) setStatus('live', 'JARVIS OS · Покажи ръка към камерата');
    return;
  }

  hand.active = true;
  hand.opacity = Math.min(1, hand.opacity + dt / 160);
  const lm = hand.landmarks;
  const vw = els.cam.videoWidth || 1280;
  const vh = els.cam.videoHeight || 720;
  const ar = vw / vh;
  const info = analyzeLandmarks(lm, ar);
  hand.ext = info.ext;

  if (hand.newHand) {
    // (re)acquired hand: start the adaptive baselines from the current pose so nothing fires by accident
    hand.newHand = false;
    hand.reachMax = clamp(info.cursorOut, 1.2, 3.2);
    hand.reachSlow = hand.reachMax;
    hand.scaleSlow = Math.max(0.03, info.scale);
    hand.depthSmooth = 0;
    hand.pokeSmooth = 0;
    hand.pushSmooth = 0;
    hand.tapDown = false;
    hand.tapDownAt = 0;
    hand.tapTarget = null;
    hand.tapSeq = 0;
    hand.tapSeqTarget = null;
  }

  // cursor target: the fingertip of the chosen cursor finger, mirrored and amplified around the centre
  const cursorLm = lm[info.cursorTip] || lm[8];
  const sx = 1 - cursorLm.x;
  const sy = cursorLm.y;
  const gainX = state.settings.gain;
  const gainY = state.settings.gain * 0.86;
  const nx = clamp(0.5 + (sx - 0.5) * gainX, 0.012, 0.988);
  const ny = clamp(0.5 + (sy - 0.5) * gainY, 0.018, 0.982);
  const tx = nx * W;
  const ty = ny * H;

  if (!hand.hasCursor) {
    hand.cur.x = tx;
    hand.cur.y = ty;
    hand.hasCursor = true;
  } else {
    const base = state.settings.smooth;
    const a = 1 - Math.pow(1 - base, dt / 16.667);
    hand.cur.x += (tx - hand.cur.x) * a;
    hand.cur.y += (ty - hand.cur.y) * a;
    hand.cur.x = clamp(hand.cur.x, 2, W - 2);
    hand.cur.y = clamp(hand.cur.y, 2, H - 2);
  }

  // pinch with hysteresis. A fist is blocked by pinchOut: all fingertips tucked into the palm
  // keep the meeting point close to the wrist, a real pinch holds it out in front of the palm.
  const r = info.ratio;
  const smoothK = Math.min(1, dt / 58);
  hand.ratioSmooth += (r - hand.ratioSmooth) * smoothK;
  hand.pinchOutSmooth += (info.pinchOut - hand.pinchOutSmooth) * Math.min(1, dt / 70);
  const onT = state.settings.pinch;
  const offT = onT + 0.14;
  const pinchOn = pinchSelectEnabled();
  if (!pinchOn) {
    hand.pinch = false;
    hand.pinchTarget = null;
    hand.pinchActivated = false;
  } else if (!hand.pinch) {
    if (hand.ratioSmooth < onT && hand.pinchOutSmooth > 0.93) {
      hand.pinch = true;
      hand.pinchActivated = false;
      hand.pinchDwellStart = 0;
      // lock the icon that is hovered at the moment the pinch starts, so it cannot slip away while the fingers move
      hand.pinchTarget = hovered && targets.includes(hovered) ? hovered : null;
      if (hand.pinchTarget) hand.pinchDwellStart = now;
    }
  } else if (hand.ratioSmooth > offT || hand.pinchOutSmooth < 0.82) {
    hand.pinch = false;
    hand.pinchTarget = null;
    hand.pinchActivated = false;
  }

  // gesture classification with a little stability filter
  const raw = classifyGesture(info.ext, hand.pinch);
  if (raw === hand.rawGesture) hand.gestureStable++;
  else { hand.rawGesture = raw; hand.gestureStable = 1; }
  if (hand.gestureStable >= 3 && raw !== hand.gesture) {
    hand.gesture = raw;
    hand.gestureStart = now;
    hand.gestureFired = false;
    hand.palmStart = null;
  }

  // trail
  addTrail(hand.cur.x, hand.cur.y, now);

  const busy = state.launching || now < state.cooldownUntil;

  // ---- double tap ("knock"): the pointing finger taps twice like on a touchscreen ----
  let tapOn = tapSelectEnabled();
  if (tapOn && !busy) {
    const cursorOut = info.cursorOut;
    // adaptive reach of the extended finger, a slow baseline and the palm size (for "push toward screen" taps)
    if (cursorOut > hand.reachMax) hand.reachMax += (cursorOut - hand.reachMax) * 0.3;
    else hand.reachMax += (cursorOut - hand.reachMax) * 0.008;
    hand.reachMax = clamp(hand.reachMax, 1.15, 3.4);
    hand.scaleSlow += (info.scale - hand.scaleSlow) * (1 - Math.exp(-dt / 700));

    const depth = clamp(1 - cursorOut / hand.reachMax, -0.5, 1); // 1 = finger fully flexed (tap down)
    const push = info.scale / Math.max(0.02, hand.scaleSlow) - 1; // hand pushed toward the camera
    hand.depthSmooth += (depth - hand.depthSmooth) * Math.min(1, dt / 40);
    hand.pushSmooth += (push - hand.pushSmooth) * Math.min(1, dt / 60);

    const wantDown = hand.depthSmooth > 0.17 || hand.pushSmooth > 0.1;
    const wantUp = hand.depthSmooth < 0.075 && hand.pushSmooth < 0.045;

    if (!hand.tapDown) {
      if (wantDown) {
        hand.tapDown = true;
        hand.tapDownAt = now;
        hand.tapTarget = hovered && targets.includes(hovered) ? hovered : null;
      }
    } else {
      if (hand.tapTarget && !targets.includes(hand.tapTarget)) hand.tapTarget = null;
      if (!hand.tapTarget && hovered) hand.tapTarget = hovered;
      const dur = now - hand.tapDownAt;
      if (wantUp && dur >= 55) {
        hand.tapDown = false;
        const target = hand.tapTarget || (hovered && targets.includes(hovered) ? hovered : null);
        hand.tapTarget = null;
        onTapComplete(now, target);
      } else if (dur > 780) {
        // finger stayed flexed for too long (e.g. relaxed fist) - not a tap
        hand.tapDown = false;
        hand.tapTarget = null;
      }
    }
  } else if (!tapOn) {
    hand.tapDown = false;
    hand.tapTarget = null;
    hand.tapSeq = 0;
    hand.tapSeqTarget = null;
  }

  // hover
  updateHover(now, dt, !busy && now >= state.overlayBusyUntil + 60);

  // pinch dwell -> activate (the target is locked for the whole pinch, with a short confirm delay)
  if (hand.pinch && !busy && now >= state.overlayBusyUntil) {
    if (!hand.pinchActivated) {
      if (hand.pinchTarget && !targets.includes(hand.pinchTarget)) {
        hand.pinchTarget = null;
        hand.pinchDwellStart = 0;
      }
      if (!hand.pinchTarget && hovered) {
        hand.pinchTarget = hovered;
        hand.pinchDwellStart = now;
      }
      if (hand.pinchTarget) {
        if (!hand.pinchDwellStart) hand.pinchDwellStart = now;
        if (now - hand.pinchDwellStart >= 110) {
          hand.pinchActivated = true;
          const t = hand.pinchTarget;
          spawnRipple(hand.cur.x, hand.cur.y, 0.9);
          sfx.select();
          // perform FIRST, then extend the busy window so this very pinch is not rejected by its own cooldown
          performAction(t, 'pinch');
          state.overlayBusyUntil = Math.max(state.overlayBusyUntil, now + 320);
        }
      } else if (!hovered && !hand.pinchDwellStart) {
        // pinch over a web tab (the page itself has no .hit targets): click the page at the cursor
        const hit = webviewAtCursor();
        if (hit) hand.pinchDwellStart = now;
      } else if (!hovered) {
        const hit = webviewAtCursor();
        if (hit) {
          if (now - hand.pinchDwellStart >= 120) {
            hand.pinchActivated = true;
            hand.pinchDwellStart = 0;
            spawnRipple(hit.cx, hit.cy, 0.85);
            sfx.select();
            webviewClickAt(hit);
            state.overlayBusyUntil = Math.max(state.overlayBusyUntil, now + 260);
          }
        } else {
          hand.pinchDwellStart = 0;
        }
      }
    }
  } else if (!hand.pinch) {
    hand.pinchTarget = null;
    hand.pinchActivated = false;
    hand.pinchDwellStart = 0;
  }

  if (state.camLive) {
    let stTxt = 'JARVIS OS · Ръка открита';
    if (pinchOn && hand.pinch) stTxt = 'JARVIS OS · Щипка ✓';
    else if (tapOn && hand.tapDown) stTxt = 'JARVIS OS · Тап…';
    else if (tapOn && hand.tapSeq === 1 && now - hand.lastTapAt < 900) stTxt = 'JARVIS OS · Още един тап';
    if (hand._statusTxt !== stTxt) {
      hand._statusTxt = stTxt;
      setStatus('hand', stTxt);
    }
  }

  // open-palm swipe (pages inside overlays)
  if (!busy && hand.gesture === 'palm' && state.mode === 'library') {
    if (!hand.palmStart) hand.palmStart = { x: hand.cur.x, t: now };
    const ps = hand.palmStart;
    const dtP = now - ps.t;
    if (dtP > 520) {
      hand.palmStart = { x: hand.cur.x, t: now };
    } else if (dtP > 50) {
      const dx = hand.cur.x - ps.x;
      const threshold = W * 0.22;
      if (Math.abs(dx) > threshold && now - hand.palmSwipedAt > 420) {
        hand.palmSwipedAt = now;
        turnPage(dx > 0 ? 1 : -1);
        hand.palmStart = { x: hand.cur.x, t: now };
      }
    }
  } else if (hand.gesture !== 'palm') {
    hand.palmStart = null;
  }

  // hold gestures: V sign (index + middle) for 0.76s toggles the all-programs panel
  // (going back is done with the ✕ button, Esc, or the same V sign; fists are "grabbing" gestures now)
  if (!busy && hand.gesture === 'peace' && !hand.gestureFired && now >= state.overlayBusyUntil) {
    const held = now - hand.gestureStart;
    if (held >= 760) {
      hand.gestureFired = true;
      spawnRipple(hand.cur.x, hand.cur.y, 0.8);
      toggleLibrary('apps');
    }
  }
}

// ------------------------------------------------------------ fx canvas (cursor, trail, bursts)

const fx = { ctx: null, W: 0, H: 0, dpr: 1 };
const trail = [];
const particles = [];
const ripples = [];
let lastSfxPinchAt = 0;
let wasPinching = false;

function fitCanvas() {
  fx.dpr = Math.min(2, window.devicePixelRatio || 1);
  fx.W = innerWidth;
  fx.H = innerHeight;
  const c = els.fx;
  c.width = Math.round(fx.W * fx.dpr);
  c.height = Math.round(fx.H * fx.dpr);
  c.style.width = fx.W + 'px';
  c.style.height = fx.H + 'px';
  fx.ctx = c.getContext('2d');
  fx.ctx.setTransform(fx.dpr, 0, 0, fx.dpr, 0, 0);
}

function addTrail(x, y, now) {
  const last = trail[trail.length - 1];
  if (!last || Math.hypot(x - last.x, y - last.y) > 2.2) {
    trail.push({ x, y, t: now });
  }
  while (trail.length > 40) trail.shift();
}

function spawnRipple(x, y, scale = 1) {
  ripples.push({ x, y, t0: performance.now(), dur: 560, scale });
}

function spawnBurst(x, y, count = 30) {
  for (let i = 0; i < count; i++) {
    const a = Math.random() * TAU;
    const sp = 1.5 + Math.random() * 7.5;
    particles.push({
      x, y,
      vx: Math.cos(a) * sp,
      vy: Math.sin(a) * sp,
      life: 0,
      ttl: 420 + Math.random() * 520,
      size: 1.2 + Math.random() * 3.2,
      spark: Math.random() > 0.55,
    });
  }
  if (particles.length > 260) particles.splice(0, particles.length - 260);
}

function drawSkeleton(ctx, now) {
  if (!state.settings.skeleton || !hand.landmarks || hand.opacity < 0.05) return;
  const vw = els.cam.videoWidth || 1280;
  const vh = els.cam.videoHeight || 720;
  const W = fx.W, H = fx.H;
  const scale = Math.max(W / vw, H / vh);
  const dw = vw * scale, dh = vh * scale;
  const ox = (W - dw) / 2, oy = (H - dh) / 2;
  const pts = hand.landmarks.map((p) => ({ x: W - (p.x * dw + ox), y: p.y * dh + oy }));
  ctx.save();
  ctx.globalAlpha = 0.55 * hand.opacity;
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(110,205,255,0.85)';
  ctx.beginPath();
  for (const [a, b] of HAND_CONNECTIONS) {
    ctx.moveTo(pts[a].x, pts[a].y);
    ctx.lineTo(pts[b].x, pts[b].y);
  }
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  for (const p of pts) {
    ctx.beginPath();
    ctx.arc(p.x, p.y, 3.2, 0, TAU);
    ctx.fill();
  }
  const tip = pts[getCursorTip()] || pts[8];
  ctx.fillStyle = 'rgba(255,255,255,0.95)';
  ctx.beginPath();
  ctx.arc(tip.x, tip.y, 6, 0, TAU);
  ctx.fill();
  ctx.restore();
}

function drawFx(now, dt) {
  const ctx = fx.ctx;
  if (!ctx) return;
  const W = fx.W, H = fx.H;
  ctx.clearRect(0, 0, W, H);

  drawSkeleton(ctx, now);

  // particles (burst)
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.life += dt;
    if (p.life >= p.ttl) { particles.splice(i, 1); continue; }
    p.x += p.vx * (dt / 16.667);
    p.y += p.vy * (dt / 16.667);
    p.vx *= 0.965;
    p.vy *= 0.965;
    p.vy += 0.02 * (dt / 16.667);
    const k = 1 - p.life / p.ttl;
    const a = Math.min(1, k * 1.3);
    if (p.spark) {
      ctx.strokeStyle = `rgba(205,232,255,${a * 0.9})`;
      ctx.lineWidth = Math.max(1, p.size * 0.55);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x - p.vx * 3.2, p.y - p.vy * 3.2);
      ctx.stroke();
    } else {
      ctx.fillStyle = `rgba(255,255,255,${a * 0.85})`;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size * k, 0, TAU);
      ctx.fill();
    }
  }
  ctx.restore();

  // trail
  while (trail.length && now - trail[0].t > 480) trail.shift();
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  for (const p of trail) {
    const k = 1 - (now - p.t) / 480;
    if (k <= 0) continue;
    const a = 0.2 * k * k * hand.opacity;
    ctx.fillStyle = `rgba(175,215,255,${a})`;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 2.5 + 8 * k, 0, TAU);
    ctx.fill();
  }
  ctx.restore();

  // ripples (pinch / select feedback)
  for (let i = ripples.length - 1; i >= 0; i--) {
    const rp = ripples[i];
    const k = (now - rp.t0) / rp.dur;
    if (k >= 1) { ripples.splice(i, 1); continue; }
    const e = easeOutCubic(k);
    const radius = (10 + 48 * e) * (rp.scale || 1);
    ctx.strokeStyle = `rgba(255,255,255,${(1 - k) * 0.65})`;
    ctx.lineWidth = 3 * (1 - k) + 0.6;
    ctx.beginPath();
    ctx.arc(rp.x, rp.y, radius, 0, TAU);
    ctx.stroke();
  }

  // cursor
  const op = SHOT ? 1 : hand.opacity;
  if (op > 0.02 && hand.hasCursor) {
    const x = hand.cur.x;
    const y = hand.cur.y;
    const pulse = 1 + 0.06 * Math.sin(now / 260);
    const pinching = !!hand.pinch && !SHOT && pinchSelectEnabled();
    const tapping = !!hand.tapDown && !SHOT && tapSelectEnabled();
    const tapPending = !SHOT && tapSelectEnabled() && !hand.tapDown && hand.tapSeq === 1 && now - hand.lastTapAt < DOUBLE_TAP_MS;

    // pinch / proximity ring around the cursor
    const onT = state.settings.pinch;
    const closeAmt = clamp((onT + 0.34 - hand.ratioSmooth) / 0.34, 0, 1);
    const pinchVis = hand.pinch ? 1 : closeAmt;
    if (pinchSelectEnabled() && pinchVis > 0.04 && !SHOT) {
      const rr = lerp(25, 15, pinchVis);
      ctx.strokeStyle = pinching
        ? 'rgba(125,255,170,0.95)'
        : `rgba(255,255,255,${0.2 + 0.6 * pinchVis})`;
      ctx.lineWidth = pinching ? 3 : 2.2;
      ctx.beginPath();
      ctx.arc(x, y, rr, 0, TAU);
      ctx.stroke();
      if (pinching) {
        ctx.fillStyle = 'rgba(125,255,170,0.22)';
        ctx.beginPath();
        ctx.arc(x, y, rr - 1.5, 0, TAU);
        ctx.fill();
      }
    }

    // double-tap feedback: amber while the finger is "pressed down", then a countdown for the 2nd tap
    if (tapping) {
      const amt = clamp(hand.depthSmooth / 0.32 + Math.max(0, hand.pushSmooth) / 0.2, 0, 1);
      const rr = lerp(27, 14, amt);
      ctx.strokeStyle = 'rgba(255,205,110,0.96)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(x, y, rr, 0, TAU);
      ctx.stroke();
      ctx.fillStyle = 'rgba(255,205,110,0.22)';
      ctx.beginPath();
      ctx.arc(x, y, rr - 1.5, 0, TAU);
      ctx.fill();
    } else if (tapPending) {
      const k = clamp(1 - (now - hand.lastTapAt) / DOUBLE_TAP_MS, 0, 1);
      ctx.strokeStyle = 'rgba(255,205,110,0.3)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(x, y, 24, 0, TAU);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255,205,110,0.95)';
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(x, y, 24, -Math.PI / 2, -Math.PI / 2 + TAU * k);
      ctx.stroke();
      ctx.lineCap = 'butt';
    }

    // hold progress ring (V sign)
    if (hand.active && hand.gesture === 'peace' && !hand.gestureFired) {
      const prog = clamp((now - hand.gestureStart) / 760, 0, 1);
      if (prog > 0.04) {
        ctx.strokeStyle = 'rgba(255,255,255,0.22)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(x, y, 27, 0, TAU);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(255,255,255,0.95)';
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.arc(x, y, 27, -Math.PI / 2, -Math.PI / 2 + TAU * prog);
        ctx.stroke();
        ctx.lineCap = 'butt';
      }
    }

    ctx.save();
    ctx.globalAlpha = op;
    ctx.shadowColor = pinching ? 'rgba(125,255,170,0.95)' : tapping ? 'rgba(255,205,110,0.95)' : 'rgba(190,225,255,0.95)';
    ctx.shadowBlur = pinching || tapping ? 24 : 20;
    ctx.fillStyle = pinching ? '#c9ffdc' : tapping ? '#ffe7b3' : '#ffffff';
    ctx.beginPath();
    ctx.arc(x, y, (pinching ? 8.2 : tapping ? 7.8 : 6.6) * pulse, 0, TAU);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = pinching || tapping ? 'rgba(255,255,255,0.95)' : 'rgba(255,255,255,0.85)';
    ctx.beginPath();
    ctx.arc(x - 1.6, y - 1.8, 2.1, 0, TAU);
    ctx.fill();
    ctx.restore();
  }
}

// live calibration meter in Settings (updates only while the settings panel is open)
let lastMeterAt = 0;
function updatePinchMeter(now) {
  if (now - lastMeterAt < 90) return;
  lastMeterAt = now;
  const fill = els.pinchMeterFill;
  const text = els.pinchMeterText;
  const tapText = els.tapMeterText;
  if (tapText) {
    let tt = '–';
    let hot = false;
    if (hand.active) {
      if (hand.tapDown) { tt = 'тап…'; hot = true; }
      else if (hand.tapSeq === 1 && now - hand.lastTapAt < DOUBLE_TAP_MS) { tt = 'тап 1/2'; hot = true; }
      else if (now - hand.tapFiredAt < 900) { tt = 'ГОТОВО ✓'; hot = true; }
    }
    if (tapText.textContent !== tt) tapText.textContent = tt;
    tapText.classList.toggle('hot', hot);
  }
  if (!fill || !text) return;
  if (!hand.active) {
    fill.style.width = '0%';
    fill.classList.remove('hot');
    text.textContent = 'няма ръка';
    return;
  }
  const onT = state.settings.pinch;
  const pct = Math.round(clamp((0.95 - hand.ratioSmooth) / (0.95 - onT), 0, 1) * 100);
  fill.style.width = pct + '%';
  fill.classList.toggle('hot', !!hand.pinch);
  text.textContent = hand.pinch ? 'ЩИПКА ✓' : pct + '%';
}

// ------------------------------------------------------------ demo / screenshot helpers

let shotCursor = null;

function setupShot() {
  document.body.classList.add('shot');
  const bg = PARAMS.get('bg');
  if (bg) {
    els.camFallback.style.background = `#1b2233 url("${bg}") center / cover no-repeat`;
  }
  const shot = SHOT;
  const selectTarget = (pred) => targets.find(pred) || null;

  if (shot === 'lib' || shot === 'lib2') {
    openLibrary('apps');
    setTimeout(() => {
      if (shot === 'lib2') { turnPage(1); }
      setTimeout(() => {
        const t = targets.find((x) => x.action === 'launch' && x.el.classList.contains('lib-item')) || null;
        if (t) { hovered = t; t.el.classList.add('hovered'); setPillContent(t); shotCursor = { x: t.cx + 26, y: t.cy + 18 }; }
      }, 520);
    }, 120);
  } else if (shot === 'win') {
    openLibrary('windows');
    setTimeout(() => {
      const t = targets.find((x) => x.action === 'win-focus') || null;
      if (t) { hovered = t; t.el.classList.add('hovered'); setPillContent(t); shotCursor = { x: t.cx - 60, y: t.cy + 64 }; }
    }, 700);
  } else if (shot === 'set') {
    openSettings();
  } else {
    setTimeout(() => {
      const t = selectTarget((x) => x.action === 'launch' && x.el.classList.contains('tile'));
      if (t) {
        hovered = t;
        t.el.classList.add('hovered');
        setPillContent(t);
        const sc = PARAMS.get('cursor');
        if (sc === 'center') shotCursor = { x: t.cx, y: t.cy };
        else shotCursor = { x: t.cx + 36, y: t.cy + 16 };
        const app = state.appsById.get(t.id);
        if (app && (shot === 'notify' || PARAMS.get('notify'))) {
          const q = quipFor(app);
          const st = styleOf(app);
          showIsland({
            title: q.title, msg: q.msg,
            icon: st.letter ? '' : app.icon, pad: !!st.pad && !st.letter, bg: st.bg,
            letter: (app.name || '?')[0], dur: 60000,
          });
        }
      }
    }, 900);
  }
}

function processShot(now, dt) {
  // fake hand cursor for screenshots
  hand.active = true;
  hand.lastSeen = now;
  hand.opacity = 1;
  hand.hasCursor = true;
  if (SHOT === 'pinch') {
    hand.pinch = true;
    hand.ratioSmooth = 0.26;
  } else {
    hand.pinch = false;
    hand.ratioSmooth = 0.95;
  }
  if (shotCursor) {
    const prev = { x: hand.cur.x, y: hand.cur.y };
    hand.cur.x += (shotCursor.x - hand.cur.x) * Math.min(1, dt / 90);
    hand.cur.y += (shotCursor.y - hand.cur.y) * Math.min(1, dt / 90);
    if (Math.hypot(hand.cur.x - prev.x, hand.cur.y - prev.y) > 0.4) addTrail(hand.cur.x, hand.cur.y, now);
    if (hovered) positionPill(hand.cur.x, hand.cur.y);
  }
  if (SHOT === 'skeleton') drawSkeletonDummy();
}

let skeletonDummy = null;
function drawSkeletonDummy() {
  // place a fake hand skeleton around the centre for ?shot=skeleton
  if (!skeletonDummy) {
    const cx = fx.W * 0.52, cy = fx.H * 0.6;
    skeletonDummy = [
      [cx - 30, cy + 120], [cx + 10, cy + 80], [cx + 36, cy + 52], [cx + 52, cy + 24], [cx + 46, cy + 2],
      [cx + 6, cy + 34], [cx + 16, cy + 2], [cx + 26, cy - 26], [cx + 40, cy - 48],
      [cx + 28, cy + 30], [cx + 46, cy + 2], [cx + 62, cy - 22], [cx + 78, cy - 40],
      [cx + 48, cy + 36], [cx + 72, cy + 12], [cx + 92, cy - 8], [cx + 108, cy - 22],
      [cx + 64, cy + 46], [cx + 88, cy + 30], [cx + 106, cy + 18], [cx + 120, cy + 8],
    ];
  }
  const ctx = fx.ctx;
  ctx.save();
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(110,205,255,0.8)';
  ctx.beginPath();
  for (const [a, b] of HAND_CONNECTIONS) {
    ctx.moveTo(skeletonDummy[a][0], skeletonDummy[a][1]);
    ctx.lineTo(skeletonDummy[b][0], skeletonDummy[b][1]);
  }
  ctx.stroke();
  ctx.fillStyle = '#fff';
  for (const p of skeletonDummy) {
    ctx.beginPath();
    ctx.arc(p[0], p[1], 4, 0, TAU);
    ctx.fill();
  }
  ctx.restore();
}

// ------------------------------------------------------------ main loop

let lastFrame = performance.now();
let lastVideoTime = -1;

function tick(now) {
  const dt = Math.min(60, Math.max(1, now - lastFrame));
  lastFrame = now;

  if (SHOT) {
    processShot(now, dt);
  } else {
    // run hand detection once per new camera frame (skipped in script-driven simulation mode)
    if (!SIM && tracker.landmarker && tracker.videoReady && state.camLive) {
      const v = els.cam;
      if (v.readyState >= 2 && v.videoWidth > 0 && v.currentTime !== lastVideoTime) {
        lastVideoTime = v.currentTime;
        try {
          const res = tracker.landmarker.detectForVideo(v, performance.now());
          processDetection(res, now);
        } catch (e) { /* transient errors are fine */ }
      }
    }
    processHand(now, dt);
  }

  if (state.mode === 'settings') updatePinchMeter(now);
  if (state.mode === 'workspace' && now - lastThumbSyncAt > 1200) {
    lastThumbSyncAt = now;
    syncThumbNow();
  }
  drawFx(now, dt);
  requestAnimationFrame(tick);
}

// ------------------------------------------------------------ events

function bindEvents() {
  // mouse / touch clicks (everything with .hit)
  document.addEventListener('click', (e) => {
    sfx.unlock();
    const star = e.target.closest('.star');
    if (star) {
      e.preventDefault();
      e.stopPropagation();
      toggleFavorite(star.dataset.id, star);
      return;
    }
    const winAct = e.target.closest('.win-act');
    if (winAct) {
      e.preventDefault();
      e.stopPropagation();
      const card = winAct.closest('.win-card');
      if (card) windowAction(winAct.dataset.act, card.dataset.hwnd);
      return;
    }
    const hit = e.target.closest('.hit');
    if (!hit) return;
    const t = {
      el: hit,
      action: hit.dataset.action || '',
      id: hit.dataset.id || '',
      hwnd: hit.dataset.hwnd || '',
      dir: Number(hit.dataset.dir || 0),
      tab: hit.dataset.tab || '',
      url: hit.dataset.url || '',
      label: hit.dataset.label || '',
      sub: hit.dataset.sub || '',
    };
    if (t.action) performAction(t, 'mouse');
  });

  // keyboard: shortcuts + full navigation in the mouse/keyboard edition
  window.addEventListener('keydown', (e) => {
    sfx.unlock();
    if (e.repeat) return;
    const key = e.key;
    const tag = (e.target && e.target.tagName) || '';
    const isSearch = e.target && e.target.id === 'libSearch';
    const isNewTabInput = e.target && e.target.id === 'newTabInput';

    // "Нов таб" box in the workspace
    if (isNewTabInput) {
      if (key === 'Enter') { e.preventDefault(); openNewTabFromInput(); return; }
      if (key === 'Escape') { e.preventDefault(); closeNewTabBox(); return; }
      return;
    }

    if (key === 'Escape') {
      e.preventDefault();
      if (isSearch) els.libSearch.blur();
      if (state.mode !== 'home') closeOverlay();
      return;
    }

    // typing in the library search box
    if (isSearch) {
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        e.preventDefault();
        const list = kbItems();
        if (!list.length) return;
        const cur = list.indexOf(state.kbEl);
        kbHighlight(cur < 0 ? (key === 'ArrowDown' ? list[0] : list[list.length - 1]) : list[cur]);
      } else if (key === 'Enter') {
        e.preventDefault();
        const list = kbItems();
        const target = state.kbEl && list.includes(state.kbEl) ? state.kbEl : list[0];
        kbActive(target);
      } else if (key === 'PageDown') { e.preventDefault(); turnPage(1); }
      else if (key === 'PageUp') { e.preventDefault(); turnPage(-1); }
      return;
    }

    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    // library in the mouse/keyboard edition: arrows select, Enter opens, typing searches
    if (UI_MOUSE && state.mode === 'library') {
      const list = kbItems();
      const cols = state.libTab === 'apps' ? 6 : 2;
      const dirByKey = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
      if (dirByKey[key]) { e.preventDefault(); kbMoveGrid(list, cols, dirByKey[key]); return; }
      if (key === 'Enter' || key === ' ') {
        e.preventDefault();
        const target = state.kbEl && list.includes(state.kbEl) ? state.kbEl : list[0];
        kbActive(target);
        return;
      }
      if (key === 'PageDown') { e.preventDefault(); turnPage(1); return; }
      if (key === 'PageUp') { e.preventDefault(); turnPage(-1); return; }
      if (key === 'Home') { e.preventDefault(); closeOverlay(); return; }
      if (state.libTab === 'apps') {
        if (key === 'Backspace') {
          e.preventDefault();
          if (els.libSearch) { els.libSearch.focus({ preventScroll: true }); setSearch(state.search.slice(0, -1), true); }
          return;
        }
        if (key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          kbTypeChar(key);
          return;
        }
        if (key === 'Tab') {
          e.preventDefault();
          if (els.libSearch) els.libSearch.focus({ preventScroll: true });
          return;
        }
        return;
      }
      if (key === 'a' || key === 'A') { e.preventDefault(); setLibTab('apps'); return; }
    }

    // shortcuts / workspace tabs / home navigation
    if (key === 'a' || key === 'A') { e.preventDefault(); toggleLibrary('apps'); }
    else if (key === 'w' || key === 'W') { e.preventDefault(); toggleWorkspace(); }
    else if (key === 's' || key === 'S') { e.preventDefault(); toggleSettings(); }
    else if (key === 'h' || key === 'H' || key === 'Home') { e.preventDefault(); closeOverlay(); }
    else if (state.mode === 'workspace') {
      if (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'PageUp' || key === 'PageDown') {
        e.preventDefault();
        switchTabBy(key === 'ArrowLeft' || key === 'PageUp' ? -1 : 1);
      } else if (/^[1-9]$/.test(key)) {
        e.preventDefault();
        const wt = state.tabs[Number(key) - 1];
        if (wt) activateTab(wt.id);
      } else if (key === 'n' || key === 'N' || key === '+' || key === '=') {
        e.preventDefault();
        openNewTabBox();
      } else if (key === 'Delete') {
        e.preventDefault();
        const wt = activeTab();
        if (wt) closeTab(wt.id);
      } else if (key === 'Enter') {
        e.preventDefault();
        const wt = activeTab();
        if (wt && wt.type === 'app') focusAppTab(wt);
      }
    }
    else if (UI_MOUSE && state.mode === 'home' && key.startsWith('Arrow')) {
      e.preventDefault();
      kbMoveHome(key === 'ArrowLeft' ? 'left' : key === 'ArrowRight' ? 'right' : key === 'ArrowUp' ? 'up' : 'down');
    } else if (UI_MOUSE && state.mode === 'home' && (key === 'Enter' || key === ' ')) {
      e.preventDefault();
      if (state.kbEl && state.kbEl.isConnected) kbActive(state.kbEl);
      else { const list = kbItems(); if (list.length) kbActive(list[0]); }
    } else if (UI_MOUSE && state.mode === 'home' && /^[1-9]$/.test(key)) {
      e.preventDefault();
      const id = state.favorites[Number(key) - 1];
      const app = id && state.appsById.get(id);
      if (app) {
        const tileEl = document.querySelector(`#home .tile[data-id="${CSS.escape(id)}"]`);
        launchApp(app, tileEl || document.body, 'key');
      }
    } else if (!UI_MOUSE && state.mode === 'library' && (key === 'ArrowRight' || key === 'PageDown')) { e.preventDefault(); turnPage(1); }
    else if (!UI_MOUSE && state.mode === 'library' && (key === 'ArrowLeft' || key === 'PageUp')) { e.preventDefault(); turnPage(-1); }
  });

  // library search box (mouse/keyboard edition)
  if (els.libSearch) {
    els.libSearch.addEventListener('input', () => {
      state.search = els.libSearch.value;
      state.libPage = 0;
      renderLibrary();
    });
    els.libSearch.addEventListener('blur', () => { setTimeout(refreshTargets, 0); });
  }
  if (els.libSearchClear) {
    els.libSearchClear.addEventListener('click', () => {
      state.search = '';
      if (els.libSearch) { els.libSearch.value = ''; els.libSearch.focus({ preventScroll: true }); }
      renderLibrary();
    });
  }

  window.addEventListener('resize', () => {
    fitCanvas();
    clearTimeout(bindEvents._rz);
    bindEvents._rz = setTimeout(() => {
      renderHome();
      if (state.mode === 'library') renderLibrary();
      if (state.mode === 'workspace') { renderWorkspace(); scheduleThumbSoon(); }
      refreshTargets();
    }, 140);
  });

  els.camRetry.addEventListener('click', () => {
    state.autoCam = true;
    startCamera();
  });
  els.camDismiss.addEventListener('click', () => {
    state.autoCam = false;
    stopCamRetry();
    hideCamError();
  });

  document.addEventListener('pointerdown', () => sfx.unlock(), { passive: true });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { setTimeout(() => refreshWindows(), 600); }
  });
}

// ------------------------------------------------------------ boot

async function boot() {
  cacheEls();
  fitCanvas();
  bindEvents();
  bindSettings();
  bindIsland();
  initCameraWatch();
  requestAnimationFrame(tick);

  const setBoot = (t) => { if (els.bootSub) els.bootSub.textContent = t; };
  setBoot(UI_MOUSE ? 'Подготвям интерфейса...' : 'Свързвам се със сървъра...');

  try {
    const data = await api('/api/state');
    state.apps = Array.isArray(data.apps) ? data.apps : [];
    state.favorites = Array.isArray(data.favorites) ? data.favorites : [];
    state.defaultFavorites = Array.isArray(data.defaultFavorites) ? data.defaultFavorites : [];
    state.maxFavorites = data.maxFavorites || 10;
    state.scannedAt = data.scannedAt || 0;
    state.settings = { ...state.settings, ...(data.settings || {}) };
    state.background = data.background || '';
    state.backgroundName = data.backgroundName || '';
    state.appsById = new Map(state.apps.map((a) => [a.id, a]));
    restoreTabs(data.tabs || []);
  } catch (e) {
    setBoot('Няма връзка със сървъра. Стартирай JARVIS OS отново.');
  }

  setBoot(`Зареждам икони (${state.apps.length} програми)...`);
  await analyzeIcons(state.apps);

  buildChips();
  renderHome();
  syncSettingsUI();
  refreshTargets();

  // mouse + keyboard / desktop launcher editions: no camera, no hand model at all
  if (UI_MOUSE) {
    state.booted = true;
    els.boot.classList.add('done');
    applyBackground();
    setStatus('', UI_DESKTOP ? 'JARVIS OS · Работен плот' : 'JARVIS OS · Мишка и клавиатура');
    refreshWindows();
    setInterval(() => {
      if (!document.hidden && !state.launching) refreshWindows();
    }, 3500);
    return;
  }

  // demo / screenshot mode never touches the camera
  if (SHOT) {
    els.boot.classList.add('done');
    state.booted = true;
    setupShot();
    return;
  }

  if (SIM) {
    // script-driven gesture simulation (no camera, no real hand model needed)
    tracker.videoReady = true;
    state.camLive = true;
    els.boot.classList.add('done');
    state.booted = true;
    loadModel().catch(() => {});
    refreshWindows();
    return;
  }

  setBoot('Стартирам камерата и модела за ръце...');
  const t0 = performance.now();
  const camPromise = startCamera();
  // wait for camera to settle (or a few seconds), model keeps loading in parallel
  await Promise.race([camPromise, sleep(6500)]);
  if (!state.camLive && performance.now() - t0 < 500) await sleep(200);
  loadModel().catch(() => {});
  els.boot.classList.add('done');
  state.booted = true;

  refreshWindows();
  setInterval(() => {
    if (!document.hidden && !state.launching) refreshWindows();
  }, 3500);
}

// debug handle (harmless, handy for troubleshooting via devtools)
window.__jarvis = {
  state, hand, tracker,
  get targets() { return targets; },
  get hovered() { return hovered; },
  analyzeLandmarks, classifyGesture,
  debug: {
    inject(lm) { hand.landmarks = lm; hand.lastSeen = performance.now(); },
    refreshTargets,
    openLibrary,
    closeOverlay,
    performAction,
    openWorkspace,
    openWebTab,
    openNewTabBox,
    activateTab,
    closeTab,
    renderWorkspace,
    syncTabsWithWindows,
    syncThumbNow,
    launchApp,
    get webviews() { return webviews; },
    activateTabById(id) { activateTab(id); },
  },
};

boot().catch((e) => {
  console.error('boot failed', e);
  if (els.bootSub) els.bootSub.textContent = 'Грешка при стартиране: ' + (e.message || e);
});
