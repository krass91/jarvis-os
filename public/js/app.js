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
  mode: 'home', // home | library | settings
  libTab: 'apps', // apps | windows
  libPage: 0,
  winPage: 0,
  search: '',
  kbEl: null,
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
    'clip', 'clipVisual', 'clipReader', 'clipArticle', 'clipCaption', 'clipCaptionMeta', 'clipCaptionText', 'clipDots', 'clipCtrl', 'clipPlayBtn', 'clipEnd', 'clipStars', 'clipCard',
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
let islandRingTimer = 0;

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
  el.classList.add('show', 'ring');
  clearTimeout(islandRingTimer);
  islandRingTimer = setTimeout(() => el.classList.remove('ring'), 1800);
  islandTimer = setTimeout(hideIsland, dur);
  if (chime) sfx.chime();
}

function hideIsland() {
  clearTimeout(islandTimer);
  clearTimeout(islandHideTimer);
  clearTimeout(islandRingTimer);
  els.island.classList.remove('show', 'ring');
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
    if (el.closest('#home') && state.mode !== 'home') return;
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
    case 'clip': {
      toggleClip();
      break;
    }
    case 'clip-prev': {
      clipGo(-1);
      showClipCtrl(false);
      break;
    }
    case 'clip-next': {
      clipGo(1);
      showClipCtrl(false);
      break;
    }
    case 'clip-toggle': {
      clipTogglePlay();
      showClipCtrl(false);
      break;
    }
    case 'clip-close': {
      closeClip();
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
  state.launching = true;
  const rect = el.getBoundingClientRect();
  const st = styleOf(app);
  clearHover();
  sfx.launch();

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

  const cx = innerWidth / 2;
  const cy = innerHeight / 2;
  const dx = cx - (rect.left + rect.width / 2);
  const dy = cy - (rect.top + rect.height / 2);
  const big = Math.min(innerWidth, innerHeight) * 0.44;
  const k = Math.max(2.0, big / Math.max(1, rect.width));

  const anim = fly.animate(
    [
      { transform: 'translate(0px, 0px) scale(1)', opacity: 1, offset: 0 },
      { transform: 'translate(0px, 0px) scale(1.2)', opacity: 1, offset: 0.14 },
      { transform: `translate(${dx}px, ${dy}px) scale(${k})`, opacity: 1, offset: 0.62 },
      { transform: `translate(${dx}px, ${dy}px) scale(${k * 1.22})`, opacity: 0, offset: 1 },
    ],
    { duration: 980, easing: 'cubic-bezier(.22,.82,.22,1)', fill: 'forwards' }
  );

  const endFly = () => {
    fly.remove();
    if (original) original.classList.remove('lifting');
  };
  anim.onfinish = endFly;
  setTimeout(endFly, 1200);

  // ripple + flash + burst
  spawnRipple(rect.left + rect.width / 2, rect.top + rect.height / 2, 0.7);
  els.flash.animate(
    [{ opacity: 0 }, { opacity: 0.85, offset: 0.42 }, { opacity: 0 }],
    { duration: 760, delay: 500, easing: 'ease-out' }
  );
  setTimeout(() => {
    spawnBurst(cx, cy, 38);
    spawnRipple(cx, cy, 1.6);
  }, 540);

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
      dur: 4400,
    });
  }, 360);

  // real launch
  postJson('/api/launch', { id: app.id })
    .catch((err) => {
      sfx.error();
      showIsland({
        title: 'Грешка',
        msg: `Не успях да отворя ${app.name}: ${err.message || err}`,
        icon: st.letter ? '' : app.icon,
        pad: !!st.pad && !st.letter,
        bg: st.bg,
        error: true,
        dur: 4600,
      });
    });

  setTimeout(() => {
    state.launching = false;
    state.cooldownUntil = performance.now() + 550;
    setTimeout(() => refreshWindows(), 900);
    setTimeout(() => refreshWindows(), 2600);
  }, 1020);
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
  if (tab !== 'apps' && tab !== 'windows') return;
  if (state.libTab === tab && !opts.force) return;
  state.libTab = tab;
  if (opts.reset) setPage(tab, 0);
  sfx.tick();
  updateDock();
  renderLibrary();
  if (tab === 'windows') refreshWindows(true);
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

// ------------------------------------------------------------ "Новини" clip mode (presentation inside the camera like the video)

// ------------------------------------------------------------ "Новини" clip mode — 1:1 с клипа (Willow / Google Quantum AI)

const CLIP_SCENES = [
  {
    key: 'intro', visual: 'qubits', label: '105 QUBITS · WILLOW',
    kicker: '01 / MEET WILLOW',
    text: 'Google built a chip called Willow. It finished one special test in under five minutes.',
    dur: 6200, anchor: 'a-intro',
  },
  {
    key: 'qubits', visual: 'qubits', label: '105 QUBITS · WILLOW',
    kicker: '02 / 105 QUBITS',
    text: "Those lights represent Willow's 105 quantum bits. Each one is called a qubit.",
    dur: 5200, anchor: 'a-quality',
  },
  {
    key: 'errors', visual: 'check', label: 'ERROR CHECK / ILLUSTRATION',
    kicker: '03 / CATCHING MISTAKES',
    text: 'Qubits are fragile. Google found that using bigger teams of them could help catch more mistakes.',
    dur: 6200, anchor: 'a-ecc',
  },
  {
    key: 'test', visual: 'bars', label: 'SAMPLE FREQUENCIES · ILLUSTRATION',
    kicker: '04 / A SPECIAL TEST',
    text: 'Think of a machine that spits out strings of zeros and ones. The trick is matching how often each pattern appears.',
    dur: 4800, anchor: 'a-rcs',
  },
  {
    key: 'catch', visual: 'check', label: 'ERROR CHECK / ILLUSTRATION',
    kicker: 'JARVIS / How does it catch errors?',
    text: 'Think of teammates checking each other. Extra qubits help spot signs of mistakes without reading the protected answer itself.',
    dur: 8800, anchor: 'a-ecc',
  },
  {
    key: 'qubit', visual: 'bitqubit', label: '',
    kicker: 'JARVIS / What is a qubit?',
    text: 'Think of a tiny light switch. A regular bit is off, zero, or on, one. A qubit can be a blend of both. When you check it, you still get just one answer.',
    dur: 5200, anchor: 'a-quality',
  },
  {
    key: 'blend', visual: 'sphere', label: '50% ZERO / 50% ONE',
    kicker: 'JARVIS / What is a qubit?',
    text: 'Think of a tiny light switch. A regular bit is off, zero, or on, one. A qubit can be a blend of both. When you check it, you still get just one answer.',
    dur: 5600, anchor: 'a-quality',
  },
  {
    key: 'waves', visual: 'waves', label: '',
    kicker: 'JARVIS / Why does that matter?',
    text: "Here's the trick. Those possibilities behave like waves. A quantum computer can make some waves cancel and others grow. For certain problems, that makes the right answer much more likely.",
    dur: 8000, anchor: 'a-quality',
  },
  {
    key: 'waves2', visual: 'waves-settled', label: '',
    kicker: 'JARVIS / Why does that matter?',
    text: "Here's the trick. Those possibilities behave like waves. A quantum computer can make some waves cancel and others grow. For certain problems, that makes the right answer much more likely.",
    dur: 8000, anchor: null,
  },
];
const CLIP_END_MS = 2800;

