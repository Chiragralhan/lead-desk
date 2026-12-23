import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

function instrumentDb(db) {
  const origPrepare = db.prepare.bind(db);
  let count = 0;
  let active = false;

  db.prepare = (sql) => {
    const stmt = origPrepare(sql);
    const wrap = (fn) => (...args) => {
      if (active) count += 1;
      return fn(...args);
    };
    return {
      get: wrap(stmt.get.bind(stmt)),
      all: wrap(stmt.all.bind(stmt)),
      run: wrap(stmt.run.bind(stmt)),
    };
  };

  return {
    start() {
      count = 0;
      active = true;
    },
    stop() {
      active = false;
      return count;
    },
    restore() {
      active = false;
      db.prepare = origPrepare;
    },
  };
}

function seedUsers(db) {
  const ins = db.prepare('INSERT INTO users (id, name, email, role, team) VALUES (?, ?, ?, ?, ?)');
  ins.run(1, 'Asha Rao', 'asha@mail.example', 'admin', 'sales');
  ins.run(2, 'Ravi Menon', 'ravi@mail.example', 'manager', 'sales');
  ins.run(3, 'Meera Shah', 'meera@mail.example', 'manager', 'accounts');
  ins.run(4, 'Kabir Singh', 'kabir@mail.example', 'member', 'sales');
  ins.run(5, 'Neha Iyer', 'neha@mail.example', 'member', 'accounts');
}

function seedLeads(db, n) {
  const insLead = db.prepare(
    'INSERT INTO leads (name, email, phone, message, source, team, owner_id, submission_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insNote = db.prepare('INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)');
  const base = Date.parse('2026-12-23T12:00:00.000Z');

  for (let i = 0; i < n; i++) {
    const team = i % 3 === 0 ? 'accounts' : 'sales';
    const owners = team === 'sales' ? [2, 4, null] : [3, 5, null];
    const ownerId = owners[i % owners.length];
    const createdAt = new Date(base - i * 60_000).toISOString();
    const { lastInsertRowid } = insLead.run(
      `Lead ${i}`,
      `lead${i}@mail.example`,
      `9800000${String(i).padStart(3, '0')}`,
      `Message ${i}`,
      'website',
      team,
      ownerId,
      `sub-${i}`,
      createdAt,
    );
    for (let j = 0; j < i % 3; j++) {
      const authorId = team === 'sales' ? 2 : 3;
      insNote.run(lastInsertRowid, authorId, `Note ${j}`, `Note ${j}`, createdAt);
    }
  }
}

