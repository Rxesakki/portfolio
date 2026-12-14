// Super Admin tasks that have no screen in the web app yet: departments, users and mailboxes.
// It talks to the NexTicket API like the web app does and asks for your password each time
// (nothing is saved). Usage, from the nexticket folder:
//
//   npm run admin -- --server https://desk.example.com <command> [options]
//
//   departments                                   list departments
//   add-department "Finance"                      add one
//   users                                         list users
//   add-user --name "Asha Menon" --email asha@yourcompany.com --username asha
//            --role IT_ENGINEER|NORMAL_USER|SUPER_ADMIN [--department "Finance"]
//                                                 add a user; prints a one-time invitation link
//   mailboxes                                     list mailboxes
//   add-mailbox --address helpdesk@yourcompany.com --tenant <tenant id> --client <client id> [--name "IT Helpdesk"]
//                                                 connect a Microsoft 365 mailbox (asks for the client secret), then test it
//   unlock <username>                             unlock an account locked after failed sign-ins
//   reset-link <username>                         a one-time link for the user to choose a new password
//   test-mailbox <id>                             check the connection to Microsoft 365
//   set-mailbox-secret <id> [--tenant <id>] [--client <id>]
//                                                 replace an expiring client secret (asks for it), then test
//
// Options: --server (default http://127.0.0.1:4000, the demo), --user (default admin).
import readline from 'node:readline';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const server = opt('server', 'http://127.0.0.1:4000').replace(/\/+$/, '');
const adminUser = opt('user', 'admin');
const flags = {};
for (const name of ['name', 'email', 'username', 'role', 'department', 'address', 'tenant', 'client']) flags[name] = opt(name);
const [command, ...rest] = argv;

const COMMANDS = ['departments', 'add-department', 'users', 'add-user', 'unlock', 'reset-link', 'mailboxes', 'add-mailbox', 'test-mailbox', 'set-mailbox-secret'];
if (!COMMANDS.includes(command)) {
  console.log('Usage: npm run admin -- --server https://desk.example.com <command>\nCommands: ' + COMMANDS.join(', ') + '\nDetails: see the top of tools/admin.mjs or docs/GETTING_STARTED.md step P.');
  process.exit(command ? 1 : 0);
}

/** Reads a line without showing it (passwords, secrets). Piped input is read as is. */
let pipedLines;
async function ask(question, { hidden = false } = {}) {
  if (!process.stdin.isTTY) {
    pipedLines ??= (async function* () { for await (const l of readline.createInterface({ input: process.stdin })) yield l; })();
    process.stdout.write(question + '\n');
    return ((await pipedLines.next()).value ?? '').trim();
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) rl._writeToOutput = (s) => { if (s.includes(question)) rl.output.write(s); };
  const answer = await new Promise((resolve) => rl.question(question, resolve));
  rl.close();
  if (hidden) process.stdout.write('\n');
  return answer.trim();
}

