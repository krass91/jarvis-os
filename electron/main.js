'use strict';

/*
 * JARVIS OS - Electron desktop shell.
 * Starts the local backend (server.js from resources/jarvis), opens a borderless
 * fullscreen window with the gesture UI and grants camera access automatically.
 */

const { app, BrowserWindow, session, Menu, dialog, screen, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');

const IS_DEV = !app.isPackaged;
const TEST = process.env.JARVIS_TEST === '1';
const ROOT = path.join(__dirname, '..');
process.env.JARVIS_ELECTRON = '1'; // lets the backend know it runs inside Electron (embedded launch + live app thumbnails)

// sandboxed web pages opened as tabs in the "Прозорци" workspace
app.on('web-contents-created', (event, contents) => {
  try {
    if (contents.getType() === 'webview') {
      contents.setWindowOpenHandler(({ url }) => {
        if (/^https?:\/\//i.test(url)) {
          try { contents.loadURL(url); } catch { /* ignore */ }
        }
        return { action: 'deny' };
      });
      try {
        contents.session.setPermissionRequestHandler((wc, permission, cb) => cb(permission === 'fullscreen'));
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
});

// The same engine powers three portable builds:
//   JARVIS OS          -> camera + hand gestures (default)
//   JARVIS OS Mouse    -> no camera at all, plain mouse + keyboard interface
//   JARVIS OS Desktop  -> no camera, desktop-replacing launcher with a custom background
//                         (covers the desktop area only, the Windows taskbar stays visible)
function exeBaseName() {
  return path.basename(process.env.PORTABLE_EXECUTABLE_FILE || process.execPath || '');
}
const MOUSE_MODE =
  process.env.JARVIS_MOUSE === '1' ||
  process.argv.includes('--mouse') ||
  (/mouse/i.test(exeBaseName()) && !/desktop/i.test(exeBaseName()));
const DESKTOP_MODE =
  process.env.JARVIS_DESKTOP === '1' ||
  process.argv.includes('--desktop') ||
  /desktop/i.test(exeBaseName());
const SHELL_MODE = MOUSE_MODE || DESKTOP_MODE; // no camera in these two
const UI_KIND = DESKTOP_MODE ? 'desktop' : MOUSE_MODE ? 'mouse' : '';

// keep the variants independent (separate single-instance lock and Chromium profile)
if (SHELL_MODE) {
  try {
    app.setPath('userData', path.join(app.getPath('appData'), DESKTOP_MODE ? 'JARVIS OS Desktop' : 'JARVIS OS Mouse'));
  } catch { /* ignore */ }
}

// ------------------------------------------------------------ paths

function resolveServerRoot() {
  return IS_DEV ? ROOT : path.join(process.resourcesPath, 'jarvis');
}

function resolveDataDir() {
  if (process.env.JARVIS_DATA_DIR) return process.env.JARVIS_DATA_DIR; // set by the portable launcher
  if (IS_DEV) return path.join(ROOT, 'data');
  const portableDir = process.env.PORTABLE_EXECUTABLE_DIR; // set by electron-builder portable
  const base = portableDir && portableDir.length ? portableDir : path.dirname(process.execPath);
  return path.join(base, DESKTOP_MODE ? 'JarvisOS-Desktop-Data' : MOUSE_MODE ? 'JarvisOS-Mouse-Data' : 'JarvisOS-Data');
}

function copyDirIfMissing(src, dst) {
  try {
    if (!fs.existsSync(src)) return;
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, entry.name);
      const d = path.join(dst, entry.name);
      if (entry.isDirectory()) copyDirIfMissing(s, d);
      else if (!fs.existsSync(d)) fs.copyFileSync(s, d);
    }
  } catch (e) {
    console.error('[jarvis-main] seed copy failed:', e.message);
  }
}

function prepareDataDir(dataDir, serverRoot) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    // first run next to the exe: seed the app list + pre-extracted icons
    const seed = path.join(serverRoot, 'data');
    if (fs.existsSync(seed)) {
      const seedApps = path.join(seed, 'apps.json');
      const dstApps = path.join(dataDir, 'apps.json');
      if (fs.existsSync(seedApps) && !fs.existsSync(dstApps)) fs.copyFileSync(seedApps, dstApps);
      const seedIcons = path.join(seed, 'icons');
      if (fs.existsSync(seedIcons)) copyDirIfMissing(seedIcons, path.join(dataDir, 'icons'));
    }
  } catch (e) {
    console.error('[jarvis-main] data dir prepare failed:', e.message);
  }
}

