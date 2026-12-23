import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS_DIR = join(ROOT_DIR, 'server', 'migrations');

async function startServer(db, mailer) {
  const server = await new Promise((resolve) => {
    const s = createApp({ db, mailer }).listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

function makeCountingMailer(db, { delayMs = 20, failOnce = false } = {}) {
  const inner = createMailer(db, { delayMs });
  let calls = 0;
  let shouldFail = failOnce;
  return {
    get calls() {
      return calls;
    },
    setFail(v) {
      shouldFail = v;
    },
    async send(msg) {
      calls += 1;
      if (shouldFail) {
        shouldFail = false;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        throw new Error('Simulated SMTP outage');
      }
      return inner.send(msg);
    },
  };
}

async function postLead(base, body) {
  const res = await fetch(`${base}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test('sequential duplicate submission_id returns 201 then 200 with one lead and one email', async (t) => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = makeCountingMailer(db, { delayMs: 5 });
  const srv = await startServer(db, mailer);
  t.after(async () => {
    await srv.close();
    db.close();
  });

  const payload = { name: 'Ana', email: 'ana@mail.example', message: 'Quote please', submission_id: 'sid-seq-1' };
  const first = await postLead(srv.base, payload);
  const second = await postLead(srv.base, payload);

  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.id, first.body.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  assert.equal(mailer.calls, 1);
});

test('concurrent duplicate submission_id across two instances and connections creates one lead and one email', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'lead-desk-conc-'));
  const dbPath = join(tempDir, 'shared.db');
  const dbA = openDb(dbPath);
  migrate(dbA);
  const dbB = openDb(dbPath);

  const mailerA = makeCountingMailer(dbA, { delayMs: 40 });
  const mailerB = makeCountingMailer(dbB, { delayMs: 40 });
  const srvA = await startServer(dbA, mailerA);
  const srvB = await startServer(dbB, mailerB);

  t.after(async () => {
    await srvA.close();
    await srvB.close();
    dbA.close();
    dbB.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const payload = { name: 'Ben', email: 'ben@mail.example', message: 'Need help', submission_id: 'sid-conc-1' };
  const [resA, resB] = await Promise.all([postLead(srvA.base, payload), postLead(srvB.base, payload)]);

  assert.deepEqual([resA.status, resB.status].sort(), [200, 201]);
  assert.equal(resA.body.id, resB.body.id);
  assert.equal(dbA.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(dbA.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  assert.equal(mailerA.calls + mailerB.calls, 1);
});

test('equivalent normalized payloads match existing submission_id', async (t) => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = makeCountingMailer(db, { delayMs: 5 });
  const srv = await startServer(db, mailer);
  t.after(async () => {
    await srv.close();
    db.close();
  });

  const first = await postLead(srv.base, {
    name: '  Cara  ',
    email: 'Cara@Mail.Example',
    phone: '   ',
    message: '  Hello  ',
    team: 'unknown-team',
    submission_id: '  sid-norm-1  ',
  });
  const second = await postLead(srv.base, {
    name: 'Cara',
    email: 'cara@mail.example',
    message: 'Hello',
    team: 'sales',
    submission_id: 'sid-norm-1',
  });

  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.id, first.body.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  assert.equal(mailer.calls, 1);
});

test('reusing submission_id with a different payload returns 409 without side effects', async (t) => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = makeCountingMailer(db, { delayMs: 5 });
  const srv = await startServer(db, mailer);
  t.after(async () => {
    await srv.close();
    db.close();
  });

  const first = await postLead(srv.base, {
    name: 'Dev',
    email: 'dev@mail.example',
    message: 'Original message',
    team: 'sales',
    submission_id: 'sid-conflict-1',
  });
  const conflict = await postLead(srv.base, {
    name: 'Dev',
    email: 'dev@mail.example',
    message: 'Different message',
    team: 'sales',
    submission_id: 'sid-conflict-1',
  });

  assert.equal(first.status, 201);
  assert.equal(conflict.status, 409);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(db.prepare('SELECT message FROM leads WHERE id = ?').get(first.body.id).message, 'Original message');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  assert.equal(mailer.calls, 1);
});

test('immutable payload comparison returns 200 even after persisted lead fields are updated', async (t) => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = makeCountingMailer(db, { delayMs: 5 });
  const srv = await startServer(db, mailer);
  t.after(async () => {
    await srv.close();
    db.close();
  });

  const payload = {
    name: 'Eve',
    email: 'eve@mail.example',
    phone: '9800000001',
    message: 'Initial enquiry',
    team: 'sales',
    submission_id: 'sid-immut-1',
  };
  const first = await postLead(srv.base, payload);
  assert.equal(first.status, 201);

  // Simulate legitimate edit to the mutable lead record after submission.
  db.prepare('UPDATE leads SET phone = ?, message = ?, team = ? WHERE id = ?').run(
    '9999999999',
    'Updated after call',
    'accounts',
    first.body.id,
  );

  const retry = await postLead(srv.base, payload);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.id, first.body.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  assert.equal(mailer.calls, 1);
});

test('distinct submission_ids with identical customer info create distinct leads and emails', async (t) => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = makeCountingMailer(db, { delayMs: 5 });
  const srv = await startServer(db, mailer);
  t.after(async () => {
    await srv.close();
    db.close();
  });

  const r1 = await postLead(srv.base, { name: 'Fay', email: 'fay@mail.example', message: 'Hi', submission_id: 'sid-a' });
  const r2 = await postLead(srv.base, { name: 'Fay', email: 'fay@mail.example', message: 'Hi', submission_id: 'sid-b' });

  assert.equal(r1.status, 201);
  assert.equal(r2.status, 201);
  assert.notEqual(r1.body.id, r2.body.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 2);
  assert.equal(mailer.calls, 2);
});

test('missing, null, and blank submission_ids remain backward compatible', async (t) => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = makeCountingMailer(db, { delayMs: 5 });
  const srv = await startServer(db, mailer);
  t.after(async () => {
    await srv.close();
    db.close();
  });

  const base = { name: 'Gus', email: 'gus@mail.example', message: 'Hi' };
  const r1 = await postLead(srv.base, base);
  const r2 = await postLead(srv.base, { ...base, submission_id: null });
  const r3 = await postLead(srv.base, { ...base, submission_id: '' });
  const r4 = await postLead(srv.base, { ...base, submission_id: '   ' });

  for (const r of [r1, r2, r3, r4]) assert.equal(r.status, 201);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 4);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 4);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads WHERE submission_id IS NULL').get().n, 4);
});

test('non-string submission_id values are rejected with 400', async (t) => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = makeCountingMailer(db, { delayMs: 5 });
  const srv = await startServer(db, mailer);
  t.after(async () => {
    await srv.close();
    db.close();
  });

  for (const badId of [123, { id: 'x' }, ['x'], true]) {
    const res = await postLead(srv.base, {
      name: 'Hana',
      email: 'hana@mail.example',
      message: 'Hi',
      submission_id: badId,
    });
    assert.equal(res.status, 400, `Expected 400 for submission_id=${JSON.stringify(badId)}`);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0);
  assert.equal(mailer.calls, 0);
});

test('mailer failure before outbox insertion recovers cleanly on retry', async (t) => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = makeCountingMailer(db, { delayMs: 5, failOnce: true });
  const srv = await startServer(db, mailer);
  t.after(async () => {
    await srv.close();
    db.close();
  });

  const payload = { name: 'Iris', email: 'iris@mail.example', message: 'Hi', submission_id: 'sid-retry-1' };

  const failed = await postLead(srv.base, payload);
  assert.equal(failed.status, 500);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0);

  const recovered = await postLead(srv.base, payload);
  assert.equal(recovered.status, 200);
  const leadId = db.prepare('SELECT id FROM leads WHERE submission_id = ?').get('sid-retry-1').id;
  assert.equal(recovered.body.id, leadId);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  assert.equal(mailer.calls, 2);

  // Third retry must not resend.
  const third = await postLead(srv.base, payload);
  assert.equal(third.status, 200);
  assert.equal(third.body.id, leadId);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  assert.equal(mailer.calls, 2);
});

test('concurrent retries after mailer failure invoke the mailer only once', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'lead-desk-retry-conc-'));
  const dbPath = join(tempDir, 'shared.db');
  const dbA = openDb(dbPath);
  migrate(dbA);
  const dbB = openDb(dbPath);

  const mailerA = makeCountingMailer(dbA, { delayMs: 40, failOnce: true });
  const mailerB = makeCountingMailer(dbB, { delayMs: 40 });
  const srvA = await startServer(dbA, mailerA);
  const srvB = await startServer(dbB, mailerB);

  t.after(async () => {
    await srvA.close();
    await srvB.close();
    dbA.close();
    dbB.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const payload = { name: 'Jai', email: 'jai@mail.example', message: 'Retry me', submission_id: 'sid-retry-conc' };
  const first = await postLead(srvA.base, payload);
  assert.equal(first.status, 500);
  assert.equal(dbA.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(dbA.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0);

  const [rA, rB] = await Promise.all([postLead(srvA.base, payload), postLead(srvB.base, payload)]);
  assert.equal(rA.status, 200);
  assert.equal(rB.status, 200);
  assert.equal(rA.body.id, rB.body.id);
  assert.equal(dbA.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(dbA.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  // 1 failed call + exactly 1 successful retry call.
  assert.equal(mailerA.calls + mailerB.calls, 2);
});

test('sent-state update failure after mailer success does not reset email_status to pending', async (t) => {
  const db = openDb(':memory:');
  migrate(db);
  const origPrepare = db.prepare.bind(db);
  let failSentUpdate = true;
  db.prepare = (sql) => {
    const stmt = origPrepare(sql);
    if (sql.includes("email_status = 'sent'")) {
      return {
        ...stmt,
        run(...args) {
          if (failSentUpdate) {
            failSentUpdate = false;
            throw new Error('Simulated DB error updating sent state');
          }
          return stmt.run(...args);
        },
      };
    }
    return stmt;
  };

  const mailer = makeCountingMailer(db, { delayMs: 5 });
  const srv = await startServer(db, mailer);
  t.after(async () => {
    db.prepare = origPrepare;
    await srv.close();
    db.close();
  });

  const payload = { name: 'Kira', email: 'kira@mail.example', message: 'Hi', submission_id: 'sid-sent-fail' };
  const first = await postLead(srv.base, payload);
  assert.equal(first.status, 500);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  assert.equal(mailer.calls, 1);

  const stateRow = db.prepare('SELECT email_status FROM lead_submissions WHERE submission_id = ?').get('sid-sent-fail');
  assert.equal(stateRow.email_status, 'sending');

  // Retry must NOT re-send the already delivered email.
  const retry = await postLead(srv.base, payload);
  assert.equal(retry.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  assert.equal(mailer.calls, 1);
});

test('duplicate submission after application restart returns 200 with original lead ID', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'lead-desk-restart-'));
  const dbPath = join(tempDir, 'restart.db');
  t.after(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  const payload = { name: 'Leo', email: 'leo@mail.example', message: 'Persist me', submission_id: 'sid-restart-1' };

  const db1 = openDb(dbPath);
  migrate(db1);
  const m1 = makeCountingMailer(db1, { delayMs: 5 });
  const srv1 = await startServer(db1, m1);
  let first;
  try {
    first = await postLead(srv1.base, payload);
  } finally {
    await srv1.close();
    db1.close();
  }
  assert.equal(first.status, 201);

  const db2 = openDb(dbPath);
  migrate(db2);
  const m2 = makeCountingMailer(db2, { delayMs: 5 });
  const srv2 = await startServer(db2, m2);
  try {
    const second = await postLead(srv2.base, payload);
    assert.equal(second.status, 200);
    assert.equal(second.body.id, first.body.id);
    assert.equal(db2.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(db2.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
    assert.equal(m1.calls + m2.calls, 1);
  } finally {
    await srv2.close();
    db2.close();
  }
});

test('migration 005 applies cleanly over historical duplicate submission_ids and preserves them', async (t) => {
  const preDir = mkdtempSync(join(tmpdir(), 'lead-desk-hist-'));
  const db = openDb(':memory:');
  t.after(() => {
    db.close();
    rmSync(preDir, { recursive: true, force: true });
  });

  for (const f of ['001_init.sql', '002_notes.sql', '003_notes_content.sql', '004_backfill_notes_content.sql']) {
    copyFileSync(join(MIGRATIONS_DIR, f), join(preDir, f));
  }
  migrate(db, preDir);

  const ins = db.prepare('INSERT INTO leads (id, name, email, message, team, submission_id) VALUES (?, ?, ?, ?, ?, ?)');
  ins.run(1, 'Hist Dup', 'h@mail.example', 'Hi', 'sales', 'sid-hist-dup');
  ins.run(2, 'Hist Dup', 'h@mail.example', 'Hi', 'sales', 'sid-hist-dup');
  ins.run(3, 'Hist Null', 'n@mail.example', 'Hi', 'accounts', null);

  // Run real migrate(db) including 005.
  migrate(db);

  // Historical rows remain intact.
  const hist = db.prepare('SELECT id, submission_id FROM leads ORDER BY id').all().map((r) => ({ ...r }));
  assert.deepEqual(hist, [
    { id: 1, submission_id: 'sid-hist-dup' },
    { id: 2, submission_id: 'sid-hist-dup' },
    { id: 3, submission_id: null },
  ]);

  // New submissions after migration 005 are strictly deduplicated.
  const mailer = makeCountingMailer(db, { delayMs: 5 });
  const srv = await startServer(db, mailer);
  try {
    const p = { name: 'New', email: 'new@mail.example', message: 'Post 005', submission_id: 'sid-post-005' };
    const r1 = await postLead(srv.base, p);
    const r2 = await postLead(srv.base, p);
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 200);
    assert.equal(r2.body.id, r1.body.id);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 4);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await srv.close();
  }
});
