#!/usr/bin/env node
'use strict';

/*
 * Builds the single-file, cached portable JARVIS OS launchers (three variants, one shared engine):
 *   1. electron-builder --win --x64 --dir   -> dist/win-unpacked
 *   2. 7za packs win-unpacked into app-64.7z
 *   3. makensis compiles three tiny NSIS launchers that embed the same archive:
 *        - JarvisOS-Portable.exe          (camera + hand gestures)
 *        - JarvisOS-Mouse-Portable.exe    (no camera at all: mouse + keyboard only)
 *        - JarvisOS-Desktop-Portable.exe  (no camera, desktop launcher with custom background, keeps the Windows taskbar)
 *      First run extracts once to %LOCALAPPDATA%\JarvisOS\app-<version>, later runs start instantly.
 *      User data lives next to each exe (JarvisOS-Data / JarvisOS-Mouse-Data / JarvisOS-Desktop-Data).
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const UNPACKED = path.join(DIST, 'win-unpacked');
const CACHE_ROOT = path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = PKG.version;

function run(cmd, args, opts = {}) {
  console.log('\n> ' + path.basename(cmd) + ' ' + args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' '));
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.error) { console.error(r.error.message); process.exit(1); }
  if (r.status !== 0) { console.error('Command failed with exit code ' + r.status); process.exit(r.status || 1); }
}

function walk(dir, fileName, depth = 7) {
  if (depth < 0 || !fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === fileName.toLowerCase()) out.push(p);
    else if (entry.isDirectory()) out.push(...walk(p, fileName, depth - 1));
  }
  return out;
}

function newest(files) {
  return files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || '';
}

// 1) package the Electron app (no installer)
if (!process.env.SKIP_PACK || !fs.existsSync(path.join(UNPACKED, 'JarvisOS.exe'))) {
  run(process.execPath, [path.join(ROOT, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js'), '--win', '--x64', '--dir'], { cwd: ROOT });
}
if (!fs.existsSync(path.join(UNPACKED, 'JarvisOS.exe'))) {
  console.error('win-unpacked/JarvisOS.exe was not produced');
  process.exit(1);
}
// never pack local test data
fs.rmSync(path.join(UNPACKED, 'JarvisOS-Data'), { recursive: true, force: true });
fs.rmSync(path.join(UNPACKED, 'JarvisOS-Mouse-Data'), { recursive: true, force: true });

// 2) locate cached build tools (downloaded by electron-builder earlier)
const sevenZip = newest(walk(CACHE_ROOT, '7za.exe'));
const makensis = newest(walk(CACHE_ROOT, 'makensis.exe', 5).filter((p) => p.toLowerCase().includes('nsis-3')));
const pluginDll = newest(walk(CACHE_ROOT, 'nsis7z.dll'));
if (!sevenZip || !makensis || !pluginDll) {
  console.error('Build tools not found in electron-builder cache. Run `npx electron-builder --win portable` once to download them.');
  process.exit(1);
}
const pluginDir = path.dirname(pluginDll);

// 3) pack the unpacked app into app-64.7z (shared by both portable exes)
const archive = path.join(DIST, 'app-64.7z');
fs.rmSync(archive, { force: true });
run(sevenZip, ['a', '-t7z', '-mx=7', '-mmt=on', '-y', archive, '.\\*'], { cwd: UNPACKED });
if (!fs.existsSync(archive) || fs.statSync(archive).size < 10 * 1024 * 1024) {
  console.error('7z archive looks wrong (size ' + (fs.existsSync(archive) ? fs.statSync(archive).size : 0) + ' bytes)');
  process.exit(1);
}

// 4) compile the NSIS portable launchers
const icon = fs.existsSync(path.join(ROOT, 'build', 'icon-nsis.ico')) ? path.join(ROOT, 'build', 'icon-nsis.ico') : path.join(ROOT, 'build', 'icon.ico');

function compileLauncher({ file, windowTitle, dataFolder, extraEnv }) {
  const outExe = path.join(DIST, file);
  const nsi = path.join(DIST, file.replace(/\.exe$/i, '.nsi'));
  const envLines = [
    `  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("JARVIS_DATA_DIR", "$EXEDIR\\${dataFolder}").r0'`,
    `  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("JARVIS_PORTABLE_EXE", "$EXEPATH").r0'`,
  ];
  for (const [k, v] of Object.entries(extraEnv || {})) {
    envLines.push(`  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("${k}", "${v}").r0'`);
  }
  const script = `Unicode true
RequestExecutionLevel user
SetCompressor /SOLID zlib
!include "FileFunc.nsh"
!include "LogicLib.nsh"
!addplugindir /x86-unicode "${pluginDir}"

Name "${windowTitle}"
OutFile "${outExe}"
Icon "${icon}"
SilentInstall silent
AutoCloseWindow true
CRCCheck off
WindowIcon off

Var CacheDir
Var Params
Var Ret

Section
  InitPluginsDir
  ; persistent extraction cache (shared by both exes): %LOCALAPPDATA%\\JarvisOS\\app-${VERSION}
  ReadEnvStr $0 "LOCALAPPDATA"
  \${If} $0 == ""
    StrCpy $0 "$TEMP"
  \${EndIf}
  StrCpy $CacheDir "$0\\JarvisOS\\app-${VERSION}"

  \${IfNot} \${FileExists} "$CacheDir\\JarvisOS.exe"
    CreateDirectory "$CacheDir"
    SetOutPath "$CacheDir"
    File "${archive}"
    Nsis7z::Extract "$CacheDir\\app-64.7z"
    Delete "$CacheDir\\app-64.7z"
    \${IfNot} \${FileExists} "$CacheDir\\JarvisOS.exe"
      RMDir /r "$CacheDir"
      MessageBox MB_ICONSTOP "JARVIS OS: не успях да разархивирам приложението. Провери свободното място на диска." /SD IDOK
      Abort
    \${EndIf}
  \${EndIf}

  \${GetParameters} $Params
${envLines.join('\n')}
  SetOutPath "$EXEDIR"
  ExecWait '"$CacheDir\\JarvisOS.exe" $Params' $Ret
  SetErrorLevel $Ret
SectionEnd
`;
  fs.writeFileSync(nsi, '\uFEFF' + script, 'utf8');
  run(makensis, ['/V2', nsi], { cwd: ROOT });
  if (!fs.existsSync(outExe)) {
    console.error('Portable exe was not created: ' + outExe);
    process.exit(1);
  }
  return outExe;
}

const mainExe = compileLauncher({
  file: 'JarvisOS-Portable.exe',
  windowTitle: 'JARVIS OS',
  dataFolder: 'JarvisOS-Data',
  extraEnv: {},
});
const mouseExe = compileLauncher({
  file: 'JarvisOS-Mouse-Portable.exe',
  windowTitle: 'JARVIS OS Mouse',
  dataFolder: 'JarvisOS-Mouse-Data',
  extraEnv: { JARVIS_MOUSE: '1' },
});
const desktopExe = compileLauncher({
  file: 'JarvisOS-Desktop-Portable.exe',
  windowTitle: 'JARVIS OS Desktop',
  dataFolder: 'JarvisOS-Desktop-Data',
  extraEnv: { JARVIS_DESKTOP: '1' },
});

const mb = (p) => (fs.statSync(p).size / 1024 / 1024).toFixed(1) + ' MB';
console.log('\n==============================================');
console.log('  JARVIS OS portable builds ready');
for (const exe of [mainExe, mouseExe, desktopExe]) {
  const rootCopy = path.join(ROOT, path.basename(exe));
  fs.copyFileSync(exe, rootCopy);
  console.log('  ' + exe + '  (' + mb(exe) + ')');
  console.log('  ' + rootCopy + '  (' + mb(rootCopy) + ')');
}
console.log('==============================================');
