'use strict';

/**
 * The public check-in API over HTTP (the real app, a throwaway Postgres): scan -> lookup -> submit, new and
 * returning members, visitors, rate limits and what must never leak. Service functions are also called directly
 * where the test needs to control the clock.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase } = require('./helpers/db');
const { createPool } = require('../src/db/store/pool');
const { zonedInstant, partsOf } = require('../src/services/classSchedule');

let dbh; let server; let base; let appDb; let pool; let svc;

const call = async (fn, data, uid) => {
  const res = await fetch(`${base}/${fn}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(uid ? { Authorization: `Bearer uid:${uid}` } : {}) },
    body: JSON.stringify({ data }),
  });
  return { status: res.status, body: await res.json() };
};
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.result; };
const fails = (r, status, code) => { assert.equal(r.status, status, JSON.stringify(r.body)); assert.equal(r.body.error.code, code); };

const IST = 'Asia/Kolkata';
const ist = (d, t) => zonedInstant(d, t, IST);
const SUN = '2026-08-16';
const DEV = 'devicedevicedevice1';
const profile = { name: 'Ravi Kumar', college: 'GITAM', studyYear: '2nd year', guideId: 'guide1' };

before(async () => {
  dbh = await createDatabase();
  pool = createPool(dbh.url, { max: 2 });
  await pool.query(`CREATE TABLE "system" (id text PRIMARY KEY, data jsonb NOT NULL DEFAULT '{}', version bigint NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`);
  await pool.query(`INSERT INTO "system" (id, data) VALUES ('migration', '{"source":"firestore","completedAt":"2026-01-01T00:00:00.000Z","counts":{}}')`);
  process.env.DATABASE_URL = dbh.url;
  delete process.env.DATA_BACKEND;
  const admin = require('firebase-admin');
  const nf = (code) => Object.assign(new Error(code), { code });
  Object.defineProperty(admin, 'auth', { configurable: true, value: () => ({
    verifyIdToken: async (t) => { if (typeof t === 'string' && t.startsWith('uid:')) return { uid: t.slice(4) }; throw new Error('invalid token'); },
    getUserByPhoneNumber: async () => { throw nf('auth/user-not-found'); },
    getUser: async () => { throw nf('auth/user-not-found'); },
    createUser: async ({ uid }) => ({ uid }),
  }) });
  ({ db: appDb } = require('../src/config/firebase'));
  await require('../src/services/database.service').init();
  svc = require('../src/services/classAttendance.service');
  const app = require('../src/app');
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;

  const put = (c, id, d) => appDb.collection(c).doc(id).set(d);
  await put('users', 'manual_g1', { uid: 'manual_g1', name: 'Gopeshwara Dasa', role: 'folks_head', phone: '+919963082108', phoneNormalized: '919963082108', phoneLogin: true });
  await put('users', 'manual_g2', { uid: 'manual_g2', name: 'No Switch', role: 'folks_head', phone: '+919000000002', phoneNormalized: '919000000002', phoneLogin: false });
  await put('users', 'manual_g5', { uid: 'manual_g5', name: 'Default On', role: 'folks_head', phone: '+919000000005', phoneNormalized: '919000000005' });
  await put('users', 'adm1', { uid: 'adm1', name: 'Owner', role: 'admin', phone: '+919000000003', phoneNormalized: '919000000003', phoneLogin: true });
  await put('users', 'm9', { uid: 'm9', name: 'Member', role: 'devotee', phone: '+919000000004', phoneNormalized: '919000000004' });
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await appDb.close();
  await pool.end();
  await dbh.drop();
});

test('a FOLK guide the admin enabled signs in with their mobile; others on staff accounts are refused', async () => {
  const { findUidByPhone } = require('../src/services/phoneAuth.service');
  assert.deepEqual(await findUidByPhone('919963082108'), { uid: 'manual_g1' });
  await assert.rejects(findUidByPhone('919000000002'), /Staff accounts/);
  assert.deepEqual(await findUidByPhone('919000000005'), { uid: 'manual_g5' }); // a guide signs in by mobile unless an admin turned it off
  await assert.rejects(findUidByPhone('919000000003'), /Staff accounts/); // never the admin role
  assert.deepEqual(await findUidByPhone('919000000004'), { uid: 'm9' });
});