const CLIP_ARTICLE_HTML = `
<p class="ca-updated" id="a-intro">Last updated: June 12, 2025</p>
<p>Today I’m delighted to announce Willow, our latest quantum chip. Willow has state-of-the-art performance across a number of metrics, enabling two major achievements.</p>
<ul>
  <li>The first is that Willow can reduce errors exponentially as we scale up using <em>more</em> qubits. This cracks a key challenge in quantum error correction that the field has pursued for almost 30 years.</li>
  <li>Second, Willow performed a standard benchmark computation in under five minutes that would take one of today’s fastest supercomputers 10 septillion (that is, 10<sup>25</sup>) years — a number that vastly exceeds the age of the Universe.</li>
</ul>
<p>The Willow chip is a major step on a journey that began over 10 years ago. When I founded Google Quantum AI in 2012, the vision was to build a useful, large-scale quantum computer that could harness quantum mechanics — the “operating system” of nature to the extent we know it today — to benefit society by advancing scientific discovery, developing helpful applications, and tackling some of society's greatest challenges. As part of Google Research, our team has charted a long-term roadmap, and Willow moves us significantly along that path towards commercially relevant applications.</p>
<h3 id="a-ecc">Exponential quantum error correction — below threshold!</h3>
<p>Errors are one of the greatest challenges in quantum computing, since qubits, the units of computation in quantum computers, have a tendency to rapidly exchange information with their environment, making it difficult to protect the information needed to complete a computation. Typically the more qubits you use, the more errors will occur, and the system becomes classical.</p>
<p>Today in Nature, we published results showing that the more qubits we use in Willow, the more we reduce errors, and the more quantum the system becomes. We tested ever-larger arrays of physical qubits, scaling up from a grid of 3x3 encoded qubits, to a grid of 5x5, to a grid of 7x7 — and each time, using our latest advances in quantum error correction, we were able to cut the error rate in half. In other words, we achieved an exponential reduction in the error rate. This historic accomplishment is known in the field as “below threshold” — being able to drive errors down while scaling up the number of qubits. You must demonstrate being below threshold to show real progress on error correction, and this has been an outstanding challenge since quantum error correction was introduced by Peter Shor in 1995.</p>
<p>There are other scientific “firsts” involved in this result as well. For example, it’s also one of the first compelling examples of real-time error correction on a superconducting quantum system — crucial for any useful computation, because if you can’t correct errors fast enough, they ruin your computation before it’s done. And it’s a "beyond breakeven" demonstration, where our arrays of qubits have longer lifetimes than the individual physical qubits do, an unfakable sign that error correction is improving the system overall.</p>
<p>As the first system below threshold, this is the most convincing prototype for a scalable logical qubit built to date. It’s a strong sign that useful, very large quantum computers can indeed be built. Willow brings us closer to running practical, commercially-relevant algorithms that can’t be replicated on conventional computers.</p>
<h3>10 septillion years on one of today’s fastest supercomputers</h3>
<p id="a-rcs">As a measure of Willow’s performance, we used the random circuit sampling (RCS) benchmark. Pioneered by our team and now widely used as a standard in the field, RCS is the classically hardest benchmark that can be done on a quantum computer today. You can think of this as an entry point for quantum computing — it checks whether a quantum computer is doing something that couldn’t be done on a classical computer. Any team building a quantum computer should check first if it can beat classical computers on RCS; otherwise there is strong reason for skepticism that it can tackle more complex quantum tasks. We’ve consistently used this benchmark to assess progress from one generation of chip to the next — we reported Sycamore results in October 2019 and again recently in October 2024.</p>
<p>Willow’s performance on this benchmark is astonishing: It performed a computation in under five minutes that would take one of today’s fastest supercomputers 10<sup>25</sup> or 10 septillion years. If you want to write it out, it’s 10,000,000,000,000,000,000,000,000 years. This mind-boggling number exceeds known timescales in physics and vastly exceeds the age of the universe. It lends credence to the notion that quantum computation occurs in many parallel universes, in line with the idea that we live in a multiverse, a prediction first made by David Deutsch.</p>
<p>Our assessment of how Willow outpaces one of the world’s most powerful classical supercomputers, Frontier, was based on conservative assumptions. For example, we assumed full access to secondary storage, i.e., hard drives, without any bandwidth overhead — a generous and unrealistic allowance for Frontier. Of course, as happened after we announced the first beyond-classical computation in 2019, we expect classical computers to keep improving on this benchmark, but the rapidly growing gap shows that quantum processors are peeling away at a double exponential rate and will continue to vastly outperform classical computers as we scale up.</p>
<h3 id="a-sota">State-of-the-art performance</h3>
<p>Willow was fabricated in our new, state-of-the-art fabrication facility in Santa Barbara — one of only a few facilities in the world built from the ground up for this purpose. System engineering is key when designing and fabricating quantum chips: All components of a chip, such as single and two-qubit gates, qubit reset, and readout, have to be simultaneously well engineered and integrated. If any component lags or if two components don't function well together, it drags down system performance. Therefore, maximizing system performance informs all aspects of our process, from chip architecture and fabrication to gate development and calibration. The achievements we report assess quantum computing systems holistically, not just one factor at a time.</p>
<p id="a-quality">We’re focusing on quality, not just quantity — because just producing larger numbers of qubits doesn’t help if they’re not high enough quality. With 105 qubits, Willow now has best-in-class performance across the two system benchmarks discussed above: quantum error correction and random circuit sampling. Such algorithmic benchmarks are the best way to measure overall chip performance. Other more specific performance metrics are also important; for example, our T1 times, which measure how long qubits can retain an excitation — the key quantum computational resource — are now approaching 100 µs (microseconds). This is an impressive ~5x improvement over our previous generation of chips. If you want to evaluate quantum hardware and compare across platforms, here is a table of key specifications:</p>
`;

const clipState = {
  scene: 0,
  playing: true,
  timer: 0,
  endTimer: 0,
  ending: false,
  built: false,
  visualKey: '',
  scrollAnim: 0,
  ctrlShown: false,
  ctrlTimer: 0,
};