async function startServer(db) {
  const server = await new Promise((resolve) => {
    const s = createApp({ db, mailer: createMailer(db, { delayMs: 5 }) }).listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

test('GET /api/leads executes exactly 2 queries for 10 and 100 leads', async (t) => {
  for (const n of [10, 100]) {
    await t.test(`${n} leads`, async (st) => {
      const db = openDb(':memory:');
      migrate(db);
      seedUsers(db);
      seedLeads(db, n);

      const meter = instrumentDb(db);
      const srv = await startServer(db);
      st.after(async () => {
        meter.restore();
        await srv.close();
        db.close();
      });

      meter.start();
      const res = await fetch(`${srv.base}/api/leads`, { headers: { 'x-user-id': '1' } });
      const queryCount = meter.stop();

      assert.equal(res.status, 200);
      const rows = await res.json();
      assert.equal(rows.length, n);
      assert.equal(queryCount, 2, `Expected 2 queries for ${n} leads, got ${queryCount}`);
    });
  }
});

test('GET /api/leads preserves all lead fields, owner_name, notes_count, and descending created_at order', async (t) => {
  const db = openDb(':memory:');
  migrate(db);
  seedUsers(db);

  const insLead = db.prepare(
    'INSERT INTO leads (id, name, email, phone, message, source, team, owner_id, submission_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insNote = db.prepare('INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)');

  insLead.run(1, 'Oldest Unassigned No Notes', 'o@mail.example', null, 'm1', 'website', 'sales', null, null, '2026-12-20T10:00:00.000Z');
  insLead.run(2, 'Assigned No Notes', 'a0@mail.example', '999', 'm2', 'website', 'sales', 2, 'sub-2', '2026-12-21T10:00:00.000Z');
  insLead.run(3, 'Unassigned One Note', 'u1@mail.example', '888', 'm3', 'website', 'accounts', null, 'sub-3', '2026-12-22T10:00:00.000Z');
  insLead.run(4, 'Newest Assigned Two Notes', 'a2@mail.example', '777', 'm4', 'website', 'accounts', 3, 'sub-4', '2026-12-23T10:00:00.000Z');

  insNote.run(3, 3, 'n1', 'n1', '2026-12-22T11:00:00.000Z');
  insNote.run(4, 3, 'n2', 'n2', '2026-12-23T11:00:00.000Z');
  insNote.run(4, 5, 'n3', 'n3', '2026-12-23T12:00:00.000Z');

  const srv = await startServer(db);
  t.after(async () => {
    await srv.close();
    db.close();
  });

  const res = await fetch(`${srv.base}/api/leads`, { headers: { 'x-user-id': '1' } });
  assert.equal(res.status, 200);
  const rows = await res.json();

  assert.deepEqual(rows, [
    {
      id: 4,
      name: 'Newest Assigned Two Notes',
      email: 'a2@mail.example',
      phone: '777',
      message: 'm4',
      source: 'website',
      team: 'accounts',
      owner_id: 3,
      submission_id: 'sub-4',
      created_at: '2026-12-23T10:00:00.000Z',
      owner_name: 'Meera Shah',
      notes_count: 2,
    },
    {
      id: 3,
      name: 'Unassigned One Note',
      email: 'u1@mail.example',
      phone: '888',
      message: 'm3',
      source: 'website',
      team: 'accounts',
      owner_id: null,
      submission_id: 'sub-3',
      created_at: '2026-12-22T10:00:00.000Z',
      owner_name: null,
      notes_count: 1,
    },
    {
      id: 2,
      name: 'Assigned No Notes',
      email: 'a0@mail.example',
      phone: '999',
      message: 'm2',
      source: 'website',
      team: 'sales',
      owner_id: 2,
      submission_id: 'sub-2',
      created_at: '2026-12-21T10:00:00.000Z',
      owner_name: 'Ravi Menon',
      notes_count: 0,
    },
    {
      id: 1,
      name: 'Oldest Unassigned No Notes',
      email: 'o@mail.example',
      phone: null,
      message: 'm1',
      source: 'website',
      team: 'sales',
      owner_id: null,
      submission_id: null,
      created_at: '2026-12-20T10:00:00.000Z',
      owner_name: null,
      notes_count: 0,
    },
  ]);
});

test('GET /api/leads preserves member scope and executes exactly 2 queries', async (t) => {
  const db = openDb(':memory:');
  migrate(db);
  seedUsers(db);

  const insLead = db.prepare(
    'INSERT INTO leads (id, name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  insLead.run(1, 'Sales Mine', 'sm@mail.example', 'm', 'sales', 4, '2026-12-23T10:00:00.000Z');
  insLead.run(2, 'Sales Unassigned', 'su@mail.example', 'm', 'sales', null, '2026-12-22T10:00:00.000Z');
  insLead.run(3, 'Sales Ravi', 'sr@mail.example', 'm', 'sales', 2, '2026-12-21T10:00:00.000Z');
  insLead.run(4, 'Accounts Neha', 'an@mail.example', 'm', 'accounts', 5, '2026-12-20T10:00:00.000Z');
  insLead.run(5, 'Accounts Unassigned', 'au@mail.example', 'm', 'accounts', null, '2026-12-19T10:00:00.000Z');

  const meter = instrumentDb(db);
  const srv = await startServer(db);
  t.after(async () => {
    meter.restore();
    await srv.close();
    db.close();
  });

  meter.start();
  const res = await fetch(`${srv.base}/api/leads`, { headers: { 'x-user-id': '4' } });
  const queryCount = meter.stop();

  assert.equal(res.status, 200);
  const rows = await res.json();
  assert.deepEqual(
    rows.map((r) => ({ id: r.id, name: r.name, owner_name: r.owner_name, notes_count: r.notes_count })),
    [
      { id: 1, name: 'Sales Mine', owner_name: 'Kabir Singh', notes_count: 0 },
      { id: 2, name: 'Sales Unassigned', owner_name: null, notes_count: 0 },
    ],
  );
  assert.equal(queryCount, 2, `Expected 2 queries for scoped member request, got ${queryCount}`);
});
