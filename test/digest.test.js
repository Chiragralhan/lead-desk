import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { startTestServer } from './helpers.js';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIGEST_NOW = '2026-12-23T09:00:00+05:30';

test('digestWindow computes exact IST boundaries under TZ=UTC', () => {
  const script = `
    import { digestWindow } from './server/lib/digest.js';
    const w = digestWindow(new Date(${JSON.stringify(DIGEST_NOW)}));
    console.log(JSON.stringify({ ymd: w.ymd, start: w.start.toISOString(), end: w.end.toISOString() }));
  `;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT_DIR,
    env: { ...process.env, TZ: 'UTC' },
    encoding: 'utf8',
  });
  const actual = JSON.parse(stdout.trim());

  assert.deepEqual(actual, {
    ymd: '2026-12-22',
    start: '2026-12-21T18:30:00.000Z',
    end: '2026-12-22T18:29:59.999Z',
  });
});

test('POST /api/internal/digest includes all seven IST boundary cases accurately', async (t) => {
  const s = await startTestServer({ clock: () => new Date(DIGEST_NOW) });
  t.after(async () => {
    await s.close();
    s.db.close();
  });

  const insertLead = s.db.prepare(
    'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const fixtures = [
    ['PrevEnd', 'prev@mail.example', 'm', 'sales', '2026-12-21T18:29:59.999Z'],      // 2026-12-21 23:59:59.999 IST
    ['MidnightIST', 'mid@mail.example', 'm', 'sales', '2026-12-21T18:30:00.000Z'],   // 2026-12-22 00:00:00.000 IST
    ['LateNightIST', 'late@mail.example', 'm', 'accounts', '2026-12-21T20:00:00.000Z'], // 2026-12-22 01:30:00.000 IST
    ['Pre530IST', 'pre530@mail.example', 'm', 'sales', '2026-12-21T23:59:59.999Z'],  // 2026-12-22 05:29:59.999 IST
    ['At530IST', 'at530@mail.example', 'm', 'sales', '2026-12-22T00:00:00.000Z'],    // 2026-12-22 05:30:00.000 IST
    ['EndIST', 'end@mail.example', 'm', 'accounts', '2026-12-22T18:29:59.999Z'],     // 2026-12-22 23:59:59.999 IST
    ['NextDayIST', 'next@mail.example', 'm', 'sales', '2026-12-22T18:30:00.000Z'],   // 2026-12-23 00:00:00.000 IST
  ];
  for (const row of fixtures) insertLead.run(...row);

  const res = await s.request('/api/internal/digest', { method: 'POST' });
  assert.equal(res.status, 200);
  assert.equal(res.body.date, '2026-12-22');
  assert.equal(res.body.count, 5);
  assert.deepEqual(
    res.body.leads.map((l) => l.name),
    ['MidnightIST', 'LateNightIST', 'Pre530IST', 'At530IST', 'EndIST'],
  );

  const emails = s.db.prepare('SELECT to_addr, subject, body FROM outbox ORDER BY id').all();
  assert.equal(emails.length, 1);
  assert.equal(emails[0].to_addr, 'sales-head@leaddesk.example');
  assert.equal(emails[0].subject, 'Lead summary for 2026-12-22');
  assert.equal(
    emails[0].body,
    [
      '5 new leads on 2026-12-22:',
      '- MidnightIST (mid@mail.example), sales',
      '- LateNightIST (late@mail.example), accounts',
      '- Pre530IST (pre530@mail.example), sales',
      '- At530IST (at530@mail.example), sales',
      '- EndIST (end@mail.example), accounts',
    ].join('\n'),
  );
});
