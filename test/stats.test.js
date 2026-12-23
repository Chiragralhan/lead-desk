import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

async function listen(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base, close: () => new Promise((r) => server.close(r)) };
}

test('multiple instances sharing one database return consistent leadsToday', async (t) => {
  const db = openDb(':memory:');
  migrate(db);

  let now = new Date();
  const clock = () => now;
  const mailer = createMailer(db, { delayMs: 5 });
  const srvA = await listen(createApp({ db, mailer, clock }));
  const srvB = await listen(createApp({ db, mailer, clock }));

  t.after(async () => {
    await srvA.close();
    await srvB.close();
    db.close();
  });

  const postRes = await fetch(`${srvA.base}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Multi Test', email: 'multi@mail.example', message: 'Hello' }),
  });
  assert.equal(postRes.status, 201);
  const { id } = await postRes.json();

  const persisted = db.prepare('SELECT id, created_at FROM leads WHERE id = ?').get(id);
  assert.ok(persisted, 'Expected created lead to be persisted');
  // Pin clock to the persisted UTC timestamp so this test cannot flake across midnight.
  now = new Date(persisted.created_at);

  const statsA = await (await fetch(`${srvA.base}/api/stats`)).json();
  const statsB = await (await fetch(`${srvB.base}/api/stats`)).json();

  assert.deepEqual(statsA, { leadsToday: 1 });
  assert.deepEqual(statsB, { leadsToday: 1 });
});

test('pre-existing persisted leads are counted immediately after startup', async (t) => {
  const db = openDb(':memory:');
  migrate(db);

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)',
  );
  insertLead.run('Yesterday', 'y@mail.example', 'm', '2026-12-22T10:00:00.000Z');
  insertLead.run('Today1', 't1@mail.example', 'm', '2026-12-23T01:00:00.000Z');
  insertLead.run('Today2', 't2@mail.example', 'm', '2026-12-23T04:00:00.000Z');

  const srv = await listen(
    createApp({ db, mailer: createMailer(db, { delayMs: 5 }), clock: () => new Date('2026-12-23T10:00:00+05:30') }),
  );
  t.after(async () => {
    await srv.close();
    db.close();
  });

  const stats = await (await fetch(`${srv.base}/api/stats`)).json();
  assert.deepEqual(stats, { leadsToday: 2 });
});

test('IST midnight rollover updates GET /api/stats without a new POST', async (t) => {
  const db = openDb(':memory:');
  migrate(db);

  db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)').run(
    'Day1Lead',
    'd1@mail.example',
    'm',
    '2026-12-23T12:00:00.000Z',
  );

  let now = new Date('2026-12-23T23:59:59.999+05:30');
  const srv = await listen(createApp({ db, mailer: createMailer(db, { delayMs: 5 }), clock: () => now }));
  t.after(async () => {
    await srv.close();
    db.close();
  });

  const beforeMidnight = await (await fetch(`${srv.base}/api/stats`)).json();
  assert.deepEqual(beforeMidnight, { leadsToday: 1 });

  now = new Date('2026-12-24T00:00:00.000+05:30');
  const afterMidnight = await (await fetch(`${srv.base}/api/stats`)).json();
  assert.deepEqual(afterMidnight, { leadsToday: 0 });
});

test('exact IST day boundaries are respected under TZ=UTC', () => {
  const script = `
    import { openDb, migrate } from './server/db.js';
    import { createApp } from './server/app.js';
    import { createMailer } from './server/lib/mailer.js';

    const db = openDb(':memory:');
    migrate(db);
    const ins = db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)');
    ins.run('PrevDayEnd', 'prev@mail.example', 'm', '2026-12-22T18:29:59.999Z');   // 2026-12-22 23:59:59.999 IST
    ins.run('DayStart', 'start@mail.example', 'm', '2026-12-22T18:30:00.000Z');    // 2026-12-23 00:00:00.000 IST
    ins.run('LateNight', 'late@mail.example', 'm', '2026-12-22T20:00:00.000Z');    // 2026-12-23 01:30:00.000 IST
    ins.run('DayEnd', 'end@mail.example', 'm', '2026-12-23T18:29:59.999Z');        // 2026-12-23 23:59:59.999 IST
    ins.run('NextDayStart', 'next@mail.example', 'm', '2026-12-23T18:30:00.000Z'); // 2026-12-24 00:00:00.000 IST

    let now = new Date('2026-12-23T01:30:00+05:30'); // 2026-12-22T20:00:00.000Z in UTC
    const srv = await new Promise((resolve) => {
      const s = createApp({ db, mailer: createMailer(db, { delayMs: 5 }), clock: () => now }).listen(0, () => resolve(s));
    });
    const base = 'http://127.0.0.1:' + srv.address().port;
    try {
      const atLateNight = await (await fetch(base + '/api/stats')).json();
      now = new Date('2026-12-23T12:00:00+05:30');
      const atMidday = await (await fetch(base + '/api/stats')).json();
      console.log(JSON.stringify({ atLateNight, atMidday }));
    } finally {
      await new Promise((r) => srv.close(r));
      db.close();
    }
  `;

  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT_DIR,
    env: { ...process.env, TZ: 'UTC' },
    encoding: 'utf8',
    timeout: 10000,
  });

  assert.deepEqual(JSON.parse(stdout.trim()), {
    atLateNight: { leadsToday: 3 },
    atMidday: { leadsToday: 3 },
  });
});
