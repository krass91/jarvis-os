#!/usr/bin/env node
'use strict';

/*
 * JARVIS OS - gesture launcher for your own installed Windows programs.
 * Zero-dependency Node.js server:
 *   - serves the web UI (public/)
 *   - enumerates installed programs + extracts their real icons (bin/JarvisHelper.exe)
 *   - launches programs and controls their windows
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync, execFile } = require('child_process');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const DATA = process.env.JARVIS_DATA || path.join(ROOT, 'data');
const ICONS = path.join(DATA, 'icons');
const BIN = path.join(ROOT, 'bin');
const HELPER_EXE = path.join(BIN, 'JarvisHelper.exe');
const HELPER_SRC = path.join(ROOT, 'helper', 'JarvisHelper.cs');
const APPS_FILE = path.join(DATA, 'apps.json');
const CONFIG_FILE = path.join(DATA, 'config.json');

const EMBEDDED = require.main !== module;
const IS_ELECTRON = process.env.JARVIS_ELECTRON === '1';
const ARGS = process.argv.slice(2).filter((a) => ['--no-open', '--rescan', '--windowed'].includes(a));
const NO_OPEN = ARGS.includes('--no-open');
const RESCAN_FLAG = ARGS.includes('--rescan');

let resolveReady;
const readyPromise = new Promise((resolve) => { resolveReady = resolve; });

const DEFAULT_SETTINGS = {
  gain: 1.8,
  pinch: 0.42,
  pinchPair: 'thumb-middle',
  selectMode: 'both',
  cursorFinger: 'index',
  smooth: 0.32,
  skeleton: false,
  sound: true,
  bgDim: 25,
  bgBlur: 0,
};

const MAX_FAVORITES = 10;

const state = {
  apps: [],
  scannedAt: 0,
  config: { favorites: null, settings: { ...DEFAULT_SETTINGS }, background: null, backgroundName: '', tabs: [] },
  windowsCache: { at: 0, items: [] },
  port: 0,
  scanPromise: null,
  lastThumbReply: '',
};

// ---------------------------------------------------------------- helpers

function log(...a) {
  console.log('[jarvis]', ...a);
}

function ensureDirs() {
  for (const d of [DATA, ICONS, BIN]) fs.mkdirSync(d, { recursive: true });
}

function findCsc() {
  const win = process.env.WINDIR || 'C:\\Windows';
  const cands = [
    path.join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(win, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  return cands.find((p) => fs.existsSync(p));
}

function ensureHelper(force) {
  if (!force && fs.existsSync(HELPER_EXE) && fs.existsSync(HELPER_SRC)) {
    if (fs.statSync(HELPER_EXE).mtimeMs >= fs.statSync(HELPER_SRC).mtimeMs) return true;
  }
  const csc = findCsc();
  if (!csc) {
    console.error('[jarvis] csc.exe (.NET Framework) not found - cannot build helper');
    return false;
  }
  if (!fs.existsSync(HELPER_SRC)) return false;
  log('Компилирам Windows helper...');
  const r = spawnSync(
    csc,
    [
      '/nologo', '/optimize+', '/target:exe', '/out:' + HELPER_EXE,
      '/r:System.dll', '/r:System.Core.dll', '/r:System.Drawing.dll', '/r:System.Web.Extensions.dll',
      HELPER_SRC,
    ],
    { encoding: 'utf8', windowsHide: true }
  );
  if (r.status !== 0) {
    console.error('[jarvis] helper build failed:', r.stdout || '', r.stderr || '');
    return false;
  }
  return true;
}

function runHelper(args, timeout = 45000) {
  return new Promise((resolve, reject) => {
    execFile(
      HELPER_EXE,
      args,
      { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error((stderr || err.message || 'helper error').trim()));
        resolve((stdout || '').trim());
      }
    );
  });
}

// ---------------------------------------------------------------- apps & config

function loadAppsCache() {
  try {
    if (!fs.existsSync(APPS_FILE)) return false;
    const raw = JSON.parse(fs.readFileSync(APPS_FILE, 'utf8'));
    if (!raw || !Array.isArray(raw.apps) || !raw.apps.length) return false;
    // if the cache no longer matches this machine (moved folder / other PC), rescan
    let missing = 0;
    for (const a of raw.apps) {
      if (!a || !a.launch) { missing++; continue; }
      if (String(a.launch).startsWith('shell:')) continue;
      if (!fs.existsSync(a.launch)) missing++;
    }
    if (missing > Math.max(3, raw.apps.length * 0.3)) return false;
    state.apps = raw.apps;
    state.scannedAt = raw.scannedAt || 0;
    return true;
  } catch {
    return false;
  }
}

async function scanApps() {
  if (!ensureHelper(false)) throw new Error('Липсва Windows helper (csc.exe)');
  const t0 = Date.now();
  const out = await runHelper(['list-apps', ICONS], 90000);
  let raw;
  try {
    raw = JSON.parse(out);
  } catch {
    throw new Error('Невалиден отговор от helper: ' + out.slice(0, 200));
  }
  if (!Array.isArray(raw)) throw new Error('Неочакван отговор от helper');
  const apps = raw
    .filter((a) => a && a.id && a.name && a.launch)
    .map((a) => ({
      id: String(a.id),
      name: String(a.name),
      launch: String(a.launch),
      exe: String(a.exe || ''),
      icon: a.icon ? '/icons/' + a.icon : '',
      source: String(a.source || ''),
    }));
  state.apps = apps;
  state.scannedAt = Date.now();
  fs.writeFileSync(APPS_FILE, JSON.stringify({ scannedAt: state.scannedAt, apps }, null, 1), 'utf8');
  log(`Открити ${apps.length} програми за ${Date.now() - t0} ms`);
  return apps;
}

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      state.config = {
        favorites: Array.isArray(raw.favorites) ? raw.favorites.filter((x) => typeof x === 'string') : null,
        settings: { ...DEFAULT_SETTINGS, ...(raw.settings || {}) },
        background: typeof raw.background === 'string' ? raw.background : null,
        backgroundName: typeof raw.backgroundName === 'string' ? raw.backgroundName : '',
        tabs: Array.isArray(raw.tabs) ? raw.tabs : [],
      };
      if (state.config.background && !/^background\.(png|jpg|jpeg|webp|gif|bmp)$/i.test(state.config.background)) {
        state.config.background = null;
      }
    }
  } catch {
    state.config = { favorites: null, settings: { ...DEFAULT_SETTINGS }, background: null, backgroundName: '', tabs: [] };
  }
}

// tabs of the "Прозорци" workspace (web pages + native apps kept open like browser tabs)
function sanitizeTabs(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const t of input) {
    if (!t || typeof t !== 'object') continue;
    if (t.type !== 'web' && t.type !== 'app') continue;
    if (out.length >= 20) break;
    if (t.type === 'web') {
      const url = String(t.url || '');
      if (!/^https?:\/\//i.test(url) || url.length > 2000) continue;
      out.push({ type: 'web', title: String(t.title || url).slice(0, 160), url, icon: String(t.icon || '').slice(0, 500) });
    } else {
      const appId = String(t.appId || '');
      if (!/^[a-zA-Z0-9_-]{1,40}$/.test(appId)) continue;
      out.push({ type: 'app', title: String(t.title || 'Програма').slice(0, 80), appId, icon: String(t.icon || '').slice(0, 300) });
    }
  }
  return out;
}

// desktop launcher background image (stored inside the portable data folder)
const BG_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp' };

function bgFilePath() {
  const f = state.config.background;
  if (!f || !/^background\.(png|jpg|jpeg|webp|gif|bmp)$/i.test(f)) return null;
  const p = path.join(DATA, f);
  return fs.existsSync(p) ? p : null;
}

function bgUrl() {
  const p = bgFilePath();
  if (!p) return '';
  try {
    return '/api/background?v=' + Math.floor(fs.statSync(p).mtimeMs);
  } catch {
    return '';
  }
}

function removeBackgroundFiles() {
  try {
    for (const f of fs.readdirSync(DATA)) {
      if (/^background\.(png|jpg|jpeg|webp|gif|bmp)$/i.test(f)) fs.rmSync(path.join(DATA, f), { force: true });
    }
  } catch { /* ignore */ }
}