function clipEnsureBuilt() {
  if (clipState.built) return;
  if (els.clipArticle) els.clipArticle.innerHTML = CLIP_ARTICLE_HTML;
  const starBox = document.getElementById('clipStars');
  if (starBox) {
    let h = '';
    let seed = 20241209;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
    for (let i = 0; i < 64; i++) {
      const x = 1 + rnd() * 67;
      const y = 2 + rnd() * 92;
      const sz = 1 + rnd() * 1.9;
      h += `<i style="left:${x.toFixed(2)}%;top:${y.toFixed(2)}%;width:${sz.toFixed(1)}px;height:${sz.toFixed(1)}px;animation-delay:${(rnd() * 4.6).toFixed(2)}s;animation-duration:${(3.4 + rnd() * 3.2).toFixed(2)}s;opacity:${(0.25 + rnd() * 0.5).toFixed(2)}"></i>`;
    }
    starBox.innerHTML = h;
  }
  clipState.built = true;
}

function clipGridHTML(kind) {
  const isQ = kind === 'qubits';
  const cols = isQ ? 15 : 8;
  const rows = isQ ? 7 : 6;
  const pal = ['#eaf6ff', '#9fe4ff', '#8ec2ff', '#c1a8ff', '#eaf6ff', '#7fd8ff'];
  let cells = '';
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      const h1 = (i * 11 + r * 7 + c * 3 + 5) % 23;
      const col = (h1 % 13 === 0) ? '#ffd9ae' : pal[h1 % pal.length];
      const hot = ((c * 7 + r * 5 + i) % 11) < 2;
      const d = (((c * 3 + r * 5) % 19) * 0.19).toFixed(2);
      cells += `<i class="cg-cell${hot ? ' hot' : ''}" style="--d:${d}s;--c:${col};--o:${(0.66 + (h1 % 3) * 0.12).toFixed(2)}"><b></b></i>`;
    }
  }
  if (isQ) {
    return `<div class="cg-wrap"><div class="cg-plane cg-q">${cells}</div></div><div class="clip-vlabel">105 QUBITS · WILLOW</div>`;
  }
  return `<div class="cg-wrap"><div class="cg-plane cg-e">${cells}<div class="cg-cross"><i class="cx-h"></i><i class="cx-v"></i><b></b></div></div></div><div class="clip-vlabel">ERROR CHECK / ILLUSTRATION</div>`;
}

function clipBarsHTML() {
  const heights = [78, 55, 120, 155, 60, 85, 218, 95, 52, 192, 128, 68, 100, 215];
  const baseY = 534;
  const bits = (str, x0, y, cls) =>
    `<text class="cs-bits ${cls}" y="${y}">` +
    str.split('').map((b, i) => `<tspan x="${x0 + i * 29}">${b}</tspan>`).join('') +
    '</text>';
  const bars = heights.map((h, i) => {
    const x = 141 + i * 33.2;
    const y = baseY - h;
    const grad = i % 2 ? 'url(#cbC)' : 'url(#cbV)';
    const glow = i % 2 ? '#4fd8f2' : '#9f7bff';
    return `<g class="cb" style="animation-delay:${(i * 0.14).toFixed(2)}s">
      <rect x="${(x - 7).toFixed(1)}" y="${y}" width="14" height="${h}" rx="7" fill="${glow}" opacity=".5" filter="url(#cbGlow)"/>
      <rect x="${(x - 5).toFixed(1)}" y="${y}" width="10" height="${h}" rx="5" fill="${grad}"/>
      <rect x="${(x - 3.5).toFixed(1)}" y="${y + 3}" width="2.6" height="${h - 6}" rx="1.3" fill="#fff" opacity=".5"/>
    </g>`;
  }).join('');
  return `<svg viewBox="0 0 700 680" class="clip-svg" preserveAspectRatio="xMidYMid meet">
    <defs>
      <filter id="cbGlow" x="-300%" y="-20%" width="700%" height="140%"><feGaussianBlur stdDeviation="5"/></filter>
      <linearGradient id="cbV" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f0e8ff"/><stop offset=".3" stop-color="#b79cff"/><stop offset="1" stop-color="#6e55f2" stop-opacity=".62"/></linearGradient>
      <linearGradient id="cbC" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e6fdff"/><stop offset=".3" stop-color="#66e2f4"/><stop offset="1" stop-color="#22a8d6" stop-opacity=".62"/></linearGradient>
    </defs>
    ${bits('10100101', 268, 178, 'a')}
    ${bits('10110001', 268, 178, 'b')}
    ${bars}
  </svg><div class="clip-vlabel">SAMPLE FREQUENCIES · ILLUSTRATION</div>`;
}

function clipBitQubitHTML() {
  const R = 128, cx = 513, cy = 350, N = 17;
  const mer = [];
  for (let k = 1; k <= N; k++) {
    const rx = R * Math.abs(Math.cos((k / (N + 1)) * Math.PI));
    mer.push(`<ellipse cx="${cx}" cy="${cy}" rx="${rx.toFixed(1)}" ry="${R}" fill="none" stroke="rgba(180,208,255,.55)" stroke-width="1.3"/>`);
  }
  return `<svg viewBox="0 0 700 680" class="clip-svg" preserveAspectRatio="xMidYMid meet">
    <defs>
      <radialGradient id="bqFill" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="rgba(70,130,255,.36)"/><stop offset=".7" stop-color="rgba(40,80,200,.13)"/><stop offset="1" stop-color="rgba(30,60,160,0)"/></radialGradient>
      <radialGradient id="bqDot" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#fff"/><stop offset=".4" stop-color="rgba(150,220,255,.85)"/><stop offset="1" stop-color="rgba(80,150,255,0)"/></radialGradient>
      <filter id="bqGlow" x="-80%" y="-80%" width="260%" height="260%"><feGaussianBlur stdDeviation="3.5"/></filter>
    </defs>
    <g class="bq-bit">
      <circle cx="215" cy="344" r="131" fill="none" stroke="rgba(140,200,255,.16)" stroke-width="1"/>
      <circle cx="215" cy="344" r="118" fill="rgba(18,40,90,.18)" stroke="rgba(140,226,255,.85)" stroke-width="2"/>
      <line x1="215" y1="344" x2="215" y2="458" stroke="#bfeeff" stroke-width="6" opacity=".55" filter="url(#bqGlow)"/>
      <line x1="215" y1="344" x2="215" y2="458" stroke="#eafaff" stroke-width="3" stroke-linecap="round"/>
      <circle cx="215" cy="458" r="12" fill="url(#bqDot)"/>
      <circle cx="215" cy="458" r="4.5" fill="#fff"/>
      <text x="215" y="200" text-anchor="middle" class="cs-small">0</text>
      <text x="215" y="494" text-anchor="middle" class="cs-small">1</text>
      <text x="215" y="544" text-anchor="middle" class="cs-small">BIT</text>
    </g>
    <g class="bq-qubit">
      <circle cx="${cx}" cy="${cy}" r="${R}" fill="url(#bqFill)"/>
      ${mer.join('')}
      <ellipse cx="${cx}" cy="${cy}" rx="${R}" ry="30" fill="none" stroke="rgba(180,208,255,.3)" stroke-width="1.2"/>
      <circle cx="${cx}" cy="${cy}" r="${R}" fill="none" stroke="rgba(190,218,255,.5)" stroke-width="1.4"/>
      <line x1="${cx}" y1="${cy}" x2="${cx + 116}" y2="${cy}" stroke="#bfeeff" stroke-width="6" opacity=".5" filter="url(#bqGlow)"/>
      <line x1="${cx}" y1="${cy}" x2="${cx + 116}" y2="${cy}" stroke="#eafaff" stroke-width="3" stroke-linecap="round"/>
      <circle cx="${cx + 116}" cy="${cy}" r="12" fill="url(#bqDot)"/>
      <circle cx="${cx + 116}" cy="${cy}" r="4.5" fill="#fff"/>
      <text x="${cx}" y="200" text-anchor="middle" class="cs-small">0</text>
      <text x="${cx}" y="510" text-anchor="middle" class="cs-small">1</text>
      <text x="${cx}" y="564" text-anchor="middle" class="cs-small">QUBIT</text>
    </g>
  </svg>`;
}

