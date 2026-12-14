// Simulated Microsoft 365 for the demo (no Azure registration needed). It is the same simulated
// Microsoft Graph server the automated tests use, plus a small local control port:
//   POST /messages   {fromName, fromAddress, subject, body}  -> a new email arrives in the inbox
//   GET  /sent                                                -> emails NexTicket sent (replies, reports)
// Writes its address and credentials to .local/demo/m365.json for tools/demo/start.mjs.
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { CLIENT, FakeGraph, SECRET, TENANT } from '../../apps/server/test/helpers/fake-graph.ts';

const MAILBOX = 'helpdesk@example.invalid';
const stateFile = path.resolve(process.env.DEMO_STATE_DIR ?? '.', 'm365.json');
const controlPort = Number(process.env.DEMO_M365_CONTROL_PORT ?? 4912);

const g = new FakeGraph();
await g.start();
g.addMailbox(MAILBOX);

export interface SampleEmail { fromName: string; fromAddress: string; subject: string; body: string; headers?: { name: string; value: string }[] }

const add = (m: SampleEmail) =>
  g.addMessage(MAILBOX, {
    subject: m.subject,
    from: { name: m.fromName, address: m.fromAddress },
    body: { contentType: 'text', content: m.body },
    ...(m.headers ? { headers: [...m.headers, { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Internal' }] } : {}),
  });

if (process.env.DEMO_M365_SEED === '1') {
  // Sample emails waiting in the inbox the first time the demo starts.
  add({ fromName: 'Meera Iyer', fromAddress: 'meera@example.invalid', subject: 'Outlook keeps asking for my password', body: 'Hi IT,\n\nSince this morning Outlook asks for my password every few minutes, even after I enter it.\n\nThanks,\nMeera (Finance)' });
  add({ fromName: 'Karan Shah', fromAddress: 'karan@example.invalid', subject: 'VPN disconnects every 30 minutes', body: 'Hello,\n\nWorking from home today and the VPN drops roughly every 30 minutes. I have to reconnect each time.\n\nKaran' });
  add({ fromName: 'Vendor Support', fromAddress: 'support@vendor.example', subject: 'Request: access to the invoice portal', body: 'Dear IT team,\n\nPlease create an account for our accounts manager on your invoice portal.\n\nRegards,\nVendor Support' });
  // Bulk mail: the default filter rules keep this out (shown in the email ledger as filtered).
  add({ fromName: 'Marketing News', fromAddress: 'news@marketing.example', subject: 'Our December newsletter', body: 'Read our latest news...', headers: [{ name: 'List-Unsubscribe', value: '<mailto:unsubscribe@marketing.example>' }, { name: 'Precedence', value: 'bulk' }] });
}

createServer((req, res) => {
  const reply = (code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.method === 'GET' && req.url === '/sent') return reply(200, g.sent.map((s) => ({ mailbox: s.mailbox, action: s.action ?? 'send', subject: s.body?.message?.subject ?? s.body?.comment ?? '', to: (s.body?.message?.toRecipients ?? []).map((r: { emailAddress: { address: string } }) => r.emailAddress.address), attachments: (s.body?.message?.attachments ?? []).map((a: { name: string }) => a.name) })));
  if (req.method === 'POST' && req.url === '/messages') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        const m = JSON.parse(raw) as SampleEmail;
        if (!m.fromAddress || !m.subject) return reply(400, { error: 'fromAddress and subject are required' });
        const msg = add({ fromName: m.fromName || m.fromAddress, fromAddress: m.fromAddress, subject: m.subject, body: m.body || '' });
        reply(201, { id: msg.id });
      } catch {
        reply(400, { error: 'invalid JSON' });
      }
    });
    return;
  }
  reply(404, { error: 'not found' });
}).listen(controlPort, '127.0.0.1');

writeFileSync(stateFile, JSON.stringify({ url: g.url, tenant: TENANT, client: CLIENT, secret: SECRET, mailbox: MAILBOX, control: `http://127.0.0.1:${controlPort}` }, null, 2));
console.log(`Simulated Microsoft 365 ready (${MAILBOX})`);
setInterval(() => {}, 1 << 30);
