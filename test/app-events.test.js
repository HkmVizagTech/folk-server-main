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
  Object.defineProperty(admin, 'auth', { configurable: true, value: () => ({ verifyIdToken: async (t) => { if (typeof t === 'string' && t.startsWith('uid:')) return { uid: t.slice(4) }; throw new Error('invalid token'); } }) });
  ({ db: appDb } = require('../src/config/firebase'));
  await require('../src/services/database.service').init();
  svc = require('../src/services/classAttendance.service');
  const app = require('../src/app');
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;

  const put = (c, id, d) => appDb.collection(c).doc(id).set(d);
  await put('users', 'm1', { uid: 'm1', name: 'Sita Devi', role: 'devotee', phone: '+91 98765 11111', phoneNormalized: '919876511111' });
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await appDb.close();
  await pool.end();
  await dbh.drop();
});

const NOW = new Date('2026-12-17T05:00:00Z'); // Thursday 10:30 IST
const ev = { appEventId: 7, title: 'FOLK Saturday Fest', description: 'Kirtan and prasadam', date: '2026-12-05', repeatWeekday: 6, startsAt: '17:00', endsAt: '20:00', prasadam: true, active: true, cancelledDates: [] };

test('a weekly app event becomes a public website event on its next day, skipping cancelled days', async () => {
  const svc2 = require('../src/services/appEvents.service');
  await svc2.syncAppEvent({ ...ev, cancelledDates: ['2026-12-19'] }, {}, { now: NOW });
  const d = (await appDb.collection('events').doc('app_7').get()).data();
  assert.equal(d.venue, 'temple'); assert.equal(d.location, 'Hare Krishna Vaikuntham Temple'); assert.equal(d.audience, 'all'); assert.equal(d.category, 'FOLK'); assert.equal(d.source, 'vaikuntham-app');
  assert.equal(String(d.dateISO), '2026-12-26T11:30:00.000Z');
  assert.equal(d.date, 'Every Saturday, 17:00–20:00');
  await svc2.syncAppEvent({ ...ev, active: false }, {}, { now: NOW });
  assert.equal((await appDb.collection('events').doc('app_7').get()).data().status, 'cancelled');
  await assert.rejects(svc2.syncAppEvent({ ...ev, title: '' }, {}), /title/);
});

test('scan in the app marks a known member once, creates a new one from the app profile', async () => {
  const svc2 = require('../src/services/appEvents.service');
  await svc2.syncAppEvent(ev, {}, { now: NOW });
  const a = await svc2.appEventAttendance({ appEventId: 7, date: '2026-12-19', phone: '9876511111', prasadam: 'given' }, {}, { now: NOW });
  assert.equal(a.status, 'marked'); assert.equal(a.isNew, false);
  assert.equal((await svc2.appEventAttendance({ appEventId: 7, date: '2026-12-19', phone: '9876511111' }, {}, { now: NOW })).status, 'already-marked');
  const b = await svc2.appEventAttendance({ appEventId: 7, date: '2026-12-19', phone: '9000077777', profile: { name: 'New Devotee', spiritualGuideName: 'Prabhu' } }, {}, { now: NOW });
  assert.equal(b.isNew, true);
  const rows = await pool.query("SELECT id FROM attendance WHERE id LIKE 'app_7_2026-12-19_%'");
  assert.equal(rows.rows.length, 2);
  await assert.rejects(svc2.appEventAttendance({ appEventId: 99, phone: '9876511111' }, {}), /not on the website/);
  await assert.rejects(svc2.appEventAttendance({ appEventId: 7, phone: '123' }, {}), /mobile/);
});

test('the sync endpoints refuse callers without the app key', async () => {
  const r = await call('appSyncEvent', ev);
  assert.ok([401, 503].includes(r.status));
});
