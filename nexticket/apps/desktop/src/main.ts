import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, net, safeStorage, session, shell, type IpcMainInvokeEvent } from 'electron';
import { autoUpdater } from 'electron-updater';
import { DesktopLog } from './log';
import { DEFAULT_SETTINGS, isServerPage, navigationDecision, normalizeServerUrl, parseSettings, type DesktopSettings } from './policy';

/**
 * NexTicket for Windows (Module 22). A thin, locked-down shell around the central NexTicket
 * server: it never talks to MySQL or Outlook itself. It adds what a browser tab can't:
 * a remembered server address, a sign-in that survives restarts (refresh token encrypted with
 * Windows DPAPI via safeStorage), an offline screen that reconnects by itself, start at
 * sign-in, logs, and updates published on the server.
 */

const smokeArg = process.argv.find((a) => a.startsWith('--smoke-test='));
if (smokeArg) {
  // Smoke test: a throwaway profile, so the real settings and sign-in are never touched.
  app.setPath('userData', mkdtempSync(path.join(os.tmpdir(), 'nexticket-smoke-')));
}

const startHidden = process.argv.includes('--hidden');
const userData = app.getPath('userData');
const settingsFile = path.join(userData, 'settings.json');
const sessionFile = path.join(userData, 'session.bin');
const log = new DesktopLog(path.join(userData, 'logs'));
let settings: DesktopSettings = loadSettings();
let win: BrowserWindow | null = null;
let retryTimer: NodeJS.Timeout | null = null;