// ------------------------------------------------------------ app switches

// auto-grant camera/microphone prompts to our own localhost UI (does NOT fake the camera)
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-features', 'Translate,msEdgeTranslate');
if (TEST && process.env.JARVIS_TEST_FAKE_CAM !== '0') app.commandLine.appendSwitch('use-fake-device-for-media-stream');
if (process.env.JARVIS_DEBUG_PORT) app.commandLine.appendSwitch('remote-debugging-port', String(process.env.JARVIS_DEBUG_PORT));

let mainWindow = null;

function desktopWorkArea() {
  try {
    return screen.getPrimaryDisplay().workArea;
  } catch {
    return { x: 0, y: 0, width: 1280, height: 720 };
  }
}

function createWindow(port, iconPath) {
  const windowed = process.argv.includes('--windowed');
  // Desktop launcher: fill the work area only -> the Windows taskbar at the bottom stays visible
  const desktopFit = DESKTOP_MODE && !TEST;
  const wa = desktopFit ? desktopWorkArea() : null;
  const fullscreen = !DESKTOP_MODE && !windowed && !TEST;
  const win = new BrowserWindow({
    width: wa ? wa.width : TEST ? 1920 : 1600,
    height: wa ? wa.height : TEST ? 1080 : 1000,
    x: wa ? wa.x : undefined,
    y: wa ? wa.y : undefined,
    minWidth: DESKTOP_MODE ? 800 : 1024,
    minHeight: DESKTOP_MODE ? 600 : 620,
    fullscreen,
    frame: TEST || windowed,
    resizable: !DESKTOP_MODE,
    movable: !DESKTOP_MODE,
    fullscreenable: !DESKTOP_MODE,
    maximizable: !DESKTOP_MODE,
    autoHideMenuBar: true,
    backgroundColor: '#04060a',
    title: DESKTOP_MODE ? 'JARVIS OS Desktop' : 'JARVIS OS',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      webviewTag: true,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  mainWindow = win;

  win.once('ready-to-show', () => {
    if (!TEST || process.env.JARVIS_TEST_SHOW === '1') {
      win.show();
      if (desktopFit) {
        // make sure it sits exactly above the taskbar (never covers it)
        try { win.setBounds(desktopWorkArea()); } catch { /* ignore */ }
        if (typeof win.setAlwaysOnTop === 'function') win.setAlwaysOnTop(false);
      }
      win.focus();
    }
  });

  // desktop launcher: follow display / taskbar changes
  if (DESKTOP_MODE) {
    try {
      screen.on('display-metrics-changed', () => {
        if (!mainWindow || TEST || mainWindow.isMinimized()) return;
        try { mainWindow.setBounds(desktopWorkArea()); } catch { /* ignore */ }
      });
    } catch { /* ignore */ }
  }

  // F11 = fullscreen toggle (camera version), F12 = devtools (when not packaged)
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11' && !DESKTOP_MODE) {
      win.setFullScreen(!win.isFullScreen());
      event.preventDefault();
    } else if (input.key === 'F12' && !app.isPackaged) {
      win.webContents.toggleDevTools();
      event.preventDefault();
    }
  });

  // keep the window on the local UI only
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`http://127.0.0.1:${port}/`)) event.preventDefault();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  win.on('closed', () => {
    mainWindow = null;
  });

  win.loadURL(`http://127.0.0.1:${port}/${UI_KIND ? '?ui=' + UI_KIND : ''}`);
  return win;
}

// ------------------------------------------------------------ live window previews (DWM thumbnails)

let dwmState = null;
function dwmRoot() {
  return IS_DEV ? ROOT : path.join(process.resourcesPath, 'jarvis');
}

