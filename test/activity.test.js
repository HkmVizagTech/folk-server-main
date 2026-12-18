'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase } = require('./helpers/db');
const { createPool } = require('../src/db/store/pool');

let dbh; let pool; let appDb; let svc;
before(async () => {
  dbh = await createDatabase();
  pool = createPool(dbh.url, { max: 2 });
  await pool.query(`CREATE TABLE "system" (id text PRIMARY KEY, data jsonb NOT NULL DEFAULT '{}', version bigint NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`);
  await pool.query(`INSERT INTO "system" (id, data) VALUES ('migration', '{"source":"firestore","completedAt":"2026-01-01T00:00:00.000Z","counts":{}}')`);
  process.env.DATABASE_URL = dbh.url; delete process.env.DATA_BACKEND;
  ({ db: appDb } = require('../src/config/firebase'));
  await require('../src/services/database.service').init();
  svc = require('../src/services/activity.service');
  const put = (id, d) => appDb.collection('users').doc(id).set({ uid: id, ...d });
  await put('adm', { name: 'Admin', role: 'admin' });
  await put('m1', { name: 'Ravi', role: 'devotee' });
  await put('m2', { name: 'Hari', role: 'devotee' });
  await put('m3', { name: 'Never', role: 'devotee' });
});
after(async () => { await appDb.close(); await pool.end(); await dbh.drop(); });

const T0 = new Date('2026-12-18T10:00:00Z');
test('a new session counts a login; pings inside 90s are skipped; later ones only refresh last seen', async () => {
  await svc.recordActivity('m1', { newSession: true }, { now: T0 });
  await svc.recordActivity('m1', {}, { now: new Date(T0.getTime() + 30000) });
  await svc.recordActivity('m1', {}, { now: new Date(T0.getTime() + 5 * 60000) });
  const u = (await appDb.collection('users').doc('m1').get()).data();
  assert.equal(u.loginCount, 1);
  assert.equal(String(u.lastLoginAt), T0.toISOString());
  assert.equal(String(u.lastSeenAt), new Date(T0.getTime() + 5 * 60000).toISOString());
  await svc.recordActivity('m1', { newSession: true }, { now: new Date(T0.getTime() + 3600000) });
  assert.equal((await appDb.collection('users').doc('m1').get()).data().loginCount, 2);
});

test('admin sees who is online, active today, this week and who never logged in; others are refused', async () => {
  await svc.recordActivity('m2', { newSession: true }, { now: new Date(T0.getTime() - 3 * 86400000) });
  const r = await svc.getMemberActivity('adm', { now: new Date(T0.getTime() + 3600000 + 2 * 60000) });
  const by = Object.fromEntries(r.rows.map((x) => [x.id, x.status]));
  assert.deepEqual([by.m1, by.m2, by.m3], ['online', 'week', 'never']);
  assert.equal(r.rows[0].id, 'm1');
  assert.deepEqual([r.summary.online, r.summary.week, r.summary.never, r.summary.total], [1, 2, 2, 4]);
  await assert.rejects(() => svc.getMemberActivity('m1'), /Only an admin/);
});