function loadSettings(): DesktopSettings {
  try {
    return parseSettings(JSON.parse(readFileSync(settingsFile, 'utf8')));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(next: DesktopSettings): void {
  settings = next;
  const tmp = `${settingsFile}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  renameSync(tmp, settingsFile);
}

// --- Sign-in kept between restarts ------------------------------------------------------------

function readRefreshToken(): string | null {
  try {
    if (!existsSync(sessionFile) || !safeStorage.isEncryptionAvailable()) return null;
    return safeStorage.decryptString(readFileSync(sessionFile));
  } catch (err) {
    log.warn('Stored sign-in could not be read; signing in again will replace it', err);
    return null;
  }
}

function writeRefreshToken(token: string | null): void {
  if (!token) {
    rmSync(sessionFile, { force: true });
    return;
  }
  if (!safeStorage.isEncryptionAvailable()) {
    log.warn('Windows data protection is not available: the sign-in will not be remembered');
    return;
  }
  writeFileSync(sessionFile, safeStorage.encryptString(token), { mode: 0o600 });
}

/** Only pages of the configured server may read or change the stored sign-in. */
function fromServerPage(e: IpcMainInvokeEvent): boolean {
  return isServerPage(e.senderFrame?.url, settings.serverUrl);
}

ipcMain.handle('desktop:get-refresh', (e) => (fromServerPage(e) ? readRefreshToken() : null));
ipcMain.handle('desktop:set-refresh', (e, token: unknown) => {
  if (!fromServerPage(e)) return false;
  if (token !== null && (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(token))) return false;
  writeRefreshToken(token);
  return true;
});
ipcMain.handle('desktop:info', () => ({ version: app.getVersion(), serverUrl: settings.serverUrl, startAtLogin: settings.startAtLogin }));

// --- Server address (first run and "Server settings") -------------------------------------------

async function reachable(origin: string): Promise<boolean> {
  try {
    const res = await net.fetch(`${origin}/api/health/live`, { signal: AbortSignal.timeout(8000) });
    return res.ok;
  } catch {
    return false;
  }
}

ipcMain.handle('desktop:save-server', async (e, input: unknown) => {
  // Only the app's own setup page (a local file) may change the server.
  if (!e.senderFrame?.url.startsWith('file:')) return { ok: false, error: 'Not allowed' };
  const parsed = normalizeServerUrl(String(input ?? ''));
  if (!parsed.ok) return parsed;
  if (!(await reachable(parsed.url))) return { ok: false, error: `No NexTicket server answered at ${parsed.url}` };
  if (settings.serverUrl && settings.serverUrl !== parsed.url) writeRefreshToken(null); // never send a sign-in to another server
  saveSettings({ ...settings, serverUrl: parsed.url });
  log.info('Server address saved', parsed.url);
  void showServer();
  return { ok: true };
});

ipcMain.handle('desktop:retry', () => void showServer());

// --- Window -------------------------------------------------------------------------------

function page(name: 'setup' | 'offline'): string {
  return path.join(__dirname, 'pages', `${name}.html`);
}

async function showServer(): Promise<void> {
  if (!win) return;
  if (retryTimer) clearTimeout(retryTimer);
  if (!settings.serverUrl) {
    await win.loadFile(page('setup'));
    return;
  }
  if (await reachable(settings.serverUrl)) {
    log.info('Connected', settings.serverUrl);
    await win.loadURL(settings.serverUrl).catch((err) => log.warn('Loading the server failed', err));
    checkForUpdates();
  } else {
    showOffline();
  }
}

function showOffline(): void {
  if (!win) return;
  log.warn('Server not reachable; retrying', settings.serverUrl);
  void win.loadFile(page('offline'), { query: { server: settings.serverUrl ?? '' } });
  // API reconnection: try again by itself; the page also has a "Try again" button.
  retryTimer = setTimeout(() => void showServer(), 15_000);
}

function createWindow(): BrowserWindow {
  const b = settings.bounds;
  const w = new BrowserWindow({
    width: b?.width ?? 1280,
    height: b?.height ?? 820,
    x: b?.x,
    y: b?.y,
    minWidth: 900,
    minHeight: 600,
    title: 'NexTicket',
    show: false,
    backgroundColor: '#0b0b0b',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: true,
      devTools: !app.isPackaged,
    },
  });
  w.once('ready-to-show', () => (startHidden ? w.minimize() : w.show()));
  w.on('close', () => saveSettings({ ...settings, bounds: w.isMaximized() || w.isMinimized() ? settings.bounds : w.getBounds() }));

  const wc = w.webContents;
  wc.on('will-navigate', (e, url) => {
    const d = navigationDecision(url, settings.serverUrl);
    if (url.startsWith('file:') && url.includes('/pages/')) return; // the app's own pages
    if (d === 'allow') return;
    e.preventDefault();
    if (d === 'external') void shell.openExternal(url);
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (navigationDecision(url, settings.serverUrl) !== 'deny') void shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
    if (isMainFrame && settings.serverUrl && url.startsWith(settings.serverUrl) && code !== -3) {
      log.warn('Page failed to load', { code, description });
      showOffline();
    }
  });
  wc.on('render-process-gone', (_e, details) => {
    log.error('Window crashed; reloading', details);
    void showServer();
  });
  return w;
}

// --- Menu, start at sign-in, updates ------------------------------------------------------

function setStartAtLogin(on: boolean): void {
  app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: ['--hidden'] });
  saveSettings({ ...settings, startAtLogin: on });
  log.info(`Start at sign-in ${on ? 'on' : 'off'}`);
}

function buildMenu(): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'File',
        submenu: [
          { label: 'Server settings…', click: () => void win?.loadFile(page('setup')) },
          { label: 'Start NexTicket when I sign in to Windows', type: 'checkbox', checked: settings.startAtLogin, click: (item) => setStartAtLogin(item.checked) },
          { type: 'separator' },
          { label: 'Reload', accelerator: 'F5', click: () => void showServer() },
          { type: 'separator' },
          { role: 'quit', label: 'Exit' },
        ],
      },
      { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
      { label: 'View', submenu: [{ role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
      {
        label: 'Help',
        submenu: [
          { label: 'Open log folder', click: () => void shell.openPath(path.join(userData, 'logs')) },
          {
            label: 'About NexTicket',
            click: () => void dialog.showMessageBox({ type: 'info', title: 'NexTicket', message: `NexTicket ${app.getVersion()}`, detail: settings.serverUrl ? `Server: ${settings.serverUrl}` : 'No server set' }),
          },
        ],
      },
    ]),
  );
}

let updatesChecked = false;
/** Update-ready: installers published at <server>/desktop/ (latest.yml + NexTicket-Setup.exe). */
function checkForUpdates(): void {
  if (updatesChecked || !app.isPackaged || !settings.serverUrl || smokeArg) return;
  updatesChecked = true;
  autoUpdater.setFeedURL({ provider: 'generic', url: `${settings.serverUrl}/desktop/` });
  autoUpdater.logger = { info: (m: unknown) => log.info(`update: ${String(m)}`), warn: (m: unknown) => log.warn(`update: ${String(m)}`), error: (m: unknown) => log.warn(`update: ${String(m)}`), debug: () => {} };
  autoUpdater.checkForUpdatesAndNotify().catch((err) => log.info('No update information on the server', err));
}

// --- Life cycle ---------------------------------------------------------------------------

if (!smokeArg && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.whenReady().then(async () => {
    log.info(`NexTicket ${app.getVersion()} starting`, { packaged: app.isPackaged, hidden: startHidden });
    // No camera, microphone, location or notifications prompts from pages.
    session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'clipboard-sanitized-write'));
    buildMenu();
    win = createWindow();
    if (smokeArg) await smokeTest(smokeArg.slice('--smoke-test='.length));
    else await showServer();
  });

  app.on('window-all-closed', () => app.quit());
  // Graceful shutdown: settings are saved when the window closes; log the exit.
  app.on('before-quit', () => log.info('NexTicket closing'));
}

/** `NexTicket.exe --smoke-test=<server>`: starts, loads the server, checks the page and the bridge, exits 0 or 1. */
async function smokeTest(server: string): Promise<void> {
  const result: Record<string, unknown> = { server };
  try {
    const parsed = normalizeServerUrl(server);
    if (!parsed.ok) throw new Error(parsed.error);
    saveSettings({ ...settings, serverUrl: parsed.url });
    result.reachable = await reachable(parsed.url);
    if (!result.reachable) throw new Error('server not reachable');
    await win!.loadURL(parsed.url);
    await new Promise((r) => setTimeout(r, 1500));
    result.title = await win!.webContents.executeJavaScript('document.title');
    result.bridge = await win!.webContents.executeJavaScript("typeof window.nexticketDesktop === 'object' && window.nexticketDesktop.platform");
    result.signInForm = await win!.webContents.executeJavaScript("!!document.querySelector('input[autocomplete=username]')");
    result.ok = result.title === 'NexTicket' && result.bridge === 'windows';

    // Optional: sign in, then check the sign-in is kept encrypted and survives a reload.
    const user = process.env.NEXTICKET_SMOKE_USER;
    const pass = process.env.NEXTICKET_SMOKE_PASSWORD;
    if (result.ok && user && pass) {
      const wc = win!.webContents;
      await wc.executeJavaScript(`(() => {
        const set = (sel, v) => { const el = document.querySelector(sel); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
        set('input[autocomplete=username]', ${JSON.stringify(user)});
        set('input[autocomplete=current-password]', ${JSON.stringify(pass)});
        document.querySelector('form button[type=submit]').click();
      })()`);
      const signedIn = () => wc.executeJavaScript("!!document.querySelector('nav[aria-label=Main]')");
      for (let i = 0; i < 40 && !(await signedIn()); i++) await new Promise((r) => setTimeout(r, 250));
      result.signedIn = await signedIn();
      await new Promise((r) => setTimeout(r, 500));
      const stored = existsSync(sessionFile) ? readFileSync(sessionFile) : null;
      result.sessionEncrypted = !!stored && stored.length > 0 && !/^[A-Za-z0-9_-]{20,200}$/.test(stored.toString('latin1'));
      wc.reload();
      await new Promise((r) => wc.once('did-finish-load', () => r(null)));
      for (let i = 0; i < 40 && !(await signedIn()); i++) await new Promise((r) => setTimeout(r, 250));
      result.signedInAfterReload = await signedIn();
      result.ok = result.signedIn === true && result.sessionEncrypted === true && result.signedInAfterReload === true;
    }
  } catch (err) {
    result.ok = false;
    result.error = err instanceof Error ? err.message : String(err);
  }
  log.info('Smoke test', result);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  app.exit(result.ok ? 0 : 1);
}