function saveConfig() {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(state.config, null, 1), 'utf8');
  } catch (e) {
    log('config write failed', e.message);
  }
}

const FAVORITE_PRIORITY = [
  /^chatgpt$/i, /^claude$/i, /^perplexity$/i, /microsoft edge/i, /visual studio code/i,
  /^opencode$/i, /^telegram$/i, /^steam$/i, /^obsidian$/i, /^viber$/i,
  /^potplayer/i, /^ollama$/i, /^anydesk$/i, /^obs studio$/i, /^stremio$/i,
  /^gemini$/i, /^qwen/i, /^comet$/i, /^7-zip file manager$/i, /^notepad$|^бележник$/i,
  /^калкулатор$|^calculator$/i, /^терминал$|^terminal$/i, /^paint$|^рисуване$/i,
  /^настройки$|^settings$/i, /^xbox$/i, /^epic games/i, /geforce now/i, /^moviebox$/i,
  /^iptvnator$/i, /^stremio/i, /^balabolka$/i, /^speaktext$/i,
];

function defaultFavorites() {
  const ids = [];
  const apps = state.apps;
  for (const re of FAVORITE_PRIORITY) {
    const hit = apps.find((a) => re.test(a.name) && !ids.includes(a.id));
    if (hit) {
      ids.push(hit.id);
      if (ids.length >= 9) break;
    }
  }
  if (ids.length < 9) {
    for (const a of apps) {
      if (!ids.includes(a.id)) {
        ids.push(a.id);
        if (ids.length >= 9) break;
      }
    }
  }
  return ids;
}

