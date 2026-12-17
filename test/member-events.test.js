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

let dbh; let server; let base; let appDb; let pool; let svc; let push; let sent;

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
  await put('residencies', 'r1', { name: 'FOLK Jonnada', kind: 'classroom', active: true, address: 'Jonnada, Vizag' });
  await put('users', 'adm', { uid: 'adm', name: 'Admin', role: 'admin' });
  await put('users', 'g1', { uid: 'g1', name: 'Shyama Dasa', role: 'folks_head', phone: '9876500001', managedResidencyIds: ['r1'] });
  await put('users', 'g2', { uid: 'g2', name: 'Gopesh Dasa', role: 'folks_head', phone: '9876500002' });
  await put('users', 'm1', { uid: 'm1', name: 'Ravi', role: 'devotee', phone: '9000011111', guideId: 'g1', residencyId: 'r1' });
  await put('users', 'm2', { uid: 'm2', name: 'Hari', role: 'devotee', phone: '9000022222', guideId: 'g1' });
  await put('users', 'm5', { uid: 'm5', name: 'Resident', role: 'devotee', phone: '9000055555', guideId: 'g2', residencyId: 'r1' });
  await put('users', 'm3', { uid: 'm3', name: 'NoGuide', role: 'devotee', phone: '9000033333', residencyId: 'r1' });
  await put('users', 'm4', { uid: 'm4', name: 'Other', role: 'devotee', phone: '9000044444', guideId: 'g2' });
  for (const u of ['m1', 'm3', 'm4']) await put('class_attendance', `s0_${u}`, { sessionId: 's0', residencyId: 'r1', userId: u, name: u });
  // Fridays 12:00 IST
  ok(await call('saveClassRule', { residencyId: 'r1', title: 'Friday class', day: 5, time: '12:00', endTime: '13:30' }, 'adm'));
  push = require('../src/services/appPush.service');
  sent = [];
  push.pushToPhones = async (phones, p) => { sent.push({ phones: [...phones].sort(), ...p }); return { ok: true, matched: phones.length, devices: phones.length }; };
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await appDb.close();
  await pool.end();
  await dbh.drop();
});

const ev = (extra) => ({ title: 'Gita night', category: 'Weekly Program', location: 'Temple hall', description: 'Come', duration: 2, dateISO: '2026-12-20T13:00:00.000Z', audience: 'mine', ownerId: 'g1', ...extra });

test('a guide\'s event goes only to FOLK members in the database who that guide looks after', async () => {
  await appDb.collection('events').doc('e1').set(ev());
  fails(await call('notifyEvent', { eventId: 'e1' }, 'g2'), 403, 'permission-denied');
  const r = ok(await call('notifyEvent', { eventId: 'e1' }, 'g1'));
  assert.equal(r.members, 2);
  const phones = sent.flatMap((s) => s.phones).sort();
  assert.deepEqual(phones, ['919000011111', '919000022222']); // m1, m2: not m3 (no guide), not m4 (another guide)
  assert.ok(sent.some((s) => /FOLK Jonnada/.test(s.title)), 'names the class room for a member who belongs to it');
  assert.equal(ok(await call('notifyEvent', { eventId: 'e1' }, 'g1')).already, true); // only once
});

test('the app\'s Events list shows a member only what is meant for them', async () => {
  await appDb.collection('events').doc('e2').set(ev({ title: 'Other guide event', ownerId: 'g2' }));
  await appDb.collection('events').doc('e3').set(ev({ title: 'Past', dateISO: '2026-01-01T10:00:00.000Z' }));
  await appDb.collection('events').doc('e4').set(ev({ title: 'Public', audience: 'all', ownerId: 'adm' }));
  const mine = (await svcEvents().memberEvents({ phone: '9000011111', now: NOW })).events;
  assert.deepEqual(mine.filter((e) => e.kind === 'event').map((e) => e.title).sort(), ['Gita night', 'Public']);
  assert.equal(mine.find((e) => e.title === 'Gita night').durationHours, 2);
  assert.ok(mine.some((e) => e.kind === 'class' && /FOLK Jonnada/.test(e.title)), 'the next weekly class of the class room they scanned into');
  assert.deepEqual((await svcEvents().memberEvents({ phone: '9000033333', now: NOW })).events, []); // no guide: nothing
  assert.deepEqual((await svcEvents().memberEvents({ phone: '9876500001', now: NOW })).events, []); // a guide is not a member
  assert.deepEqual((await svcEvents().memberEvents({ phone: '1111111111', now: NOW })).events, []);
  const viaHttp = await fetch(`${base}/appMemberEvents`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: { phone: '9000011111' } }) });
  assert.ok([401, 503].includes(viaHttp.status), 'the key is required');
});

const NOW = new Date('2026-12-17T05:00:00Z');
const svcEvents = () => require('../src/services/memberEvents.service');

test('class reminders: a day before and an hour before, once, only to members who scanned and have a guide', async () => {
  const jobs = require('../src/jobs/classReminders');
  sent.length = 0;
  await jobs.run(new Date('2026-12-17T05:00:00Z')); // Thu 10:30 IST: too early for both
  assert.equal(sent.length, 0);
  await jobs.run(new Date('2026-12-17T06:45:00Z')); // Thu 12:15 IST: a day before Fri 12:00
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].phones, ['919000011111', '919000044444', '919000055555']); // scanned or lives there, and has a guide (m3 has none; m2 neither scanned nor lives there)
  assert.match(sent[0].title, /FOLK Jonnada: class tomorrow/);
  await jobs.run(new Date('2026-12-17T06:50:00Z'));
  assert.equal(sent.length, 1, 'not twice');
  await jobs.run(new Date('2026-12-18T05:40:00Z')); // Fri 11:10 IST: an hour before
  assert.equal(sent.length, 2);
  assert.match(sent[1].title, /FOLK Jonnada: class in 1 hour/);
  assert.match(sent[1].message, /12:00 pm/i);
});

test('a cancelled class sends no reminder', async () => {
  const jobs = require('../src/jobs/classReminders');
  ok(await call('cancelClass', { residencyId: 'r1', date: '2026-12-25', slot: (await appDb.collection('weekly_programs').get()).docs[0].id, note: 'Holiday' }, 'adm'));
  sent.length = 0;
  await jobs.run(new Date('2026-12-24T06:45:00Z')); // Thu 24 Dec 12:15 IST: the day before Fri 25 Dec
  assert.equal(sent.length, 0);
  await jobs.run(new Date('2026-12-25T05:40:00Z')); // Fri 25 Dec 11:10 IST
  assert.equal(sent.length, 0);
  await jobs.run(new Date('2026-12-31T06:45:00Z')); // the next Friday is on again
  assert.equal(sent.length, 1);
});
