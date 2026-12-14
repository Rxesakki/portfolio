// Sends a new email to the demo helpdesk mailbox and shows the ticket it becomes.
//   npm run demo:email
//   npm run demo:email -- --from "Divya Pillai <divya@example.invalid>" --subject "Wi-Fi is down" --body "No Wi-Fi in room B"
// (The demo must be running: npm run demo.)
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { LOCAL } from '../lib/local-env.mjs';
import { apiClient } from './seed.mjs';

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const SAMPLES = [
  { from: 'Divya Pillai <divya@example.invalid>', subject: 'Wi-Fi keeps dropping in meeting room B', body: 'Hi,\n\nThe Wi-Fi in meeting room B drops every few minutes during calls.\n\nDivya (Sales)' },
  { from: 'Meera Iyer <meera@example.invalid>', subject: 'Cannot print payslips to the Finance printer', body: 'Hello IT,\n\nThe Finance printer shows "offline" on my laptop since this morning.\n\nMeera' },
  { from: 'Karan Shah <karan@example.invalid>', subject: 'New joiner needs a laptop on Monday', body: 'Hi team,\n\nRavi joins Operations on Monday and will need a laptop and an email account.\n\nThanks,\nKaran' },
];

const stateDir = path.join(LOCAL, 'demo');
if (!existsSync(path.join(stateDir, 'm365.json'))) {
  console.error('The demo is not running. Start it first: npm run demo');
  process.exit(1);
}
const m365 = JSON.parse(readFileSync(path.join(stateDir, 'm365.json'), 'utf8'));
const state = JSON.parse(readFileSync(path.join(stateDir, 'state.json'), 'utf8'));

const sample = SAMPLES[Math.floor(Math.random() * SAMPLES.length)];
const from = arg('from') ?? sample.from;
const [, fromName, fromAddress] = /^\s*(?:"?([^"<]*?)"?\s*<)?([^<>\s]+@[^<>\s]+)>?\s*$/.exec(from) ?? [];
if (!fromAddress) {
  console.error('--from must be an email address, e.g. "Name <name@example.invalid>"');
  process.exit(1);
}
const email = { fromName: fromName || fromAddress, fromAddress, subject: arg('subject') ?? sample.subject, body: arg('body') ?? sample.body };

const sent = await fetch(`${m365.control}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(email) });
if (!sent.ok) {
  console.error(`Could not deliver the email: ${await sent.text()}`);
  process.exit(1);
}
console.log(`Email delivered to ${m365.mailbox}\n  From:    ${email.fromName} <${email.fromAddress}>\n  Subject: ${email.subject}\n`);

// Sync now instead of waiting for the next automatic sync (every 60 seconds in the demo).
const api = apiClient('http://127.0.0.1:4000/api');
const admin = await api.login('admin', state.password);
const boxes = await api.call('GET', '/mailboxes', admin);
const box = (boxes.items ?? boxes)[0];
const s = await api.call('POST', `/mailboxes/${box.id}/sync`, admin).catch((e) => ({ error: String(e) }));
if (s.syncLogId) {
  for (let i = 0; i < 30; i++) {
    const l = await api.call('GET', `/email-sync/logs/${s.syncLogId}`, admin);
    if (l.status !== 'RUNNING') break;
    await new Promise((r) => setTimeout(r, 1000));
  }
}
const list = await api.call('GET', `/tickets?q=${encodeURIComponent(email.subject)}&pageSize=5`, admin);
const t = list.items?.find((x) => x.title === email.subject);
console.log(t
  ? `It is now ticket ${t.ticketNumber} (${t.category?.name ?? 'category set automatically'}, ${t.status}).\nOpen: http://localhost:5173/tickets/${t.ticketNumber}`
  : 'The email was delivered; it becomes a ticket at the next sync (within a minute). Check Tickets in the app.');
