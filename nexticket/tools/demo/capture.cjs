// Runs inside Electron (started by tools/demo/screenshots.mjs): signs in to the running demo as
// each role and saves a screenshot of each screen listed in SHOTS.
const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const BASE = process.env.DEMO_URL || 'http://localhost:5173';
const OUT = process.env.DEMO_SHOTS_DIR;
const PASSWORD = process.env.DEMO_PASSWORD;
const THEME = process.env.DEMO_THEME || 'light';

// [file, user (null = signed out), path, optional script to run on the page first]
const SHOTS = [
  ['01-sign-in', null, '/login'],
  ['02-dashboard-admin', 'admin', '/'],
  ['03-tickets', 'admin', '/tickets'],
  ['04-ticket-from-email', 'admin', '/tickets?q=Outlook', "[...document.querySelectorAll('a')].find(a => a.textContent.includes('Outlook keeps asking'))?.click()"],
  ['05-reply-review', 'admin', '/tickets?q=Outlook', `[...document.querySelectorAll('a')].find(a => a.textContent.includes('Outlook keeps asking'))?.click();
     await new Promise((r) => setTimeout(r, 1200));
     const box = document.querySelector('textarea');
     Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, 'Hi Meera, the saved password in Windows Credential Manager was out of date. I have cleared it; please restart Outlook and sign in once.');
     box.dispatchEvent(new Event('input', { bubbles: true }));
     await new Promise((r) => setTimeout(r, 300));
     [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Review before sending'))?.click();`],
  ['06-ticket-waiting-sla', 'admin', '/tickets?q=shared%20drive', "[...document.querySelectorAll('a')].find(a => a.textContent.includes('shared drive'))?.click()"],
  ['07-new-ticket', 'admin', '/tickets', "[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'New ticket')?.click()"],
  ['08-analytics', 'admin', '/analytics'],
  ['09-reports', 'admin', '/reports'],
  ['10-report-detail', 'admin', '/reports/1'],
  ['11-notifications', 'admin', '/notifications'],
  ['12-settings-sla', 'admin', '/settings/sla'],
  ['13-system-health', 'admin', '/system'],
  ['14-system-logs', 'admin', '/system/logs'],
  // The backup folder is shown as a full path on this PC (it includes the Windows user name):
  // shorten it to the part inside the project, since these pictures are committed.
  ['15-system-backups', 'admin', '/system/backups', `for (const el of document.querySelectorAll('.font-mono')) {
     const t = el.textContent, i = t.indexOf('.local');
     if (i > 0) el.textContent = '…' + t.slice(t.lastIndexOf('nexticket', i) - 1);
   }`],
  ['16-dashboard-engineer', 'asha', '/'],
  ['17-dashboard-requester', 'meera', '/'],
  ['18-requester-ticket', 'meera', '/tickets?q=Outlook', "[...document.querySelectorAll('a')].find(a => a.textContent.includes('Outlook keeps asking'))?.click()"],
  ['19-forgot-password', null, '/forgot-password'],
];

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function signIn(win, user) {
  await session.defaultSession.clearStorageData();
  await win.loadURL(`${BASE}/login`);
  await win.webContents.executeJavaScript(`localStorage.setItem('nexticket.theme', ${JSON.stringify(THEME)})`);
  await win.reload();
  // The page renders after load: wait for the sign-in form.
  for (let i = 0; i < 40 && !(await win.webContents.executeJavaScript("!!document.querySelector('input[autocomplete=current-password]')")); i++) await wait(250);
  if (!user) return;
  await win.webContents.executeJavaScript(`(() => {
    const set = (sel, v) => { const el = document.querySelector(sel); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
    set('input[autocomplete=username]', ${JSON.stringify(user)});
    set('input[autocomplete=current-password]', ${JSON.stringify(PASSWORD)});
    document.querySelector('form button[type=submit]').click();
  })()`);
  for (let i = 0; i < 40; i++) {
    if (await win.webContents.executeJavaScript("!!document.querySelector('nav[aria-label=Main]')")) return;
    await wait(250);
  }
  throw new Error(`could not sign in as ${user}`);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1440, height: 900, show: false, backgroundColor: '#ffffff', webPreferences: { backgroundThrottling: false } });
  // A hidden window doesn't run CSS transitions to the end, which can leave a menu item half-highlighted.
  win.webContents.on('dom-ready', () => { win.webContents.insertCSS('*, *::before, *::after { transition: none !important; animation: none !important; }'); });
  let current;
  try {
    for (const [file, user, route, script] of SHOTS) {
      if (user !== current) {
        await signIn(win, user);
        current = user;
      }
      // Navigate inside the app, as a user would (keeps the in-memory sign-in): click the menu
      // link when there is one, otherwise change the address.
      await win.webContents.executeJavaScript(`(() => {
        const link = document.querySelector('nav a[href="${route}"]');
        if (link) link.click();
        else { window.history.pushState({}, '', ${JSON.stringify(route)}); window.dispatchEvent(new PopStateEvent('popstate')); }
        document.activeElement?.blur?.();
      })()`);
      await wait(1500);
      if (script) {
        await win.webContents.executeJavaScript(`(async () => { ${script} })()`);
        await wait(1500);
      }
      const image = await win.webContents.capturePage();
      fs.writeFileSync(path.join(OUT, `${file}.png`), image.toPNG());
      process.stdout.write(`  saved ${file}.png\n`);
    }
  } catch (err) {
    process.stderr.write(`Screenshot failed: ${err.message}\n`);
    app.exit(1);
    return;
  }
  app.exit(0);
});
