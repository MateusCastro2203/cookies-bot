// Desktop shell.
// It does three things: start the core as a child process, open the window,
// and take both down together. It holds no agent logic; the window talks to
// the core over HTTP and SSE like any other client.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, session, shell } from 'electron';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CORE_ENTRY = join(ROOT, 'src/api/main.ts');
const BUILT_PAGE = join(ROOT, 'dist/web/index.html');
const DEV_URL = 'http://127.0.0.1:5173';
const IS_DEV = process.env.COOKIES_DEV === '1';

const CORE_START_TIMEOUT_MS = 10_000;
// Longer than the core's own shutdown limit (5 s), which includes stopping engine processes.
const CORE_STOP_GRACE_MS = 6_000;

const TEXT = {
  pt: {
    startFailedTitle: 'O Cookies-Bot não conseguiu iniciar',
    startFailed: 'O núcleo não respondeu. Detalhes:',
    stoppedTitle: 'O Cookies-Bot parou',
    stopped: 'O núcleo encerrou de forma inesperada. Abra o aplicativo de novo. Detalhes:',
    noDetails: '(sem mensagem de erro)',
  },
  en: {
    startFailedTitle: 'Cookies-Bot could not start',
    startFailed: 'The core did not respond. Details:',
    stoppedTitle: 'Cookies-Bot stopped',
    stopped: 'The core exited unexpectedly. Open the app again. Details:',
    noDetails: '(no error message)',
  },
};
const text = () => (app.getLocale().toLowerCase().startsWith('pt') ? TEXT.pt : TEXT.en);

/** @type {import('node:child_process').ChildProcess | null} */
let core = null;
let coreStderr = '';
let quitting = false;
/** @type {{ apiBase: string, token: string } | null} */
let config = null;

/** Starts the core and resolves with the port it announced. */
function startCore(token) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [CORE_ENTRY], {
      cwd: ROOT,
      env: {
        ...process.env,
        COOKIES_TOKEN: token,
        COOKIES_PORT: '0',
        // The core leaves when this process does; see the stdin pipe below.
        COOKIES_EXIT_WITH_PARENT: '1',
        // A page loaded from file:// sends "Origin: null".
        COOKIES_ALLOWED_ORIGINS: IS_DEV ? `${DEV_URL},http://localhost:5173` : 'null',
      },
      // stdin stays open and unused: its closing is how the core learns we died.
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    core = child;

    let stdout = '';
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(
      () => settle(reject, new Error(`timed out after ${CORE_START_TIMEOUT_MS} ms\n${coreStderr}`)),
      CORE_START_TIMEOUT_MS,
    );

    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const match = /^COOKIES_LISTENING (\{.*\})$/m.exec(stdout);
      if (!match) return;
      try {
        settle(resolve, JSON.parse(match[1]).port);
      } catch (error) {
        settle(reject, error);
      }
    });
    child.stderr.on('data', (chunk) => {
      // Keep only the tail: this is shown in an error dialog.
      coreStderr = (coreStderr + chunk).slice(-4_000);
    });
    child.on('error', (error) => settle(reject, error));
    child.on('exit', (code, signal) => {
      core = null;
      settle(reject, new Error(`exited with ${code ?? signal}\n${coreStderr}`));
      if (!quitting) {
        // The core died under an open window: nothing on screen can work anymore.
        console.error('cookies-bot: core exited unexpectedly:', code ?? signal, coreStderr);
        dialog.showErrorBox(text().stoppedTitle, `${text().stopped}\n\n${coreStderr || text().noDetails}`);
        app.quit();
      }
    });
  });
}

/** Asks the core to stop, and insists if it does not. */
function stopCore() {
  return new Promise((resolve) => {
    const child = core;
    if (!child) return resolve();
    const force = setTimeout(() => child.kill('SIGKILL'), CORE_STOP_GRACE_MS);
    child.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

function isAppUrl(url) {
  return IS_DEV ? url.startsWith(`${DEV_URL}/`) : url.startsWith('file://');
}

function createWindow() {
  const window = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 520,
    minHeight: 420,
    title: 'Cookies-Bot',
    webPreferences: {
      preload: join(ROOT, 'desktop/preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // The window only ever shows the app itself. Links to the web open in the
  // system browser; anything else is dropped.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (!isAppUrl(url)) event.preventDefault();
  });

  if (IS_DEV) void window.loadURL(`${DEV_URL}/`);
  else void window.loadFile(BUILT_PAGE);
}

if (!app.requestSingleInstanceLock()) {
  // A second copy would start a second core over the same data folder.
  app.quit();
} else {
  app.on('second-instance', () => {
    const [window] = BrowserWindow.getAllWindows();
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });

  // The preload asks for the address and the secret once, at page load. Only
  // the app's own page gets an answer.
  ipcMain.on('cookies:config', (event) => {
    event.returnValue = isAppUrl(event.senderFrame?.url ?? '') ? config : null;
  });

  app.on('window-all-closed', () => app.quit());

  app.on('will-quit', (event) => {
    if (!core) return;
    // Hold the quit until the core has written what it had to write.
    event.preventDefault();
    quitting = true;
    void stopCore().then(() => app.quit());
  });

  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => app.quit());

  // No top-level await here: Electron emits "ready" only after this module
  // finishes loading, so awaiting it at the top level would wait forever.
  void app.whenReady().then(async () => {
    // The chat needs no camera, microphone, location or notifications.
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));

    const token = randomBytes(32).toString('hex');
    try {
      const port = await startCore(token);
      config = { apiBase: `http://127.0.0.1:${port}`, token };
      createWindow();
    } catch (error) {
      quitting = true;
      console.error('cookies-bot: core failed to start:', error);
      dialog.showErrorBox(text().startFailedTitle, `${text().startFailed}\n\n${error?.message || text().noDetails}`);
      await stopCore();
      app.quit();
    }
  });
}