const api = async (method, path, token, body) => {
  let res;
  try {
    res = await fetch(`${server}/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(`Cannot reach ${server} (${err.cause?.code ?? err.message}). Check the address and that NexTicket is running.`);
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const details = data?.error?.details?.map?.((d) => `${d.path ?? ''} ${d.message}`.trim()).join('; ');
    throw new Error(`${data?.error?.message ?? res.statusText}${details ? ` (${details})` : ''}`);
  }
  return data;
};

function need(...names) {
  const missing = names.filter((n) => !flags[n]);
  if (missing.length) throw new Error(`Missing ${missing.map((n) => `--${n}`).join(', ')}`);
}

const table = (rows, cols) => {
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length)));
  console.log(cols.map((c, i) => c.padEnd(w[i])).join('  '));
  for (const r of rows) console.log(cols.map((c, i) => String(r[c] ?? '').padEnd(w[i])).join('  '));
  if (!rows.length) console.log('(none)');
};

// The web app's address: the same server in production; the Vite dev server for the demo.
const webAddress = () => server.replace(/^http:\/\/(127\.0\.0\.1|localhost):4000$/, 'http://localhost:5173');
const istTime = (iso) => new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

async function findUser(token, username) {
  if (!username) throw new Error('Give the username, e.g. unlock meera');
  const list = await api('GET', `/users?q=${encodeURIComponent(username)}&pageSize=50`, token);
  const user = list.items.find((u) => u.username.toLowerCase() === username.toLowerCase());
  if (!user) throw new Error(`No user "${username}". List them with: users`);
  return user;
}

async function testMailbox(token, id) {
  const t = await api('POST', `/mailboxes/${id}/test`, token);
  if (t.ok) console.log(`Connection test: OK (folder "${t.folder?.displayName ?? 'Inbox'}" reachable)`);
  else {
    console.log(`Connection test FAILED: ${t.error?.message ?? t.error?.kind}`);
    process.exitCode = 1;
  }
}

try {
  const password = await ask(`Password for ${adminUser} on ${server}: `, { hidden: true });
  const login = await api('POST', '/auth/login', null, { identifier: adminUser, password, clientType: 'WEB' });
  const token = login.accessToken;
  if (!token) throw new Error('Signed in, but the password must be changed first: sign in to the web app once.');

  switch (command) {
    case 'departments': {
      const d = await api('GET', '/departments', token);
      table((d.items ?? d).map((x) => ({ id: x.id, name: x.name, active: x.isActive ?? '' })), ['id', 'name']);
      break;
    }
    case 'add-department': {
      if (!rest[0]) throw new Error('Give the department name, e.g. add-department "Finance"');
      const d = await api('POST', '/departments', token, { name: rest[0] });
      console.log(`Department "${d.name}" added (id ${d.id}).`);
      break;
    }
    case 'users': {
      const u = await api('GET', '/users?pageSize=100', token);
      table(u.items.map((x) => ({ id: x.id, username: x.username, name: x.fullName, role: x.roles?.join(',') ?? x.role, status: x.status, department: x.department?.name ?? '' })), ['id', 'username', 'name', 'role', 'status', 'department']);
      break;
    }
    case 'add-user': {
      need('name', 'email', 'username', 'role');
      const role = flags.role.toUpperCase();
      let departmentId;
      if (flags.department) {
        const d = await api('GET', '/departments', token);
        const found = (d.items ?? d).find((x) => x.name.toLowerCase() === flags.department.toLowerCase());
        if (!found) throw new Error(`No department "${flags.department}". Add it first: add-department "${flags.department}"`);
        departmentId = found.id;
      }
      const r = await api('POST', '/users', token, { fullName: flags.name, email: flags.email, username: flags.username, role, invite: true, ...(departmentId ? { departmentId } : {}) });
      console.log(`User ${r.user.username} added (${role}).`);
      console.log(`\nInvitation link (send it to ${flags.email} only; it works once):\n  ${webAddress()}/reset-password#token=${r.invitation.token}`);
      console.log(`Valid until ${istTime(r.invitation.expiresAt)} IST. They choose their own password with it.`);
      break;
    }
    case 'unlock': {
      const user = await findUser(token, rest[0]);
      await api('POST', `/users/${user.id}/unlock`, token);
      console.log(`${user.username} is unlocked and can sign in again.`);
      break;
    }
    case 'reset-link': {
      const user = await findUser(token, rest[0]);
      const r = await api('POST', `/users/${user.id}/reset-password`, token, { mode: 'link' });
      console.log(`Password reset link for ${user.username} (send it to ${user.email} only; it works once):\n  ${webAddress()}/reset-password#token=${r.resetToken}`);
      console.log(`Valid until ${istTime(r.expiresAt)} IST.`);
      break;
    }
    case 'mailboxes': {
      const m = await api('GET', '/mailboxes', token);
      table((m.items ?? m).map((x) => ({ id: x.id, address: x.emailAddress, name: x.displayName, sync: x.syncEnabled ? `every ${x.syncIntervalSeconds}s` : 'off', reports: x.isReportSender ? 'sender' : '' })), ['id', 'address', 'name', 'sync', 'reports']);
      break;
    }
    case 'add-mailbox': {
      need('address', 'tenant', 'client');
      const clientSecret = await ask('Client secret (from Azure, not shown): ', { hidden: true });
      const m = await api('POST', '/mailboxes', token, {
        displayName: flags.name ?? 'IT Helpdesk', emailAddress: flags.address, tenantId: flags.tenant, clientId: flags.client, clientSecret,
        syncEnabled: true, syncIntervalSeconds: 60, isReportSender: true,
      });
      console.log(`Mailbox ${m.emailAddress} added (id ${m.id}); sync every 60 seconds; used to send replies and monthly reports.`);
      await testMailbox(token, m.id);
      break;
    }
    case 'test-mailbox':
      await testMailbox(token, Number(rest[0]));
      break;
    case 'set-mailbox-secret': {
      const clientSecret = await ask('New client secret (not shown): ', { hidden: true });
      // --tenant / --client also correct a wrong tenant or client id at the same time.
      await api('PATCH', `/mailboxes/${Number(rest[0])}`, token, { clientSecret, ...(flags.tenant ? { tenantId: flags.tenant } : {}), ...(flags.client ? { clientId: flags.client } : {}) });
      console.log(`Client secret replaced${flags.tenant || flags.client ? ' (and the tenant/client id)' : ''}.`);
      await testMailbox(token, Number(rest[0]));
      break;
    }
  }
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exitCode = 1;
}