function effectiveFavorites() {
  const existing = new Set(state.apps.map((a) => a.id));
  const base = state.config.favorites == null ? defaultFavorites() : state.config.favorites;
  return base.filter((id) => existing.has(id)).slice(0, MAX_FAVORITES);
}

// ---------------------------------------------------------------- windows

async function listWindows(useCache = true) {
  const now = Date.now();
  if (useCache && now - state.windowsCache.at < 1200) return state.windowsCache.items;
  try {
    const out = await runHelper(['list-windows', ICONS], 20000);
    const raw = JSON.parse(out);
    const items = (Array.isArray(raw) ? raw : []).map((w) => {
      let icon = w.icon ? '/icons/' + w.icon : '';
      const exe = String(w.exe || '');
      const title = String(w.title || '');
      if (!exe) {
        // UWP window (hosted by ApplicationFrameHost): borrow the icon of the matching Store app
        const lower = title.toLowerCase();
        const match = state.apps.find(
          (a) => a.source === 'uwp' && a.icon && (a.name.toLowerCase() === lower || (a.name.length >= 4 && lower.includes(a.name.toLowerCase())))
        );
        if (match) icon = match.icon;
      }
      return {
        hwnd: String(w.hwnd),
        title,
        exe,
        icon,
        minimized: !!w.minimized,
      };
    });
    state.windowsCache = { at: Date.now(), items };
    return items;
  } catch (e) {
    return state.windowsCache.items || [];
  }
}

