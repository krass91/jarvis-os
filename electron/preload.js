'use strict';

// Minimal, safe bridge between the local UI and the Electron shell (no Node in the page itself).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('jarvisShell', {
  minimize: () => ipcRenderer.send('jarvis:minimize'),
  getLogin: () => ipcRenderer.sendSync('jarvis:get-login'),
  setLogin: (enabled) => ipcRenderer.send('jarvis:set-login', !!enabled),
});