function loadDwm(win) {
  if (dwmState) return dwmState;
  try {
    // DWM thumbnails must be registered by the process that owns the destination window,
    // so this runs in the Electron main process (koffi = small FFI bridge to dwmapi.dll)
    const koffi = require(path.join(dwmRoot(), 'node_modules', 'koffi'));
    const lib = koffi.load('dwmapi.dll');
    const RECT = koffi.struct('J_RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' });
    const PROPS = koffi.struct('J_DWM_THUMBNAIL_PROPERTIES', {
      dwFlags: 'uint32', rcDestination: RECT, rcSource: RECT, opacity: 'uint8', fVisible: 'int32', fSourceClientAreaOnly: 'int32',
    });
    const SIZE = koffi.struct('J_SIZE', { cx: 'int32', cy: 'int32' });
    const register = lib.func('long __stdcall DwmRegisterThumbnail(uint64_t hwndDestination, uint64_t hwndSource, _Out_ uint64_t *phThumbnailId)');
    const unregister = lib.func('long __stdcall DwmUnregisterThumbnail(uint64_t hThumbnailId)');
    const update = lib.func('long __stdcall DwmUpdateThumbnailProperties(uint64_t hThumbnailId, _In_ J_DWM_THUMBNAIL_PROPERTIES *ptnProperties)');
    const query = lib.func('long __stdcall DwmQueryThumbnailSourceSize(uint64_t hThumbnailId, _Out_ J_SIZE *pSize)');
    let hwnd = 0;
    try {
      const buf = win.getNativeWindowHandle();
      hwnd = buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
    } catch { hwnd = 0; }
    if (!hwnd) return null;
    dwmState = { register, unregister, update, query, destHwnd: hwnd, slots: new Map() };
    console.log('[jarvis-main] DWM thumbnails ready, hwnd', hwnd);
    return dwmState;
  } catch (e) {
    console.error('[jarvis-main] DWM thumbnails unavailable:', (e && e.message) || e);
    return null;
  }
}

function thumbSet(win, slot, srcRaw, x, y, w, h, opacity) {
  const d = loadDwm(win);
  if (!d) return false;
  try {
    const slotId = Number(slot) || 1;
    const src = Number(srcRaw);
    if (!src || src <= 0 || !Number.isFinite(src)) return false;
    w = Math.max(8, Number(w) || 0);
    h = Math.max(8, Number(h) || 0);
    let entry = d.slots.get(slotId);
    if (entry && entry.src !== src) {
      try { d.unregister(entry.thumb); } catch { /* ignore */ }
      entry = null;
      d.slots.delete(slotId);
    }
    if (!entry) {
      const out = [0];
      const hr = d.register(d.destHwnd, src, out);
      if (hr !== 0 || !out[0]) return false;
      entry = { src, thumb: out[0] };
      d.slots.set(slotId, entry);
    }
    // keep the app's aspect ratio: letterbox the thumbnail inside the requested box
    let dx = Math.round(x), dy = Math.round(y), dw = Math.round(w), dh = Math.round(h);
    try {
      const sz = {};
      if (d.query(entry.thumb, sz) === 0 && sz.cx > 0 && sz.cy > 0) {
        const sc = Math.min(w / sz.cx, h / sz.cy);
        const nw = Math.max(1, Math.round(sz.cx * sc));
        const nh = Math.max(1, Math.round(sz.cy * sc));
        dx = Math.round(x + (w - nw) / 2);
        dy = Math.round(y + (h - nh) / 2);
        dw = nw;
        dh = nh;
      }
    } catch { /* ignore */ }
    const props = {
      dwFlags: 0x1 | 0x4 | 0x8, // RECTDESTINATION | OPACITY | VISIBLE
      rcDestination: { left: dx, top: dy, right: dx + dw, bottom: dy + dh },
      rcSource: { left: 0, top: 0, right: 0, bottom: 0 },
      opacity: Math.max(0, Math.min(255, Math.round(Number(opacity) || 0))),
      fVisible: 1,
      fSourceClientAreaOnly: 0,
    };
    return d.update(entry.thumb, props) === 0;
  } catch (e) {
    console.error('[jarvis-main] thumb set error:', (e && e.message) || e);
    return false;
  }
}

function thumbClear(slot) {
  const d = dwmState;
  if (!d) return true;
  try {
    if (slot == null) {
      for (const en of d.slots.values()) {
        try { d.unregister(en.thumb); } catch { /* ignore */ }
      }
      d.slots.clear();
    } else {
      const id = Number(slot) || 1;
      const en = d.slots.get(id);
      if (en) {
        try { d.unregister(en.thumb); } catch { /* ignore */ }
        d.slots.delete(id);
      }
    }
    return true;
  } catch {
    return false;
  }
}