async function focusLaunchedWindow(app, attempts = 2) {
  if (!app || !app.exe) return;
  const target = app.exe.toLowerCase();
  for (let i = 0; i < attempts; i++) {
    await new Promise((r) => setTimeout(r, i === 0 ? 1600 : 2400));
    try {
      const out = await runHelper(['list-windows', ICONS], 15000);
      const raw = JSON.parse(out);
      const hit = (Array.isArray(raw) ? raw : []).find((w) => String(w.exe || '').toLowerCase() === target);
      if (hit) {
        await runHelper(['window', 'focus', String(hit.hwnd)], 8000).catch(() => {});
        return;
      }
    } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------- embedded launch + DWM thumbnails

function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function launchAppEmbedded(app) {
  state.windowsCache.at = 0;
  const before = await listWindows(false);
  const beforeSet = new Set(before.map((w) => String(w.hwnd)));
  const out = await runHelper(['launch', app.launch], 20000);
  const parsed = JSON.parse(out || '{}');
  if (parsed.ok === false) throw new Error(parsed.error || 'launch failed');
  state.windowsCache.at = 0;
  const base = String(app.exe || '').replace(/\.exe$/i, '').toLowerCase();
  const nameLower = String(app.name || '').toLowerCase();
  let found = null;
  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    await sleepMs(300);
    let list = [];
    try { list = await listWindows(false); } catch { list = []; }
    state.windowsCache.at = 0;
    const fresh = list.filter((w) => !beforeSet.has(String(w.hwnd)));
    if (base) found = fresh.find((w) => String(w.exe || '').toLowerCase() === base) || null;
    if (!found) found = fresh.find((w) => String(w.title || '').trim().length > 0) || null;
    if (found) break;
  }
  if (!found) {
    // maybe the app was already running: borrow its existing window
    if (base) found = before.find((w) => String(w.exe || '').toLowerCase() === base) || null;
    if (!found && !base) {
      found = before.find((w) => {
        const t = String(w.title || '').toLowerCase();
        return t.length > 1 && (t.includes(nameLower) || nameLower.includes(t));
      }) || null;
    }
  }
  const lowerAndFocus = async (hwnd) => {
    try { await runHelper(['lower', hwnd], 5000); } catch { /* ignore */ }
    try { await runHelper(['focus-pid', String(process.pid)], 5000); } catch { /* ignore */ }
  };
  if (found) {
    const hwnd = String(found.hwnd);
    if (IS_ELECTRON) {
      // beware: runHelper is sync-ish over async execFile; helpers can run in parallel safely here
      await lowerAndFocus(hwnd);
      setTimeout(() => { lowerAndFocus(hwnd); }, 900);
      setTimeout(() => { lowerAndFocus(hwnd); }, 1900);
    }
    return { hwnd, title: found.title || app.name };
  }
  if (IS_ELECTRON) {
    try { await runHelper(['focus-pid', String(process.pid)], 5000); } catch { /* ignore */ }
  }
  return { hwnd: '', title: app.name };
}

let thumbProc = null;
function ensureThumbHost() {
  if (!IS_ELECTRON) return null;
  if (thumbProc && !thumbProc.killed && thumbProc.exitCode === null) return thumbProc;
  if (!ensureHelper(false)) return null;
  try {
    const child = spawn(HELPER_EXE, ['thumbhost', String(process.pid)], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    child.stdout.on('data', (d) => {
      const s = String(d || '').trim();
      if (!s) return;
      state.lastThumbReply = s.split('\n').pop().slice(0, 200);
      if (s.startsWith('ERR')) log('thumb:', s);
    });
    child.on('exit', () => { if (thumbProc === child) thumbProc = null; });
    child.on('error', () => { if (thumbProc === child) thumbProc = null; });
    thumbProc = child;
    return child;
  } catch {
    return null;
  }
}

function thumbCommand(line) {
  // live DWM thumbnails are registered in-process by Electron (same-process requirement)
  const g = global.__jarvisThumbs;
  if (g) {
    try {
      const parts = String(line || '').trim().split(' ');
      const op = parts[0];
      if (op === 'SET' && parts.length >= 8) {
        const ok = g.set(Number(parts[1]) || 1, parts[2], Number(parts[3]), Number(parts[4]), Number(parts[5]), Number(parts[6]), Number(parts[7]));
        state.lastThumbReply = ok ? 'OK inproc' : 'ERR inproc';
        return !!ok;
      }
      if (op === 'CLS' && parts.length >= 2) {
        g.clear(Number(parts[1]) || 1);
        state.lastThumbReply = 'CLS inproc';
        return true;
      }
      if (op === 'CLEAR') {
        g.clear(null);
        state.lastThumbReply = 'CLEAR inproc';
        return true;
      }
    } catch (e) {
      state.lastThumbReply = 'ERR inproc ' + ((e && e.message) || e);
      return false;
    }
  }
  const p = ensureThumbHost();
  if (!p) return false;
  try {
    p.stdin.write(line + '\n');
    return true;
  } catch {
    return false;
  }
}

process.on('exit', () => {
  try { if (thumbProc) thumbProc.kill(); } catch { /* ignore */ }
});

// ---------------------------------------------------------------- http

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
  '.map': 'application/json',
  '.woff2': 'font/woff2',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function safeJoin(base, rel) {
  const p = path.normalize(path.join(base, rel));
  if (!p.startsWith(path.normalize(base + path.sep)) && p !== path.normalize(base)) return null;
  return p;
}

function serveFile(res, filePath, req, cache) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    if (cache && req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': cache });
      res.end();
      return;
    }
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
    };
    if (cache) {
      headers['Cache-Control'] = cache;
      headers.ETag = etag;
    } else {
      headers['Cache-Control'] = 'no-cache';
    }
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath).pipe(res);
  });
}