function clipSphereHTML() {
  const cx = 350, cy = 326, R = 150, N = 30;
  const mer = [];
  for (let k = 1; k < N; k++) {
    const rx = R * Math.sin((k / N) * Math.PI);
    const op = (0.2 + 0.4 * Math.sin((k / N) * Math.PI)).toFixed(2);
    mer.push(`<ellipse cx="${cx}" cy="${cy}" rx="${rx.toFixed(1)}" ry="${R}" fill="none" stroke="rgba(186,212,255,${op})" stroke-width="1.1"/>`);
  }
  const lat = [];
  for (const deg of [-62, -42, -22, 0, 22, 42, 62]) {
    const rad = (deg * Math.PI) / 180;
    const rx = R * Math.cos(rad), ry = rx * 0.2, yy = cy + R * Math.sin(rad);
    lat.push(`<ellipse cx="${cx}" cy="${yy.toFixed(1)}" rx="${rx.toFixed(1)}" ry="${ry.toFixed(1)}" fill="none" stroke="rgba(205,225,255,.34)" stroke-width="1.1"/>`);
  }
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  let specks = '';
  for (let i = 0; i < 46; i++) {
    const a = rnd() * Math.PI * 2, rr = Math.sqrt(rnd()) * R * 0.93;
    const x = cx + Math.cos(a) * rr, y = cy + Math.sin(a) * rr;
    specks += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(0.8 + rnd() * 1.2).toFixed(1)}" fill="rgba(225,240,255,${(0.3 + rnd() * 0.55).toFixed(2)})"/>`;
  }
  return `<svg viewBox="0 0 700 680" class="clip-svg" preserveAspectRatio="xMidYMid meet">
    <defs>
      <radialGradient id="spFill" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="rgba(74,138,255,.48)"/><stop offset=".55" stop-color="rgba(44,92,210,.22)"/><stop offset="1" stop-color="rgba(26,56,150,0)"/></radialGradient>
      <radialGradient id="spDot" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#fff"/><stop offset=".35" stop-color="rgba(165,228,255,.92)"/><stop offset="1" stop-color="rgba(90,160,255,0)"/></radialGradient>
      <filter id="spGlow" x="-80%" y="-80%" width="260%" height="260%"><feGaussianBlur stdDeviation="4"/></filter>
    </defs>
    <g class="sp-globe">
      <circle cx="${cx}" cy="${cy}" r="${R}" fill="url(#spFill)"/>
      ${mer.join('')}
      ${lat.join('')}
      <circle cx="${cx}" cy="${cy}" r="${R}" fill="none" stroke="rgba(200,222,255,.6)" stroke-width="1.6"/>
      ${specks}
      <line x1="${cx}" y1="${cy}" x2="${cx + R}" y2="${cy}" stroke="#c8f0ff" stroke-width="6" opacity=".55" filter="url(#spGlow)"/>
      <line x1="${cx}" y1="${cy}" x2="${cx + R}" y2="${cy}" stroke="#f2fbff" stroke-width="2.6" stroke-linecap="round"/>
      <circle cx="${cx + R}" cy="${cy}" r="15" fill="url(#spDot)"/>
      <circle cx="${cx + R}" cy="${cy}" r="4.5" fill="#fff"/>
    </g>
  </svg><div class="clip-vlabel">50% ZERO / 50% ONE</div>`;
}

function clipWavePath(x0, x1, base, amp, cycles, phase, n = 96) {
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const x = x0 + (x1 - x0) * t;
    const y = base - amp * Math.sin(t * Math.PI * 2 * cycles + phase);
    pts.push(x.toFixed(1) + ' ' + y.toFixed(1));
  }
  return 'M' + pts.join(' L');
}

function clipWavesHTML(settled) {
  const X0 = 118, X1 = 598, T = 266, B = 463;
  const mainTop = clipWavePath(X0, X1, T, 56, 2, 0.25);
  const g1Top = clipWavePath(X0, X1, T, 54, 2, 0.85);
  const g2Top = clipWavePath(X0, X1, T, 48, 2, -0.45);
  const g1Bot = clipWavePath(X0, X1, B, 44, 2, 0.1);
  const g2Bot = clipWavePath(X0, X1, B, 40, 2, Math.PI + 0.1);
  const g3Bot = clipWavePath(X0, X1, B, 34, 2, 0.7);
  return `<svg viewBox="0 0 700 680" class="clip-svg cw-svg${settled ? ' cw-settled' : ''}" preserveAspectRatio="xMidYMid meet">
    <text x="350" y="134" text-anchor="middle" class="cw-lbl">REINFORCE</text>
    <g class="cw-reinforce">
      <path class="cw-ghost" d="${g1Top}" stroke="rgba(168,136,255,.85)" stroke-width="2.6"/>
      <path class="cw-ghost" d="${g2Top}" stroke="rgba(90,205,245,.82)" stroke-width="2.6"/>
      <path class="cw-main cw-halo cw-pulse" d="${mainTop}" stroke="#f4fbff" stroke-width="3.8"/>
    </g>
    <g class="cw-cancel">
      <path class="cw-ghost-b" d="${g1Bot}" stroke="rgba(98,214,246,.85)" stroke-width="2.4"/>
      <path class="cw-ghost-b" d="${g2Bot}" stroke="rgba(186,156,255,.8)" stroke-width="2.4"/>
      <path class="cw-ghost-b" d="${g3Bot}" stroke="rgba(120,200,255,.55)" stroke-width="2"/>
      <path class="cw-flat cw-halo cw-pulse" d="M ${X0} ${B} L ${X1} ${B}" stroke="#f4fbff" stroke-width="3.8"/>
    </g>
    <text x="350" y="548" text-anchor="middle" class="cw-lbl">CANCEL</text>
  </svg>`;
}

function clipVisualHTML(kind) {
  if (kind === 'qubits' || kind === 'check') return clipGridHTML(kind);
  if (kind === 'bars') return clipBarsHTML();
  if (kind === 'bitqubit') return clipBitQubitHTML();
  if (kind === 'sphere') return clipSphereHTML();
  if (kind === 'waves') return clipWavesHTML(false);
  if (kind === 'waves-settled') return clipWavesHTML(true);
  return '';
}

