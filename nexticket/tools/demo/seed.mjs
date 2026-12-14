// Sample data for the demo, created through the real API (the same checks as real use).
// Everything is clearly sample data: people and addresses use the reserved example.invalid domain.

export const DEMO_USERS = [
  { username: 'asha', fullName: 'Asha Menon', role: 'IT_ENGINEER' },
  { username: 'vikram', fullName: 'Vikram Rao', role: 'IT_ENGINEER' },
  { username: 'meera', fullName: 'Meera Iyer', role: 'NORMAL_USER', department: 'Finance' },
  { username: 'karan', fullName: 'Karan Shah', role: 'NORMAL_USER', department: 'Operations' },
  { username: 'divya', fullName: 'Divya Pillai', role: 'NORMAL_USER', department: 'Sales' },
];

export function apiClient(base) {
  const call = async (method, path, token, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  };
  const login = async (identifier, password) => (await call('POST', '/auth/login', null, { identifier, password, clientType: 'WEB' })).accessToken;
  return { call, login };
}

/**
 * Creates the demo organisation. `sql(query, params)` runs against the demo database (used only
 * to skip the forced password change for the sample accounts).
 */
export async function seed({ api, state, m365, sql, log }) {
  const { call, login } = api;
  const pw = state.password;

  log('Creating the first Super Admin (setup)...');
  await call('POST', '/setup', null, { fullName: 'Demo Admin', email: 'admin@example.invalid', username: 'admin', password: pw, setupToken: state.setupToken });
  const admin = await login('admin', pw);

  log('Departments and people...');
  const dept = {};
  for (const name of ['Finance', 'Operations', 'Sales', 'Human Resources']) dept[name] = (await call('POST', '/departments', admin, { name })).id;
  const id = {};
  for (const u of DEMO_USERS) {
    const r = await call('POST', '/users', admin, { fullName: u.fullName, email: `${u.username}@example.invalid`, username: u.username, role: u.role, password: pw, ...(u.department ? { departmentId: dept[u.department] } : {}) });
    id[u.username] = r.user.id;
  }
  await sql('UPDATE users SET must_change_password = 0');
  const t = {};
  for (const u of DEMO_USERS) t[u.username] = await login(u.username, pw);

  log('Connecting the helpdesk mailbox (simulated Microsoft 365)...');
  const mailbox = await call('POST', '/mailboxes', admin, {
    displayName: 'IT Helpdesk', emailAddress: m365.mailbox, tenantId: m365.tenant, clientId: m365.client, clientSecret: m365.secret,
    syncEnabled: true, syncIntervalSeconds: 60, isReportSender: true,
  });

  log('Monthly report schedule...');
  const schedule = await call('GET', '/reports/schedule', admin);
  await call('PUT', '/reports/schedule', admin, {
    isEnabled: true, dayOfMonth: 1, timeOfDay: '09:00', senderMailboxId: mailbox.id, senderDisplayName: 'IT Support',
    subjectTemplate: schedule.subjectTemplate, bodyTemplate: schedule.bodyTemplate, attachmentFormat: 'BOTH',
    recipients: { to: ['it.manager@example.invalid'], cc: [], bcc: [] },
  });

  log('Sample tickets...');
  const ticket = async (token, body) => call('POST', '/tickets', token, body);
  const status = (token, ref, body) => call('POST', `/tickets/${ref}/status`, token, body);
  const inTwoDays = new Date(Date.now() + 2 * 86_400_000).toISOString();

  const t1 = await ticket(admin, { title: 'Laptop battery drains within an hour', description: 'Battery health shows 62%. Laptop is 3 years old.', category: 'HARDWARE', priority: 'HIGH', requester: { userId: id.meera } });
  await status(t.asha, t1.id, { status: 'IN_PROGRESS' });
  await call('POST', `/tickets/${t1.id}/notes`, t.asha, { body: 'Battery replacement ordered from the vendor; ETA Thursday.' });

  const t2 = await ticket(admin, { title: 'Need access to the Operations shared drive', description: 'Joined the Operations team this week.', category: 'USER_ACCESS', priority: 'MEDIUM', requester: { userId: id.karan } });
  await status(t.vikram, t2.id, { status: 'IN_PROGRESS' });
  await status(t.vikram, t2.id, { status: 'WAITING_FOR_RESPONSE', waitingReason: 'Waiting for the manager to approve the access request', followUpAt: inTwoDays });

  const t3 = await ticket(t.divya, { title: 'CRM dashboard loads very slowly', description: 'The sales dashboard takes over a minute to open since Monday.' });
  await status(t.asha, t3.id, { status: 'IN_PROGRESS' });
  await call('POST', `/tickets/${t3.id}/messages`, t.divya, { body: 'It is worse in the afternoon, around 3 pm.' });
  await status(t.asha, t3.id, { status: 'COMPLETED', resolutionNotes: 'Cleared the report cache and added an index on the opportunities table. Dashboard opens in 4 seconds.' });

  await ticket(t.meera, { title: 'Printer on the 2nd floor shows a paper jam', description: 'No paper is visibly stuck. Tried turning it off and on.' });

  const t5 = await ticket(admin, { title: 'Suspicious email asking to confirm bank details', description: 'Received an email that looks like it is from the CFO asking for bank details.', category: 'SECURITY', priority: 'CRITICAL', requester: { userId: id.karan } });
  await status(t.vikram, t5.id, { status: 'IN_PROGRESS' });

  const t6 = await ticket(t.divya, { title: 'Excel crashes when opening large files', description: 'Files over 50 MB close Excel immediately.' });
  await status(t.vikram, t6.id, { status: 'IN_PROGRESS' });
  await status(t.vikram, t6.id, { status: 'COMPLETED', resolutionNotes: 'Installed the 64-bit version of Office.' });

  // Two tickets from earlier weeks, so the monthly comparison and trends have history.
  const t7 = await ticket(admin, { title: 'Monitor flickers after the docking station update', description: 'Second monitor flickers every few seconds.', category: 'HARDWARE', priority: 'MEDIUM', requester: { userId: id.meera } });
  await status(t.asha, t7.id, { status: 'IN_PROGRESS' });
  await status(t.asha, t7.id, { status: 'COMPLETED', resolutionNotes: 'Rolled back the docking station firmware and replaced the cable.' });
  const t8 = await ticket(admin, { title: 'Reset multi-factor authentication on a new phone', description: 'Changed phones; the authenticator app was not moved.', category: 'USER_ACCESS', priority: 'HIGH', requester: { userId: id.karan } });
  await status(t.vikram, t8.id, { status: 'IN_PROGRESS' });
  await status(t.vikram, t8.id, { status: 'COMPLETED', resolutionNotes: 'Verified identity by phone and re-registered the authenticator.' });

  log('Spreading the sample tickets over the past weeks...');
  // Minutes before now: created, first response / work started, waiting, completed.
  const timeline = [
    [t1.id, { created: 3 * 1440 + 260, started: 3 * 1440 + 235 }],
    [t2.id, { created: 6 * 1440 + 300, started: 6 * 1440 + 260, waiting: 6 * 1440 + 140 }],
    [t3.id, { created: 12 * 1440 + 420, started: 12 * 1440 + 405, completed: 11 * 1440 + 120 }],
    [t5.id, { created: 130, started: 120 }],
    [t6.id, { created: 20 * 1440 + 380, started: 20 * 1440 + 320, completed: 20 * 1440 + 80 }],
    [t7.id, { created: 35 * 1440 + 500, started: 35 * 1440 + 470, completed: 34 * 1440 + 200 }],
    [t8.id, { created: 41 * 1440 + 300, started: 41 * 1440 + 290, completed: 41 * 1440 + 170 }],
  ];
  for (const [ticketId, m] of timeline) {
    const at = (min) => (min == null ? null : new Date(Date.now() - min * 60_000));
    await sql(
      `UPDATE tickets SET created_at = ?, first_response_at = IF(first_response_at IS NULL, NULL, ?), work_started_at = IF(work_started_at IS NULL, NULL, ?),
         assigned_at = IF(assigned_at IS NULL, NULL, ?), completed_at = IF(completed_at IS NULL, NULL, ?) WHERE id = ?`,
      [at(m.created), at(m.started), at(m.started), at(m.started), at(m.completed), ticketId],
    );
    await sql('UPDATE tickets SET resolution_minutes = TIMESTAMPDIFF(MINUTE, created_at, completed_at) WHERE id = ? AND completed_at IS NOT NULL', [ticketId]);
    await sql(
      `UPDATE ticket_history SET created_at = CASE
         WHEN action = 'created' THEN ?
         WHEN field_name = 'status' AND new_value = 'COMPLETED' THEN ?
         WHEN field_name = 'status' AND new_value = 'WAITING_FOR_RESPONSE' THEN ?
         ELSE ? END WHERE ticket_id = ?`,
      [at(m.created), at(m.completed ?? m.started), at(m.waiting ?? m.started), at(m.started), ticketId],
    );
    await sql('UPDATE ticket_messages SET created_at = ? WHERE ticket_id = ?', [at(m.started - 10), ticketId]);
    await sql('UPDATE ticket_notes SET created_at = ? WHERE ticket_id = ?', [at(m.started - 20), ticketId]);
  }
  // SLA is recalculated from the timeline by the SLA worker (within a minute).
  await sql(`DELETE FROM ticket_sla WHERE ticket_id IN (${timeline.map(() => '?').join(',')}) AND ticket_id NOT IN (SELECT id FROM tickets WHERE status = 'COMPLETED')`, timeline.map(([i]) => i));

  log('First mailbox sync (sample emails become tickets)...');
  const s = await call('POST', `/mailboxes/${mailbox.id}/sync`, admin);
  for (let i = 0; i < 30; i++) {
    const l = await call('GET', `/email-sync/logs/${s.syncLogId}`, admin);
    if (l.status !== 'RUNNING') break;
    await new Promise((r) => setTimeout(r, 1000));
  }

  log("Last month's report, generated and emailed...");
  await call('POST', '/reports/generate', admin, { send: true });

  log('A first backup...');
  await call('POST', '/system/backups', admin, {});
  return { admin, mailboxId: mailbox.id };
}
