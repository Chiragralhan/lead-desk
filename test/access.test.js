import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';
import { leadScope } from '../server/lib/access.js';

const NOT_FOUND = { error: 'Lead not found' };
const UNAUTHORIZED = { error: 'Not signed in' };

async function setupFixture(t) {
  const s = await startTestServer();
  t.after(async () => {
    await s.close();
    s.db.close();
  });

  // 1: Admin (sales), 2: Sales manager, 3: Accounts manager, 4: Sales member, 5: Accounts member
  addUser(s.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(s.db, { id: 2, role: 'manager', team: 'sales' });
  addUser(s.db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(s.db, { id: 4, role: 'member', team: 'sales' });
  addUser(s.db, { id: 5, role: 'member', team: 'accounts' });

  const insLead = s.db.prepare(
    'INSERT INTO leads (id, name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  insLead.run(1, 'Sales Member Lead', 'l1@mail.example', 'm1', 'sales', 4, '2026-12-23T12:00:00.000Z');
  insLead.run(2, 'Sales Manager Lead', 'l2@mail.example', 'm2', 'sales', 2, '2026-12-23T11:00:00.000Z');
  insLead.run(3, 'Sales Unassigned Lead', 'l3@mail.example', 'm3', 'sales', null, '2026-12-23T10:00:00.000Z');
  insLead.run(4, 'Accounts Member Lead', 'l4@mail.example', 'm4', 'accounts', 5, '2026-12-23T09:00:00.000Z');
  insLead.run(5, 'Accounts Manager Lead', 'l5@mail.example', 'm5', 'accounts', 3, '2026-12-23T08:00:00.000Z');
  insLead.run(6, 'Accounts Unassigned Lead', 'l6@mail.example', 'm6', 'accounts', null, '2026-12-23T07:00:00.000Z');

  return s;
}

test('leadScope returns exact predicates and fails closed for unknown roles', () => {
  assert.deepEqual(leadScope({ id: 1, role: 'admin', team: 'sales' }), { where: '1 = 1', params: [] });
  assert.deepEqual(leadScope({ id: 2, role: 'manager', team: 'sales' }), {
    where: 'leads.team = ?',
    params: ['sales'],
  });
  assert.deepEqual(leadScope({ id: 3, role: 'manager', team: 'accounts' }), {
    where: 'leads.team = ?',
    params: ['accounts'],
  });
  assert.deepEqual(leadScope({ id: 4, role: 'member', team: 'sales' }), {
    where: 'leads.team = ? AND (leads.owner_id = ? OR leads.owner_id IS NULL)',
    params: ['sales', 4],
  });
  assert.deepEqual(leadScope({ id: 9, role: 'unknown', team: 'sales' }), { where: '1 = 0', params: [] });
});

test('protected endpoints reject missing and invalid user IDs with 401', async (t) => {
  const s = await setupFixture(t);

  for (const userId of [undefined, 999]) {
    const listRes = await s.request('/api/leads', { userId });
    assert.equal(listRes.status, 401);
    assert.deepEqual(listRes.body, UNAUTHORIZED);

    const detailRes = await s.request('/api/leads/1', { userId });
    assert.equal(detailRes.status, 401);
    assert.deepEqual(detailRes.body, UNAUTHORIZED);

    const noteRes = await s.request('/api/leads/1/notes', {
      method: 'POST',
      body: { text: 'should fail' },
      userId,
    });
    assert.equal(noteRes.status, 401);
    assert.deepEqual(noteRes.body, UNAUTHORIZED);
  }
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 0);
});

test('admin can list, retrieve, and add notes to leads across both teams', async (t) => {
  const s = await setupFixture(t);

  const listRes = await s.request('/api/leads', { userId: 1 });
  assert.equal(listRes.status, 200);
  assert.deepEqual(listRes.body.map((l) => l.id), [1, 2, 3, 4, 5, 6]);

  for (const id of [1, 2, 3, 4, 5, 6]) {
    const detailRes = await s.request(`/api/leads/${id}`, { userId: 1 });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.id, id);

    const noteRes = await s.request(`/api/leads/${id}/notes`, {
      method: 'POST',
      body: { text: `Admin note ${id}` },
      userId: 1,
    });
    assert.equal(noteRes.status, 201);
  }
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 6);
});

test('sales manager lists only sales leads', async (t) => {
  const s = await setupFixture(t);

  const res = await s.request('/api/leads', { userId: 2 });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.map((l) => l.id), [1, 2, 3]);
});