function clipScrollReaderTo(id, animate = true) {
  const reader = els.clipReader;
  if (!reader) return;
  cancelAnimationFrame(clipState.scrollAnim);
  let target = 0;
  if (id) {
    const anchor = document.getElementById(id);
    if (anchor && anchor.offsetParent) target = Math.max(0, anchor.offsetTop - 4);
  }
  const max = Math.max(0, reader.scrollHeight - reader.clientHeight);
  target = Math.min(max, target);
  if (!animate) { reader.scrollTop = target; return; }
  const from = reader.scrollTop;
  const dist = target - from;
  if (Math.abs(dist) < 4) return;
  const dur = Math.min(1500, 380 + Math.abs(dist) * 0.55);
  const t0 = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - t0) / dur);
    const e = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
    reader.scrollTop = from + dist * e;
    if (p < 1) clipState.scrollAnim = requestAnimationFrame(step);
  };
  clipState.scrollAnim = requestAnimationFrame(step);
}

function renderClipScene(opts = {}) {
  const sc = CLIP_SCENES[clipState.scene];
  if (!sc) return;
  if (clipState.visualKey !== sc.visual || opts.force) {
    if (els.clipVisual) els.clipVisual.innerHTML = clipVisualHTML(sc.visual);
    clipState.visualKey = sc.visual;
  }
  const sameCap = !!els.clipCaption.classList.contains('show') &&
    els.clipCaptionMeta.textContent === sc.kicker &&
    els.clipCaptionText.textContent === sc.text;
  if (!sameCap) {
    els.clipCaption.classList.remove('show');
    els.clipCaptionMeta.textContent = sc.kicker;
    els.clipCaptionText.textContent = sc.text;
    void els.clipCaption.offsetWidth;
    els.clipCaption.classList.add('show');
  }
  if (els.clipDots) {
    els.clipDots.innerHTML = CLIP_SCENES.map((_, i) => `<i class="clip-dot${i === clipState.scene ? ' on' : ''}"></i>`).join('');
  }
  if (els.clipPlayBtn) {
    els.clipPlayBtn.textContent = clipState.playing ? '⏸' : '▶';
    els.clipPlayBtn.dataset.label = clipState.playing ? 'Пауза' : 'Пусни';
  }
  if (sc.anchor) clipScrollReaderTo(sc.anchor, true);
}

function stopClipTimer() {
  clearTimeout(clipState.timer);
  clearTimeout(clipState.endTimer);
  clipState.timer = 0;
  clipState.endTimer = 0;
  clipState.ending = false;
  if (els.clipEnd) els.clipEnd.classList.remove('show');
}

function startClipTimer() {
  clearTimeout(clipState.timer);
  clearTimeout(clipState.endTimer);
  clipState.timer = 0;
  clipState.endTimer = 0;
  clipState.ending = false;
  if (els.clipEnd) els.clipEnd.classList.remove('show');
  if (!clipState.playing || state.mode !== 'clip') return;
  const sc = CLIP_SCENES[clipState.scene];
  clipState.timer = setTimeout(() => {
    if (!clipState.playing || state.mode !== 'clip' || clipState.ending) return;
    if (clipState.scene >= CLIP_SCENES.length - 1) clipPlayEnding();
    else {
      clipState.scene++;
      renderClipScene();
      startClipTimer();
    }
  }, sc.dur);
}

function clipPlayEnding() {
  clearTimeout(clipState.timer);
  clearTimeout(clipState.endTimer);
  clipState.timer = 0;
  clipState.ending = true;
  els.clipCaption.classList.remove('show');
  if (els.clipEnd) els.clipEnd.classList.add('show');
  clipState.endTimer = setTimeout(() => {
    if (state.mode !== 'clip' || !clipState.playing) return;
    clipState.ending = false;
    if (els.clipEnd) els.clipEnd.classList.remove('show');
    clipState.scene = 0;
    renderClipScene();
    startClipTimer();
  }, CLIP_END_MS);
}

function clipGo(dir) {
  const n = CLIP_SCENES.length;
  clipState.scene = (clipState.scene + dir + n) % n;
  clipState.playing = true;
  renderClipScene();
  startClipTimer();
  sfx.tick();
}

function clipTogglePlay() {
  if (clipState.ending) {
    clipState.ending = false;
    clearTimeout(clipState.endTimer);
    clipState.endTimer = 0;
    if (els.clipEnd) els.clipEnd.classList.remove('show');
    clipState.playing = true;
    renderClipScene();
    startClipTimer();
    sfx.tick();
    return;
  }
  clipState.playing = !clipState.playing;
  if (els.clipPlayBtn) {
    els.clipPlayBtn.textContent = clipState.playing ? '⏸' : '▶';
    els.clipPlayBtn.dataset.label = clipState.playing ? 'Пауза' : 'Пусни';
  }
  if (clipState.playing) {
    startClipTimer();
  } else {
    clearTimeout(clipState.timer);
    clipState.timer = 0;
  }
  sfx.tick();
}

function showClipCtrl(handDriven) {
  if (state.mode !== 'clip') return;
  const el = els.clipCtrl;
  if (!el) return;
  if (!clipState.ctrlShown) {
    clipState.ctrlShown = true;
    el.classList.add('show');
    refreshTargets();
  }
  clearTimeout(clipState.ctrlTimer);
  clipState.ctrlTimer = 0;
  if (!handDriven) {
    clipState.ctrlTimer = setTimeout(() => hideClipCtrl(false), 2400);
  }
}

function hideClipCtrl(now) {
  clearTimeout(clipState.ctrlTimer);
  clipState.ctrlTimer = 0;
  if (!clipState.ctrlShown) return;
  const finish = () => {
    if (!clipState.ctrlShown) return;
    if (hovered && hovered.el && els.clipCtrl && els.clipCtrl.contains(hovered.el)) return;
    clipState.ctrlShown = false;
    if (els.clipCtrl) els.clipCtrl.classList.remove('show');
    refreshTargets();
  };
  if (now === true) finish();
  else clipState.ctrlTimer = setTimeout(finish, 280);
}

function syncClipCtrl(now) {
  if (state.mode !== 'clip' || UI_MOUSE) return;
  const fresh = hand.hasCursor && hand.lastSeen && (now - hand.lastSeen) < 400;
  const near = fresh && hand.cur.x > innerWidth - Math.min(440, innerWidth * 0.36) && hand.cur.y > innerHeight - 180;
  if (near) {
    if (!clipState.ctrlShown) showClipCtrl(true);
  } else if (clipState.ctrlShown && !(hovered && els.clipCtrl && els.clipCtrl.contains(hovered.el))) {
    hideClipCtrl(true);
  }
}

