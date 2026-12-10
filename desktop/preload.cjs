// Preload: the only bridge between the shell and the page.
// It hands the page the core's address and the per-launch secret, and nothing
// else. The page gets no Node, no Electron and no other IPC.

const { contextBridge, ipcRenderer } = require('electron');

const config = ipcRenderer.sendSync('cookies:config');
if (config) {
  contextBridge.exposeInMainWorld('cookies', Object.freeze({ apiBase: config.apiBase, token: config.token }));
}