async function handleApi(req, res, url) {
  const p = url.pathname;

  if (req.method === 'GET' && p === '/api/state') {
    return sendJson(res, 200, {
      apps: state.apps,
      favorites: effectiveFavorites(),
      defaultFavorites: defaultFavorites(),
      maxFavorites: MAX_FAVORITES,
      settings: state.config.settings,
      scannedAt: state.scannedAt,
      port: state.port,
      scanning: !!state.scanPromise,
      background: bgUrl(),
      backgroundName: state.config.backgroundName || '',
      tabs: state.config.tabs || [],
    });
  }

  if (req.method === 'GET' && p === '/api/apps') {
    return sendJson(res, 200, { apps: state.apps, scannedAt: state.scannedAt });
  }

  if (req.method === 'GET' && p === '/api/config') {
    return sendJson(res, 200, {
      favorites: effectiveFavorites(),
      customFavorites: state.config.favorites,
      defaultFavorites: defaultFavorites(),
      settings: state.config.settings,
      maxFavorites: MAX_FAVORITES,
      background: bgUrl(),
      backgroundName: state.config.backgroundName || '',
      tabs: state.config.tabs || [],
    });
  }

  if (req.method === 'GET' && p === '/api/background') {
    const bg = bgFilePath();
    if (!bg) return sendJson(res, 404, { ok: false, error: 'no background' });
    return serveFile(res, bg, req, null);
  }

  if (req.method === 'POST' && p === '/api/background') {
    let body;
    try {
      body = JSON.parse(await readBody(req, 30 * 1024 * 1024));
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Файлът е твърде голям (максимум ~20 MB).' });
    }
    const m = /^data:image\/(png|jpe?g|webp|gif|bmp);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(body && body.dataUrl || ''));
    if (!m) return sendJson(res, 400, { ok: false, error: 'Поддържат се само изображения PNG, JPG, WEBP, GIF или BMP.' });
    const ext = m[1].toLowerCase() === 'jpeg' || m[1].toLowerCase() === 'jpg' ? 'jpg' : m[1].toLowerCase();
    let buf;
    try {
      buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Не успях да прочета изображението.' });
    }
    if (!buf.length || buf.length > 20 * 1024 * 1024) {
      return sendJson(res, 400, { ok: false, error: 'Изображението трябва да е до 20 MB.' });
    }
    const fileName = 'background.' + ext;
    removeBackgroundFiles();
    fs.writeFileSync(path.join(DATA, fileName), buf);
    state.config.background = fileName;
    const cleanName = String((body && body.name) || 'снимка').replace(/[\\/:*?"<>|]/g, '').slice(0, 80) || 'снимка';
    state.config.backgroundName = cleanName;
    saveConfig();
    return sendJson(res, 200, { ok: true, background: bgUrl(), backgroundName: cleanName });
  }

  if (req.method === 'POST' && p === '/api/background/clear') {
    removeBackgroundFiles();
    state.config.background = null;
    state.config.backgroundName = '';
    saveConfig();
    return sendJson(res, 200, { ok: true, background: '', backgroundName: '' });
  }

  if (req.method === 'POST' && p === '/api/config') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Невалиден JSON' });
    }
    if (body && body.favorites !== undefined) {
      if (body.favorites === null) {
        state.config.favorites = null;
      } else if (Array.isArray(body.favorites)) {
        const existing = new Set(state.apps.map((a) => a.id));
        const clean = [];
        for (const id of body.favorites) {
          if (typeof id === 'string' && existing.has(id) && !clean.includes(id)) clean.push(id);
        }
        state.config.favorites = clean.slice(0, MAX_FAVORITES);
      }
    }
    if (body && body.settings && typeof body.settings === 'object') {
      const s = { ...state.config.settings };
      const num = (v, min, max) => typeof v === 'number' && isFinite(v) && v >= min && v <= max;
      if (num(body.settings.gain, 1.0, 2.8)) s.gain = body.settings.gain;
      if (num(body.settings.pinch, 0.22, 0.7)) s.pinch = body.settings.pinch;
      if (typeof body.settings.pinchPair === 'string' && ['thumb-index', 'thumb-middle', 'thumb-ring', 'index-middle'].includes(body.settings.pinchPair)) {
        s.pinchPair = body.settings.pinchPair;
      }
      if (typeof body.settings.selectMode === 'string' && ['tap', 'pinch', 'both'].includes(body.settings.selectMode)) {
        s.selectMode = body.settings.selectMode;
      }
      if (typeof body.settings.cursorFinger === 'string' && ['index', 'middle', 'ring'].includes(body.settings.cursorFinger)) {
        s.cursorFinger = body.settings.cursorFinger;
      }
      if (num(body.settings.smooth, 0.08, 0.75)) s.smooth = body.settings.smooth;
      if (typeof body.settings.skeleton === 'boolean') s.skeleton = body.settings.skeleton;
      if (typeof body.settings.sound === 'boolean') s.sound = body.settings.sound;
      if (num(body.settings.bgDim, 0, 85)) s.bgDim = Math.round(body.settings.bgDim);
      if (num(body.settings.bgBlur, 0, 20)) s.bgBlur = Math.round(body.settings.bgBlur);
      state.config.settings = s;
    }
    if (body && Array.isArray(body.tabs)) {
      state.config.tabs = sanitizeTabs(body.tabs);
    }
    saveConfig();
    return sendJson(res, 200, {
      ok: true,
      favorites: effectiveFavorites(),
      customFavorites: state.config.favorites,
      defaultFavorites: defaultFavorites(),
      settings: state.config.settings,
      maxFavorites: MAX_FAVORITES,
      background: bgUrl(),
      backgroundName: state.config.backgroundName || '',
      tabs: state.config.tabs || [],
    });
  }

  if (req.method === 'POST' && p === '/api/launch') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Невалиден JSON' });
    }
    const app = state.apps.find((a) => a.id === body.id);
    if (!app) return sendJson(res, 404, { ok: false, error: 'Програмата не е намерена' });
    try {
      if (body.embed) {
        const res2 = await launchAppEmbedded(app);
        return sendJson(res, 200, { ok: true, app: { id: app.id, name: app.name }, hwnd: res2.hwnd, title: res2.title });
      }
      const out = await runHelper(['launch', app.launch], 20000);
      const parsed = JSON.parse(out || '{}');
      if (parsed.ok === false) throw new Error(parsed.error || 'launch failed');
      focusLaunchedWindow(app, 2).catch(() => {});
      state.windowsCache.at = 0;
      return sendJson(res, 200, { ok: true, app: { id: app.id, name: app.name } });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: String(e.message || e) });
    }
  }

  if (req.method === 'POST' && p === '/api/thumb') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { ok: false });
    }
    if (!IS_ELECTRON) return sendJson(res, 200, { ok: false, electron: false });
    const hwnd = String(body.hwnd || '');
    const fx = Number(body.x), fy = Number(body.y), fw = Number(body.w), fh = Number(body.h);
    if (!/^\d+$/.test(hwnd) || ![fx, fy, fw, fh].every((v) => Number.isFinite(v))) return sendJson(res, 400, { ok: false });
    const slot = String(body.slot || 'main').replace(/[^a-z0-9]/gi, '').slice(0, 12) || 'main';
    const slotId = slot === 'main' ? 1 : parseInt(slot, 10) || 1;
    const opRaw = body.opacity == null ? 255 : Number(body.opacity);
    const opacity = Math.round(Math.max(0, Math.min(255, Number.isFinite(opRaw) ? opRaw : 255)));
    const ok = thumbCommand(`SET ${slotId} ${hwnd} ${Math.round(fx)} ${Math.round(fy)} ${Math.round(fw)} ${Math.round(fh)} ${opacity}`);
    return sendJson(res, 200, { ok, electron: true });
  }

  if (req.method === 'GET' && p === '/api/thumb/log') {
    return sendJson(res, 200, { reply: state.lastThumbReply || '', electron: IS_ELECTRON });
  }

  if (req.method === 'POST' && p === '/api/thumb/clear') {
    let body = {};
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      body = {};
    }
    if (IS_ELECTRON) {
      if (body.slot) {
        const slot = String(body.slot || 'main').replace(/[^a-z0-9]/gi, '').slice(0, 12) || 'main';
        thumbCommand(`CLS ${slot === 'main' ? 1 : parseInt(slot, 10) || 1}`);
      } else {
        thumbCommand('CLEAR');
      }
    }
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'GET' && p === '/api/windows') {
    const items = await listWindows(false);
    return sendJson(res, 200, { windows: items });
  }

  if (req.method === 'POST' && p === '/api/window') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Невалиден JSON' });
    }
    const action = String(body.action || '');
    const hwnd = String(body.hwnd || '');
    if (!['focus', 'minimize', 'maximize', 'close'].includes(action) || !/^\d+$/.test(hwnd)) {
      return sendJson(res, 400, { ok: false, error: 'Невалидна команда' });
    }
    try {
      await runHelper(['window', action, hwnd], 10000);
      state.windowsCache.at = 0;
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: String(e.message || e) });
    }
  }

  if (req.method === 'POST' && p === '/api/rescan') {
    if (state.scanPromise) {
      try {
        const apps = await state.scanPromise;
        return sendJson(res, 200, { ok: true, apps, favorites: effectiveFavorites(), scannedAt: state.scannedAt });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: String(e.message || e) });
      }
    }
    state.scanPromise = scanApps();
    try {
      const apps = await state.scanPromise;
      state.windowsCache.at = 0;
      return sendJson(res, 200, {
        ok: true,
        apps,
        favorites: effectiveFavorites(),
        defaultFavorites: defaultFavorites(),
        scannedAt: state.scannedAt,
      });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: String(e.message || e) });
    } finally {
      state.scanPromise = null;
    }
  }

  if (req.method === 'POST' && p === '/api/quit') {
    sendJson(res, 200, { ok: true });
    setTimeout(() => process.exit(0), 180);
    return;
  }

  return sendJson(res, 404, { ok: false, error: 'not found' });
}