function openClip() {
  if (state.mode === 'clip') return;
  clipEnsureBuilt();
  clipState.scene = 0;
  clipState.playing = true;
  clipState.ending = false;
  clipState.visualKey = '';
  if (els.clipCaption) els.clipCaption.classList.remove('show');
  if (els.clipCaptionMeta) els.clipCaptionMeta.textContent = '';
  if (els.clipCaptionText) els.clipCaptionText.textContent = '';
  if (els.clipReader) els.clipReader.scrollTop = 0;
  hideClipCtrl(true);
  hideIsland();
  setMode('clip');
  renderClipScene({ force: true });
  startClipTimer();
  sfx.page();
}

function closeClip() {
  stopClipTimer();
  hideClipCtrl(true);
  closeOverlay();
}

function toggleClip() {
  if (state.mode === 'clip') closeClip(); else openClip();
}

// ------------------------------------------------------------ home chrome (dock / status / hint) auto-hide

let chromeTimer = 0;
function setChromeHidden(hidden) {
  const has = document.body.classList.contains('chrome-hidden');
  if (has === hidden) return;
  document.body.classList.toggle('chrome-hidden', hidden);
  refreshTargets();
}
function wakeChrome(ms = 3200) {
  clearTimeout(chromeTimer);
  if (state.mode !== 'home') { setChromeHidden(false); return; }
  setChromeHidden(false);
  chromeTimer = setTimeout(() => {
    if (state.mode !== 'home') return;
    if (hovered) wakeChrome(2200);
    else setChromeHidden(true);
  }, ms);
}

// ------------------------------------------------------------ overlays / modes

