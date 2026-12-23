import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS_DIR = join(ROOT_DIR, 'server', 'migrations');

function copyMigrations(destDir, files) {
  for (const f of files) {
    copyFileSync(join(MIGRATIONS_DIR, f), join(destDir, f));
  }
}

test('historical upgrade repairs legacy NULL note content without overwriting non-NULL content', async (t) => {
  const preDir = mkdtempSync(join(tmpdir(), 'lead-desk-pre004-'));
  const db = openDb(':memory:');
  const srv = await new Promise((resolve) => {
    const s = createApp({ db, mailer: createMailer(db, { delayMs: 5 }) }).listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${srv.address().port}`;

  t.after(async () => {
    await new Promise((r) => srv.close(r));
    db.close();
    rmSync(preDir, { recursive: true, force: true });
  });

  // Step 1: Apply original migrations 001 and 002 via the real migration runner.
  copyMigrations(preDir, ['001_init.sql', '002_notes.sql']);
  assert.deepEqual(migrate(db, preDir), ['001_init.sql', '002_notes.sql']);

  db.prepare('INSERT INTO users (id, name, email, role, team) VALUES (?, ?, ?, ?, ?)').run(
    1,
    'Asha Rao',
    'asha@mail.example',
    'admin',
    'sales',
  );
  db.prepare('INSERT INTO users (id, name, email, role, team) VALUES (?, ?, ?, ?, ?)').run(
    2,
    'Ravi Menon',
    'ravi@mail.example',
    'manager',
    'sales',
  );
  db.prepare('INSERT INTO leads (id, name, email, message, team) VALUES (?, ?, ?, ?, ?)').run(
    1,
    'Test Lead',
    'lead@mail.example',
    'Hello',
    'sales',
  );

  // Step 2: Insert legacy notes before migration 003 exists.
  const insLegacy = db.prepare(
    'INSERT INTO notes (id, lead_id, author_id, body, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  insLegacy.run(1, 1, 1, 'Legacy note 1: called client', '2026-12-01T10:00:00.000Z');
  insLegacy.run(2, 1, 2, 'Legacy note 2: sent quote', '2026-12-02T10:00:00.000Z');

  // Step 3: Apply migration 003 unchanged via the real migration runner.
  copyMigrations(preDir, ['003_notes_content.sql']);
  assert.deepEqual(migrate(db, preDir), ['003_notes_content.sql']);

  // Confirm the historical defect: body intact, content NULL.
  const after003 = db.prepare('SELECT id, body, content FROM notes ORDER BY id').all().map((r) => ({ ...r }));
  assert.deepEqual(after003, [
    { id: 1, body: 'Legacy note 1: called client', content: null },
    { id: 2, body: 'Legacy note 2: sent quote', content: null },
  ]);

  // Step 4: Add post-003 fixtures that must be preserved untouched.
  const insNew = db.prepare(
    'INSERT INTO notes (id, lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  insNew.run(3, 1, 1, 'old draft body', 'edited newer content', '2026-12-03T10:00:00.000Z');
  insNew.run(4, 1, 2, 'legacy body with empty content', '', '2026-12-04T10:00:00.000Z');
  insNew.run(5, 1, 1, 'Normal post-003 note', 'Normal post-003 note', '2026-12-05T10:00:00.000Z');

  // Step 5: Run real migrate(db) against server/migrations (applies pending corrective migrations).
  migrate(db);

  // Verify full row integrity and metadata preservation.
  const rows = db
    .prepare('SELECT id, lead_id, author_id, body, content, created_at FROM notes ORDER BY id')
    .all()
    .map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    {
      id: 1,
      lead_id: 1,
      author_id: 1,
      body: 'Legacy note 1: called client',
      content: 'Legacy note 1: called client',
      created_at: '2026-12-01T10:00:00.000Z',
    },
    {
      id: 2,
      lead_id: 1,
      author_id: 2,
      body: 'Legacy note 2: sent quote',
      content: 'Legacy note 2: sent quote',
      created_at: '2026-12-02T10:00:00.000Z',
    },
    {
      id: 3,
      lead_id: 1,
      author_id: 1,
      body: 'old draft body',
      content: 'edited newer content',
      created_at: '2026-12-03T10:00:00.000Z',
    },
    {
      id: 4,
      lead_id: 1,
      author_id: 2,
      body: 'legacy body with empty content',
      content: '',
      created_at: '2026-12-04T10:00:00.000Z',
    },
    {
      id: 5,
      lead_id: 1,
      author_id: 1,
      body: 'Normal post-003 note',
      content: 'Normal post-003 note',
      created_at: '2026-12-05T10:00:00.000Z',
    },
  ]);

  // Verify GET /api/leads/1 returns exact text for every note.
  const res = await fetch(`${base}/api/leads/1`, { headers: { 'x-user-id': '1' } });
  assert.equal(res.status, 200);
  const detail = await res.json();
  assert.deepEqual(detail.notes, [
    { id: 1, text: 'Legacy note 1: called client', created_at: '2026-12-01T10:00:00.000Z', author: 'Asha Rao' },
    { id: 2, text: 'Legacy note 2: sent quote', created_at: '2026-12-02T10:00:00.000Z', author: 'Ravi Menon' },
    { id: 3, text: 'edited newer content', created_at: '2026-12-03T10:00:00.000Z', author: 'Asha Rao' },
    { id: 4, text: '', created_at: '2026-12-04T10:00:00.000Z', author: 'Ravi Menon' },
    { id: 5, text: 'Normal post-003 note', created_at: '2026-12-05T10:00:00.000Z', author: 'Asha Rao' },
  ]);

  // Verify migration runner idempotency.
  assert.deepEqual(migrate(db), []);

  // Verify corrective SQL idempotency directly when executed a second time.
  const sql004 = readFileSync(join(MIGRATIONS_DIR, '004_backfill_notes_content.sql'), 'utf8');
  db.exec(sql004);
  const rowsAfterRerun = db
    .prepare('SELECT id, lead_id, author_id, body, content, created_at FROM notes ORDER BY id')
    .all()
    .map((r) => ({ ...r }));
  assert.deepEqual(rowsAfterRerun, rows);
});

test('fresh install applies all migrations and second run applies none', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());

  const expectedFiles = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  assert.deepEqual(migrate(db), expectedFiles);

  const recorded = db
    .prepare('SELECT name FROM schema_migrations ORDER BY name')
    .all()
    .map((r) => r.name);
  assert.deepEqual(recorded, expectedFiles);

  // Second run applies nothing.
  assert.deepEqual(migrate(db), []);
});

test('seed script populates non-NULL note content matching body in isolated DB', (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'lead-desk-seed-'));
  const tempDbPath = join(tempDir, 'isolated.db');
  t.after(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  execFileSync(process.execPath, ['server/seed.js'], {
    cwd: ROOT_DIR,
    env: { ...process.env, DB_PATH: tempDbPath },
    encoding: 'utf8',
    timeout: 10000,
  });

  const db = openDb(tempDbPath);
  try {
    const summary = db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN content IS NULL THEN 1 ELSE 0 END) AS null_content,
           SUM(CASE WHEN content != body THEN 1 ELSE 0 END) AS mismatched
         FROM notes`,
      )
      .get();

    assert.ok(summary.total > 0, 'Expected seeded notes to exist');
    assert.equal(summary.null_content, 0, 'Expected no seeded notes with NULL content');
    assert.equal(summary.mismatched, 0, 'Expected every seeded note content to match body');
  } finally {
    db.close();
  }
});