function handleRequest(req, res) {
  const url = new URL(req.url, `http://127.0.0.1:${state.port || 80}`);
  const p = url.pathname;

  if (p.startsWith('/api/')) {
    handleApi(req, res, url).catch((e) => {
      console.error('[jarvis] api error', e);
      try { sendJson(res, 500, { ok: false, error: String(e.message || e) }); } catch { /* ignore */ }
    });
    return;
  }

  let decoded;
  try {
    decoded = decodeURIComponent(p);
  } catch {
    res.writeHead(400);
    return res.end('Bad request');
  }
  if (decoded === '/') return serveFile(res, path.join(PUBLIC, 'index.html'), req, null);

  if (decoded.startsWith('/icons/')) {
    const file = decoded.slice('/icons/'.length);
    if (!/^[a-f0-9]{8,32}\.png$/i.test(file)) {
      res.writeHead(404);
      return res.end('Not found');
    }
    return serveFile(res, path.join(ICONS, file), req, 'public, max-age=86400');
  }

  if (decoded.startsWith('/vendor/')) {
    const f = safeJoin(path.join(PUBLIC, 'vendor'), decoded.slice('/vendor/'.length));
    if (!f) { res.writeHead(403); return res.end('Forbidden'); }
    return serveFile(res, f, req, 'public, max-age=86400');
  }

  if (decoded.startsWith('/js/') || decoded.startsWith('/css/') || decoded.startsWith('/assets/')) {
    const f = safeJoin(PUBLIC, decoded.slice(1));
    if (!f) { res.writeHead(403); return res.end('Forbidden'); }
    return serveFile(res, f, req, null);
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

// ---------------------------------------------------------------- browser launch

function openBrowser(url) {
  if (NO_OPEN) {
    log('Отвори ръчно: ' + url);
    return;
  }
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || '';
  const cands = [
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    path.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    path.join(local, 'Programs', 'Opera', 'opera.exe'),
  ];
  const exe = cands.find((c) => c && fs.existsSync(c));
  if (!exe) {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return;
  }
  const profile = path.join(DATA, 'browser-profile');
  const args = [
    '--app=' + url,
    '--user-data-dir=' + profile,
    '--no-first-run',
    '--no-default-browser-check',
    '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-features=msEdgeFirstRunExperience,Translate,msEdgeTranslate',
  ];
  if (!ARGS.includes('--windowed')) {
    args.push('--start-fullscreen');
  } else {
    args.push('--window-size=1600,1000');
  }
  try {
    const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
    child.unref();
    log(`Отварям JARVIS OS в ${path.basename(exe)}${ARGS.includes('--windowed') ? ' (прозорец)' : ' (цял екран)'}`);
  } catch (e) {
    log('Не успях да отворя браузър:', e.message);
  }
}

// ---------------------------------------------------------------- server start

function startServer(port, attempt = 0) {
  const server = http.createServer((req, res) => {
    try {
      handleRequest(req, res);
    } catch (e) {
      console.error('[jarvis] request error', e);
      try { res.writeHead(500); res.end('error'); } catch { /* ignore */ }
    }
  });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && attempt < 20) {
      startServer(port + 1, attempt + 1);
    } else {
      console.error('[jarvis] server error:', err.message);
      process.exit(1);
    }
  });
  server.listen(port, '127.0.0.1', () => {
    state.port = port;
    const url = `http://127.0.0.1:${port}/`;
    log('==============================================');
    log('  JARVIS OS е готов: ' + url);
    log(`  Програми: ${state.apps.length}`);
    log(`  Данни: ${DATA}`);
    log('==============================================');
    resolveReady(port);
    if (!EMBEDDED) openBrowser(url);
  });
}

async function main() {
  ensureDirs();
  ensureHelper(false);
  const hadCache = loadAppsCache();
  loadConfig();

  if (!hadCache || RESCAN_FLAG) {
    log('Сканирам инсталираните програми...');
    try {
      await scanApps();
    } catch (e) {
      console.error('[jarvis] scan failed:', e.message);
    }
  } else if (Date.now() - state.scannedAt > 1000 * 60 * 60 * 24 * 7) {
    // stale cache: refresh in the background after server start
    setTimeout(() => {
      if (state.scanPromise) return;
      state.scanPromise = scanApps().catch((e) => console.error('[jarvis] bg scan failed:', e.message)).finally(() => { state.scanPromise = null; });
    }, 4000);
  }

  const basePort = Number(process.env.PORT) || 4173;
  startServer(basePort, 0);
}

if (!EMBEDDED) {
  main().catch((e) => {
    console.error('[jarvis] fatal:', e);
    process.exit(1);
  });
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
}

module.exports = { main, ready: readyPromise, state, ROOT, DATA, PUBLIC };