function updateDock() {
  document.querySelectorAll('#dock .dock-btn').forEach((b) => {
    const act = b.dataset.action;
    const tab = b.dataset.tab;
    let active = false;
    if (act === 'open-library') active = state.mode === 'library' && state.libTab === tab;
    else if (act === 'clip') active = state.mode === 'clip';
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
  els.settings.classList.toggle('hidden', mode !== 'settings');
  els.clip.classList.toggle('hidden', mode !== 'clip');
  document.body.classList.toggle('clip-open', mode === 'clip');
  if (mode !== 'clip') { stopClipTimer(); hideClipCtrl(true); }
  if (mode === 'home') wakeChrome(4200);
  state.overlayBusyUntil = performance.now() + 420;
  clearHover();
  kbClear();
  updateDock();
  requestAnimationFrame(refreshTargets);
  setTimeout(refreshTargets, 450);
}

function openLibrary(tab = 'apps', opts = {}) {
  if (tab !== 'apps' && tab !== 'windows') tab = 'apps';
  const changedTab = state.libTab !== tab;
  state.libTab = tab;
  if (opts.reset) setPage(tab, 0);
  const wasHome = state.mode === 'home';
  setMode('library');
  updateDock();
  renderLibrary();
  if (wasHome || changedTab) sfx.page();
  if (tab === 'windows') {
    refreshWindows(true);
    if (els.libSearch) els.libSearch.blur();
  } else if (UI_MOUSE) {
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
  if (state.mode === 'library' && state.libTab === tab) closeOverlay();
  else openLibrary(tab, { reset: state.mode !== 'library' });
}

function toggleSettings() {
  if (state.mode === 'settings') closeOverlay();
  else openSettings();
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
let winSig = '';

async function refreshWindows(forceRender = false) {
  if (windowsBusy) return;
  windowsBusy = true;
  try {
    const data = await api('/api/windows');
    const list = Array.isArray(data.windows) ? data.windows : [];
    const sig = list.map((w) => `${w.hwnd}|${w.title}|${w.minimized ? 1 : 0}`).join('~');
    state.windows = list;
    state.windowsLoaded = true;
    state.runningExes = new Set(list.map((w) => String(w.exe || '').toLowerCase()));
    els.tabWinCount.textContent = String(list.length);
    updateRunningDots();
    if (sig !== winSig || forceRender) {
      winSig = sig;
      clampPages();
      if (state.mode === 'library' && state.libTab === 'windows' && !state.launching) renderLibrary();
    }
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
  delegate: 'GPU',
  switching: false,
  modelRetries: 0,
  modelRetryTimer: 0,
  snap: null,
  motion: null,
  cpuTrial: false,
  cpuTrialAt: 0,
  cpuTriedAt: -1e9,
  stats: {
    detects: 0, results: 0, errors: 0, errStreak: 0, lastError: '',
    lastDetectMs: 0, lastResultAt: 0, modelLoads: 0, lastLms: 0, delegate: 'GPU', motion: 0,
  },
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

function handModelOpts(delegate) {
  return {
    baseOptions: { modelAssetPath: '/vendor/hand_landmarker.task', delegate },
    runningMode: 'VIDEO',
    numHands: 1,
    // a bit more tolerant than the defaults: works in normal room light with the hand 40-90 cm away
    minHandDetectionConfidence: 0.35,
    minHandPresenceConfidence: 0.35,
    minTrackingConfidence: 0.4,
  };
}

async function createHandLandmarker(delegate) {
  const vision = await FilesetResolver.forVisionTasks('/vendor/wasm');
  try {
    const lm = await HandLandmarker.createFromOptions(vision, handModelOpts(delegate));
    tracker.delegate = delegate;
    return lm;
  } catch (e) {
    if (delegate !== 'GPU') throw e;
    console.warn('[jarvis] GPU hand model failed, using CPU:', e);
    const lm = await HandLandmarker.createFromOptions(vision, handModelOpts('CPU'));
    tracker.delegate = 'CPU';
    return lm;
  }
}

async function loadModel() {
  if (tracker.landmarker) return tracker.landmarker;
  if (tracker.modelPromise) return tracker.modelPromise;
  tracker.modelPromise = (async () => {
    const lm = await createHandLandmarker(tracker.delegate || 'GPU');
    tracker.landmarker = lm;
    tracker.stats.modelLoads++;
    tracker.stats.delegate = tracker.delegate;
    tracker.stats.errStreak = 0;
    state.modelReady = true;
    return lm;
  })();
  try {
    return await tracker.modelPromise;
  } catch (e) {
    tracker.modelPromise = null;
    throw e;
  }
}

// Copy the current camera frame onto a 2D canvas. Feeding MediaPipe a plain canvas
// (instead of the <video> texture) is much more reliable with hardware-decoded cameras
// and every GPU driver in Electron.
function grabHandFrame(v) {
  const s = tracker.snap || (tracker.snap = {});
  const vw = v.videoWidth || 640, vh = v.videoHeight || 360;
  const maxW = 960;
  let w = vw, h = vh;
  if (vw > maxW) { w = maxW; h = Math.round((vh * maxW) / vw); }
  if (!s.canvas) {
    s.canvas = document.createElement('canvas');
    s.ctx = s.canvas.getContext('2d');
  }
  if (s.w !== w || s.h !== h) {
    s.canvas.width = w;
    s.canvas.height = h;
    s.w = w;
    s.h = h;
  }
  try {
    s.ctx.drawImage(v, 0, 0, w, h);
  } catch {
    return null;
  }
  return s.canvas;
}

// Cheap scene-motion check (32x18 thumbnail diff) used only to decide whether a silent
// GPU delegate should be re-tried on CPU (a still empty room must not trigger it).
function frameMotion(canvas, now) {
  const m = tracker.motion || (tracker.motion = { canvas: null, ctx: null, prev: null, lastAt: 0, value: 0 });
  if (!m.canvas) {
    m.canvas = document.createElement('canvas');
    m.canvas.width = 32;
    m.canvas.height = 18;
    m.ctx = m.canvas.getContext('2d', { willReadFrequently: true });
  }
  if (now - m.lastAt < 100) return m.value > 2.2;
  m.lastAt = now;
  try {
    m.ctx.drawImage(canvas, 0, 0, 32, 18);
  } catch {
    return false;
  }
  const cur = m.ctx.getImageData(0, 0, 32, 18).data;
  let diff = 0;
  if (m.prev) {
    for (let i = 0; i < cur.length; i += 4) {
      diff += Math.abs(cur[i] - m.prev[i]) + Math.abs(cur[i + 1] - m.prev[i + 1]) + Math.abs(cur[i + 2] - m.prev[i + 2]);
    }
    diff /= (cur.length / 4) * 3;
  }
  m.prev = cur;
  m.value = diff;
  tracker.stats.motion = +diff.toFixed(2);
  return diff > 2.2;
}

// Rebuild the detector on another delegate (e.g. GPU stopped working on some Intel/AMD
// drivers in Electron, or the GPU path silently returns nothing on camera frames).
async function switchHandDelegate(delegate, opts = {}) {
  if (tracker.switching) return;
  tracker.switching = true;
  try {
    const old = tracker.landmarker;
    tracker.landmarker = null;
    tracker.modelPromise = null;
    try { if (old && typeof old.close === 'function') old.close(); } catch { /* ignore */ }
    tracker.delegate = delegate;
    tracker.stats.delegate = delegate;
    await loadModel(); // falls back to CPU by itself if a GPU model cannot be created
    const st = tracker.stats;
    st.detects = 0;
    st.errors = 0;
    st.errStreak = 0;
    st.lastResultAt = 0;
    console.warn('[jarvis] hand delegate now:', tracker.delegate, opts.reason || '');
    if (state.camLive && !state.modelReady) state.modelReady = true;
    if (state.camLive) setStatus('live', 'JARVIS OS · Готов съм');
    updateCamInfo();
  } catch (e) {
    tracker.stats.lastError = 'delegate ' + delegate + ' failed: ' + ((e && e.message) || e);
    console.warn('[jarvis] delegate switch failed', e);
  } finally {
    tracker.switching = false;
  }
}

function switchHandToCpu(opts = {}) {
  tracker.cpuTrial = !!(opts && opts.trial);
  tracker.cpuTrialAt = tracker.cpuTrial ? performance.now() : 0;
  if (!tracker.cpuTrial) tracker.cpuTriedAt = performance.now();
  return switchHandDelegate('CPU', { reason: opts.reason || 'GPU failed -> CPU' });
}

function handDiag() {
  const v = els.cam || {};
  const now = performance.now();
  const st = tracker.stats;
  return {
    camLive: !!state.camLive,
    modelReady: !!state.modelReady,
    delegate: tracker.delegate,
    switching: !!tracker.switching,
    modelLoads: st.modelLoads,
    videoReady: !!tracker.videoReady,
    readyState: v.readyState || 0,
    vw: v.videoWidth || 0,
    vh: v.videoHeight || 0,
    paused: !!v.paused,
    ended: !!v.ended,
    t: +((v.currentTime || 0).toFixed(2)),
    detects: st.detects,
    results: st.results,
    errors: st.errors,
    errStreak: st.errStreak,
    lastError: st.lastError,
    lastDetectMs: st.lastDetectMs,
    motion: st.motion,
    cpuTrial: !!tracker.cpuTrial,
    lastResultAgo: st.lastResultAt ? Math.round(now - st.lastResultAt) : -1,
    lastLms: st.lastLms,
    handActive: !!hand.active,
    opacity: +hand.opacity.toFixed(2),
    hasCursor: !!hand.hasCursor,
    cur: { x: Math.round(hand.cur.x), y: Math.round(hand.cur.y) },
    lastSeenAgo: hand.lastSeen ? Math.round(now - hand.lastSeen) : -1,
    mode: state.mode,
  };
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
    // playback must not block the model load (play() can resolve slowly on some camera drivers)
    try {
      const pp = els.cam.play();
      if (pp && typeof pp.catch === 'function') pp.catch(() => {});
    } catch { /* autoplay */ }
    document.body.classList.add('cam-live');
    setStatus('live', 'JARVIS OS · Камерата е включена');
    listCameras().catch(() => {});

    tracker.modelRetries = 0;
    startHandModel();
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

function startHandModel() {
  clearTimeout(tracker.modelRetryTimer);
  tracker.modelRetryTimer = 0;
  if (!state.camLive || tracker.landmarker || tracker.switching) return;
  loadModel()
    .then(() => {
      tracker.modelRetries = 0;
      if (state.camLive) setStatus('live', 'JARVIS OS · Готов съм');
      updateCamInfo();
    })
    .catch((err) => {
      console.warn('model error', err);
      tracker.stats.lastError = 'model: ' + ((err && err.message) || err);
      setStatus('err', 'JARVIS OS · Моделът не се зареди');
      updateCamInfo();
      tracker.modelRetries++;
      if (tracker.modelRetries <= 6) {
        tracker.modelRetryTimer = setTimeout(() => {
          if (state.camLive) startHandModel(); else updateCamInfo();
        }, 2500);
        if (tracker.modelRetries === 1) {
          showIsland({
            title: 'JARVIS',
            msg: 'Моделът за ръце се зарежда отново… Можеш да управляваш и с мишката.',
            error: true,
            dur: 3000,
          });
        }
      } else {
        showIsland({
          title: 'JARVIS',
          msg: 'Не успях да заредя модела за ръце. Можеш да управляваш с мишката.',
          error: true,
          dur: 4200,
        });
      }
    });
}

function updateCamInfo() {
  if (!els.setCamInfo) return;
  const cams = state.camDevices || [];
  const physical = cams.filter((c) => !c.virtual);
  const virtual = cams.filter((c) => c.virtual);
  const active = tracker.activeTrack && tracker.stream ? tracker.activeTrack.label : '';
  if (state.camLive) {
    if (!state.modelReady) {
      els.setCamInfo.textContent = `Свързана: ${active || 'камера'} · зареждам модела за ръце...`;
    } else {
      const handSeen = tracker.stats.results > 0 && performance.now() - tracker.stats.lastResultAt < 1600;
      const dev = tracker.delegate === 'CPU' ? 'CPU' : 'GPU';
      els.setCamInfo.textContent = `Свързана: ${active || 'камера'} · моделът за ръце работи (${dev}) · ${handSeen ? 'ръката е открита ✓' : 'чакам ръка в кадър...'}`;
    }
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
    // short grace: keep the last landmarks for a few frames so one missed detection
    // does not make the cursor blink or freeze; drop the hand after ~0.2s
    if (hand.landmarks && now - hand.lastSeen > 150) hand.landmarks = null;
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
  tracker.stats.results++;
  tracker.stats.lastResultAt = now;
  tracker.stats.lastLms = lm.length;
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
    const dx = tx - hand.cur.x;
    const dy = ty - hand.cur.y;
    const dist = Math.hypot(dx, dy);
    // fast finger sweeps catch up quickly, small hand jitter stays silky smooth
    const k = Math.min(0.92, dist > W * 0.035 ? a * 2.1 : a);
    hand.cur.x += dx * k;
    hand.cur.y += dy * k;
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
      }
    }
  } else if (!hand.pinch) {
    hand.pinchTarget = null;
    hand.pinchActivated = false;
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
      // self-heal: if the feed stalls/pauses, ask it to play again (max once per 1.5s)
      if (v.paused && v.readyState >= 2 && now - (tracker.lastPlayKick || 0) > 1500) {
        tracker.lastPlayKick = now;
        try {
          const pp = v.play();
          if (pp && typeof pp.catch === 'function') pp.catch(() => {});
        } catch { /* ignore */ }
      }
      if (v.readyState >= 2 && v.videoWidth > 0 && v.currentTime !== lastVideoTime) {
        lastVideoTime = v.currentTime;
        const frame = grabHandFrame(v);
        if (frame) {
          const tDet = performance.now();
          try {
            const res = tracker.landmarker.detectForVideo(frame, tDet);
            const st = tracker.stats;
            st.detects++;
            st.errStreak = 0;
            st.lastDetectMs = Math.round(performance.now() - tDet);
            processDetection(res, now);
            if (tracker.delegate === 'GPU' && !tracker.cpuTrial && st.results === 0 && st.detects >= 100) {
              // moving scene + ~100 analysed frames + zero hands: the GPU path may be returning
              // empty results for camera frames on this driver -> try the CPU delegate once
              if (now - tracker.cpuTriedAt > 120000 && frameMotion(frame, now)) {
                tracker.cpuTriedAt = now;
                switchHandToCpu({ trial: true, reason: 'GPU silent on moving scene -> CPU trial' });
              }
            } else if (tracker.delegate === 'CPU' && tracker.cpuTrial) {
              if (st.results > 0) {
                tracker.cpuTrial = false; // CPU sees the hand -> stay on CPU
                console.warn('[jarvis] CPU delegate finds hands, staying on CPU');
              } else if (st.detects >= 90 && now - tracker.cpuTrialAt > 9000) {
                tracker.cpuTrial = false;
                tracker.cpuTriedAt = now;
                console.warn('[jarvis] CPU trial found no hands, back to GPU');
                switchHandDelegate('GPU', { reason: 'CPU trial ended' });
              }
            }
          } catch (e) {
            const st = tracker.stats;
            st.errors++;
            st.errStreak++;
            st.lastError = String((e && e.message) || e).slice(0, 240);
            // GPU delegate can die mid-stream (driver / WebGL context) -> rebuild on CPU automatically
            if (st.errStreak >= 3 && tracker.delegate !== 'CPU') switchHandToCpu({ reason: 'GPU detect error' });
          }
        }
      }
    }
    processHand(now, dt);
  }

  if (state.mode === 'settings') {
    updatePinchMeter(now);
    if (now - (hand._camInfoAt || 0) > 500) {
      hand._camInfoAt = now;
      updateCamInfo();
    }
  }
  if (state.mode === 'clip') syncClipCtrl(now);
  else if (!UI_MOUSE && state.mode === 'home' && hand.hasCursor && (now - hand.lastSeen) < 420 && hand.cur.y > innerHeight * 0.82) wakeChrome(2600);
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
      label: hit.dataset.label || '',
      sub: hit.dataset.sub || '',
    };
    if (t.action) performAction(t, 'mouse');
  });

  // keyboard: shortcuts + full navigation in the mouse/keyboard edition
  window.addEventListener('keydown', (e) => {
    sfx.unlock();
    if (state.mode === 'home') wakeChrome(4200);
    if (e.repeat) return;
    const key = e.key;
    const tag = (e.target && e.target.tagName) || '';
    const isSearch = e.target && e.target.id === 'libSearch';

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

    // "Новини" clip mode: Space = pause/play, ←/→ = scene, Esc = back
    if (state.mode === 'clip') {
      if (key === ' ' || key === 'Spacebar') { e.preventDefault(); clipTogglePlay(); return; }
      if (key === 'ArrowRight' || key === 'PageDown') { e.preventDefault(); clipGo(1); return; }
      if (key === 'ArrowLeft' || key === 'PageUp') { e.preventDefault(); clipGo(-1); return; }
    }

    // home / settings shortcuts
    if (key === 'a' || key === 'A') { e.preventDefault(); toggleLibrary('apps'); }
    else if (key === 'w' || key === 'W') { e.preventDefault(); toggleLibrary('windows'); }
    else if (key === 's' || key === 'S') { e.preventDefault(); toggleSettings(); }
    else if (key === 'n' || key === 'N') { e.preventDefault(); toggleClip(); }
    else if (key === 'h' || key === 'H' || key === 'Home') { e.preventDefault(); closeOverlay(); }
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
      if (state.mode === 'clip') { const sc = CLIP_SCENES[clipState.scene]; if (sc && sc.anchor) clipScrollReaderTo(sc.anchor, false); }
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

  window.addEventListener('pointermove', () => {
    if (state.mode === 'home') wakeChrome(3400);
    else if (state.mode === 'clip') showClipCtrl(false);
  }, { passive: true });
  window.addEventListener('pointerdown', () => {
    sfx.unlock();
    if (state.mode === 'home') wakeChrome(3400);
    else if (state.mode === 'clip') showClipCtrl(false);
  }, { passive: true });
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
  } catch (e) {
    setBoot('Няма връзка със сървъра. Стартирай JARVIS OS отново.');
  }

  setBoot(`Зареждам икони (${state.apps.length} програми)...`);
  await analyzeIcons(state.apps);

  renderHome();
  syncSettingsUI();
  refreshTargets();
  wakeChrome(4600);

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
    openClip,
    closeClip,
    clipGo,
    clipTogglePlay,
    clipShowCtrl() { showClipCtrl(false); },
    showIsland,
    clipGoto(i) { clipState.scene = ((i % CLIP_SCENES.length) + CLIP_SCENES.length) % CLIP_SCENES.length; clipState.playing = false; renderClipScene(); },
    get clipScene() { return clipState.scene; },
    get clipCtrlShown() { return clipState.ctrlShown; },
    handDiag,
    switchHandToCpu,
    retryModel() { tracker.modelRetries = 0; startHandModel(); },
  },
};

boot().catch((e) => {
  console.error('boot failed', e);
  if (els.bootSub) els.bootSub.textContent = 'Грешка при стартиране: ' + (e.message || e);
});