test('accounts manager lists only accounts leads', async (t) => {
  const s = await setupFixture(t);

  const res = await s.request('/api/leads', { userId: 3 });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.map((l) => l.id), [4, 5, 6]);
});

test('managers can retrieve and add notes to all same-team leads regardless of ownership', async (t) => {
  const s = await setupFixture(t);

  for (const id of [1, 2, 3]) {
    const d = await s.request(`/api/leads/${id}`, { userId: 2 });
    assert.equal(d.status, 200);
    assert.equal(d.body.team, 'sales');

    const n = await s.request(`/api/leads/${id}/notes`, { method: 'POST', body: { text: `Sales mgr ${id}` }, userId: 2 });
    assert.equal(n.status, 201);
  }

  for (const id of [4, 5, 6]) {
    const d = await s.request(`/api/leads/${id}`, { userId: 3 });
    assert.equal(d.status, 200);
    assert.equal(d.body.team, 'accounts');

    const n = await s.request(`/api/leads/${id}/notes`, { method: 'POST', body: { text: `Acct mgr ${id}` }, userId: 3 });
    assert.equal(n.status, 201);
  }
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 6);
});

test('managers cannot retrieve other-team leads by ID (returns same 404 as nonexistent)', async (t) => {
  const s = await setupFixture(t);

  const missing = await s.request('/api/leads/999', { userId: 2 });
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, NOT_FOUND);

  for (const id of [4, 5, 6]) {
    const res = await s.request(`/api/leads/${id}`, { userId: 2 });
    assert.equal(res.status, missing.status);
    assert.deepEqual(res.body, missing.body);
  }

  for (const id of [1, 2, 3]) {
    const res = await s.request(`/api/leads/${id}`, { userId: 3 });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, NOT_FOUND);
  }
});

test('managers cannot add notes to other-team leads and no note is persisted', async (t) => {
  const s = await setupFixture(t);

  const missing = await s.request('/api/leads/999/notes', { method: 'POST', body: { text: 'missing' }, userId: 2 });
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, NOT_FOUND);

  const salesToAcc = await s.request('/api/leads/4/notes', {
    method: 'POST',
    body: { text: 'unauthorized sales note' },
    userId: 2,
  });
  assert.equal(salesToAcc.status, 404);
  assert.deepEqual(salesToAcc.body, NOT_FOUND);

  const accToSales = await s.request('/api/leads/1/notes', {
    method: 'POST',
    body: { text: 'unauthorized accounts note' },
    userId: 3,
  });
  assert.equal(accToSales.status, 404);
  assert.deepEqual(accToSales.body, NOT_FOUND);

  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 0);
});

test('member lists, retrieves, and adds notes only to own or unassigned same-team leads', async (t) => {
  const s = await setupFixture(t);

  const listRes = await s.request('/api/leads', { userId: 4 });
  assert.equal(listRes.status, 200);
  assert.deepEqual(listRes.body.map((l) => l.id), [1, 3]);

  for (const id of [1, 3]) {
    const d = await s.request(`/api/leads/${id}`, { userId: 4 });
    assert.equal(d.status, 200);
    assert.equal(d.body.id, id);

    const n = await s.request(`/api/leads/${id}/notes`, { method: 'POST', body: { text: `Member note ${id}` }, userId: 4 });
    assert.equal(n.status, 201);
  }
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 2);
});

test('member cannot retrieve other-team leads or same-team leads assigned to another user', async (t) => {
  const s = await setupFixture(t);

  for (const id of [2, 4, 5, 6]) {
    const res = await s.request(`/api/leads/${id}`, { userId: 4 });
    assert.equal(res.status, 404, `Expected 404 for sales member GET /api/leads/${id}`);
    assert.deepEqual(res.body, NOT_FOUND);
  }
});

test('member cannot add notes to other-team leads or same-team leads assigned to another user', async (t) => {
  const s = await setupFixture(t);

  for (const id of [2, 4, 5, 6]) {
    const res = await s.request(`/api/leads/${id}/notes`, {
      method: 'POST',
      body: { text: `unauthorized member note ${id}` },
      userId: 4,
    });
    assert.equal(res.status, 404, `Expected 404 for sales member POST /api/leads/${id}/notes`);
    assert.deepEqual(res.body, NOT_FOUND);
  }

  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 0);
});