function setupShellIpc() {
  global.__jarvisThumbs = {
    set: (slot, hwnd, x, y, w, h, opacity) => (mainWindow ? thumbSet(mainWindow, slot, hwnd, x, y, w, h, opacity) : false),
    clear: (slot) => thumbClear(slot),
  };
  ipcMain.on('jarvis:minimize', (event) => {
    try {
      const w = BrowserWindow.fromWebContents(event.sender);
      if (w) w.minimize();
    } catch { /* ignore */ }
  });
  ipcMain.on('jarvis:get-login', (event) => {
    try {
      event.returnValue = !!app.getLoginItemSettings().openAtLogin;
    } catch {
      event.returnValue = false;
    }
  });
  ipcMain.on('jarvis:set-login', (event, enabled) => {
    try {
      const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.env.JARVIS_PORTABLE_EXE || process.execPath;
      app.setLoginItemSettings({ openAtLogin: !!enabled, path: exe, args: [] });
    } catch { /* ignore */ }
  });
}

function grantMediaPermissions() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, permission, callback) => {
    const ok = permission === 'media' || permission === 'camera' || permission === 'microphone' || permission === 'fullscreen';
    callback(ok);
  });
  ses.setPermissionCheckHandler((wc, permission) => {
    return permission === 'media' || permission === 'camera' || permission === 'microphone' || permission === 'fullscreen';
  });
}

// ------------------------------------------------------------ test / smoke mode

function runTest(win) {
  const outShot = process.env.JARVIS_TEST_SHOT || '';
  const outInfo = process.env.JARVIS_TEST_OUT || '';
  const wait = Number(process.env.JARVIS_TEST_WAIT || 8000);
  win.webContents.once('did-finish-load', () => {
    setTimeout(async () => {
      let report = {};
      try {
        let evResult = null;
        if (process.env.JARVIS_TEST_EVAL) {
          evResult = await win.webContents.executeJavaScript(process.env.JARVIS_TEST_EVAL, true);
        }
        const info = await win.webContents.executeJavaScript(
          `(() => { const J = window.__jarvis; const g = (id) => (document.getElementById(id) || {}); return JSON.stringify({
             cam: !!(J && J.state.camLive), model: !!(J && J.state.modelReady), booted: !!(J && J.state.booted),
             apps: J ? J.state.apps.length : -1, favs: J ? J.state.favorites.length : -1, mode: J ? J.state.mode : '?',
             targets: J ? J.targets.length : -1, status: g('statusText').textContent || '',
             title: document.title,
             bootDone: g('boot').classList ? g('boot').classList.contains('done') : null,
             camErrVisible: g('camError').classList ? !g('camError').classList.contains('hidden') : null,
             camErrTitle: g('camErrorTitle').textContent || '', camErrText: g('camErrorText').textContent || '',
             camDevices: J && J.state.camDevices ? J.state.camDevices.map((c) => c.label + (c.virtual ? ' [virtual]' : '')) : []
           }); })()`
        );
        report = JSON.parse(info);
        if (evResult !== null && evResult !== undefined) report.evalResult = typeof evResult === 'string' ? evResult : JSON.stringify(evResult);
        report.mouseMode = MOUSE_MODE;
        report.desktopMode = DESKTOP_MODE;
        report.uiKind = UI_KIND;
        report.dataDir = process.env.JARVIS_DATA;
        report.port = win.webContents.getURL();
        if (outShot) {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(outShot, img.toPNG());
          report.shot = outShot;
          report.shotSize = img.getSize();
        }
      } catch (e) {
        report.error = String((e && e.stack) || e);
      }
      console.log('[TEST] ' + JSON.stringify(report));
      if (outInfo) {
        try { fs.writeFileSync(outInfo, JSON.stringify(report, null, 1), 'utf8'); } catch { /* ignore */ }
      }
      app.exit(0);
    }, wait);
  });
}

// ------------------------------------------------------------ boot

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    grantMediaPermissions();
    setupShellIpc();

    const serverRoot = resolveServerRoot();
    const dataDir = resolveDataDir();
    prepareDataDir(dataDir, serverRoot);
    process.env.JARVIS_DATA = dataDir;
    if (!process.env.PORT) process.env.PORT = DESKTOP_MODE ? '4181' : MOUSE_MODE ? '4180' : '4173';

    let server;
    let port;
    try {
      server = require(path.join(serverRoot, 'server.js'));
      server.main();
      port = await Promise.race([
        server.ready,
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout изчакване на сървъра')), 30000)),
      ]);
    } catch (e) {
      dialog.showErrorBox('JARVIS OS', 'Сървърът не успя да стартира:\n\n' + (e && e.message ? e.message : String(e)));
      app.quit();
      return;
    }

    const iconPath = IS_DEV ? path.join(ROOT, 'build', 'icon.ico') : path.join(serverRoot, 'icon.ico');
    const win = createWindow(port, iconPath);
    if (TEST) runTest(win);
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
