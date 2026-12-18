'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase } = require('./helpers/db');
const { createPool } = require('../src/db/store/pool');

let dbh; let pool; let appDb; let audit; let dataApi; let residency;
before(async () => {
  dbh = await createDatabase();
  pool = createPool(dbh.url, { max: 2 });
  await pool.query(`CREATE TABLE "system" (id text PRIMARY KEY, data jsonb NOT NULL DEFAULT '{}', version bigint NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`);
  await pool.query(`INSERT INTO "system" (id, data) VALUES ('migration', '{"source":"firestore","completedAt":"2026-01-01T00:00:00.000Z","counts":{}}')`);
  process.env.DATABASE_URL = dbh.url; delete process.env.DATA_BACKEND;
  ({ db: appDb } = require('../src/config/firebase'));
  await require('../src/services/database.service').init();
  audit = require('../src/services/audit.service');
  dataApi = require('../src/db/dataApi');
  residency = require('../src/services/residency.service');
  const put = (id, d) => appDb.collection('users').doc(id).set({ uid: id, ...d });
  await put('adm', { name: 'Admin', role: 'admin' });
  await put('g1', { name: 'Guide One', role: 'folks_head' });
  await appDb.collection('trips').doc('t1').set({ title: 'Vrindavan', price: 6500, seatsTaken: 1, capacity: 50 });
});
after(async () => { await appDb.close(); await pool.end(); await dbh.drop(); });

test('diffDocs lists only real changes and skips counters', () => {
  const d = audit.diffDocs({ a: 1, b: 'x', seatsTaken: 1, updatedAt: 'o' }, { a: 2, b: 'x', seatsTaken: 5, updatedAt: 'n', c: 3 });
  assert.deepEqual(d, [{ field: 'a', old: 1, new: 2 }, { field: 'c', old: null, new: 3 }]);
});

test('an edit through the data API is logged with who, old and new value; admin reads it', async () => {
  await dataApi.dbCommit({ writes: [{ type: 'update', path: 'trips/t1', data: { price: 7000 } }] }, { auth: { uid: 'adm' } });
  const h = await audit.getEditHistory('adm');
  assert.equal(h.rows.length, 1);
  assert.equal(h.rows[0].actorName, 'Admin');
  assert.equal(h.rows[0].title, 'Vrindavan');
  assert.deepEqual(h.rows[0].changes, [{ field: 'price', old: 6500, new: 7000 }]);
  await assert.rejects(() => audit.getEditHistory('g1'), /Only an admin/);
});

test('a server-side residency edit is logged and the admin-only filter works', async () => {
  await appDb.collection('residencies').doc('r1').set({ name: 'Hostel A', slug: 's1', active: true });
  await audit.auditedUpdate('g1', 'residencies', 'r1', { name: 'Hostel B', updatedAt: new Date().toISOString() });
  const h = await audit.getEditHistory('adm', { excludeAdmins: true });
  assert.equal(h.rows.length, 1);
  assert.equal(h.rows[0].actorRole, 'folks_head');
  assert.deepEqual(h.rows[0].changes, [{ field: 'name', old: 'Hostel A', new: 'Hostel B' }]);
  assert.equal(h.actors.length, 1);
});
