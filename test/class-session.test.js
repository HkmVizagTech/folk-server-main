'use strict';

/** Class sessions against a real Postgres: scan resolution, idempotent session rows, who may change a schedule. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase } = require('./helpers/db');
const { createPool } = require('../src/db/store/pool');
const { migrate } = require('../src/db/migrator');
const { zonedInstant } = require('../src/services/classSchedule');

const quiet = { info() {}, warn() {}, error() {} };
let dbh; let db; let svc;
const ist = (d, t) => zonedInstant(d, t, 'Asia/Kolkata');
const SUN = '2026-08-16';

before(async () => {
  dbh = await createDatabase();
  const pool = createPool(dbh.url, { max: 2 });
  await migrate(pool, { log: quiet });
  await pool.end();
  process.env.DATABASE_URL = dbh.url;
  delete process.env.DATA_BACKEND;
  ({ db } = require('../src/config/firebase'));
  svc = require('../src/services/classSession.service');

  await db.collection('residencies').doc('r1').set({ name: 'Vizag Centre', slug: 'vzg-aaaaaa', timezone: 'Asia/Kolkata', active: true });
  await db.collection('residencies').doc('r2').set({ name: 'Gajuwaka', slug: 'vzg-bbbbbb', timezone: 'Asia/Kolkata' });
  await db.collection('weekly_programs').doc('p1').set({ title: 'Sunday class', kind: 'class', residencyId: 'r1', day: 0, time: '17:30', endTime: '20:00', active: true });
  await db.collection('weekly_programs').doc('p2').set({ title: 'Gajuwaka class', kind: 'class', residencyId: 'r2', day: 6, time: '18:00', active: true });
  await db.collection('users').doc('admin').set({ role: 'admin', name: 'Admin' });
  await db.collection('users').doc('preacherR1').set({ role: 'devotee', residencyId: 'r1', residencyManage: true });
  await db.collection('users').doc('memberR1').set({ role: 'devotee', residencyId: 'r1' });
  await db.collection('users').doc('preacherR2').set({ role: 'devotee', residencyId: 'r2', residencyManage: true });
});
after(async () => { await db.close(); await dbh.drop(); });

const rows = async () => (await db.pool.query('SELECT id, status, origin, slot, date::text AS date FROM class_sessions ORDER BY id')).rows;

test('the migration created the tables and the new user columns', async () => {
  const { rows: t } = await db.pool.query("SELECT table_name FROM information_schema.tables WHERE table_name IN ('residencies','class_sessions','class_attendance')");
  assert.equal(t.length, 3);
  const { rows: c } = await db.pool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'users' AND column_name IN ('residency_id','residency_manage','college','study_year')");
  assert.equal(c.length, 4);
});

test('slug: unguessable, QR-safe, unique per residency', async () => {
  const a = svc.generateSlug(); const b = svc.generateSlug();
  assert.match(a, /^vzg-[a-z2-9]{6}$/);
  assert.notEqual(a, b);
  await assert.rejects(db.collection('residencies').doc('dup').create({ name: 'Dup', slug: 'vzg-aaaaaa' }));
});

test('scan resolution by slug: open on class day creates the session row exactly once', async () => {
  const now = ist(SUN, '17:30');
  const [a, b] = await Promise.all([svc.checkinState('vzg-aaaaaa', now), svc.checkinState('vzg-aaaaaa', now)]);
  for (const s of [a, b]) { assert.equal(s.state, 'OPEN'); assert.equal(s.session.id, `r1_${SUN}_p1`); assert.equal(s.session.persisted, true); }
  assert.deepEqual((await rows()).map((r) => r.id), [`r1_${SUN}_p1`]);
  const again = await svc.checkinState('vzg-aaaaaa', ist(SUN, '18:00'));
  assert.equal(again.state, 'OPEN');
  assert.equal((await rows()).length, 1);
});

test('non-class day, unknown slug, and another residency\'s rule never mix', async () => {
  assert.equal((await svc.checkinState('vzg-aaaaaa', ist('2026-08-18', '17:30'))).state, 'NO_CLASS_TODAY');
  assert.equal((await svc.checkinState('vzg-zzzzzz', ist(SUN, '17:30'))).state, 'NOT_FOUND');
  assert.equal((await svc.checkinState('../etc', ist(SUN, '17:30'))).state, 'NOT_FOUND');
  assert.equal((await svc.checkinState('vzg-bbbbbb', ist(SUN, '17:30'))).state, 'NO_CLASS_TODAY', 'r2 has its class on Saturday');
  assert.equal((await svc.checkinState('vzg-bbbbbb', ist('2026-08-15', '18:00'))).state, 'OPEN');
});

test('a preacher with the manage right cancels their own class; the QR then says cancelled with the note', async () => {
  const d = '2026-08-23';
  await svc.cancelClass('preacherR1', { residencyId: 'r1', date: d, slot: 'p1', note: 'Janmashtami' });
  const s = await svc.checkinState('vzg-aaaaaa', ist(d, '17:30'));
  assert.equal(s.state, 'CANCELLED');
  assert.equal(s.note, 'Janmashtami');
  await svc.restoreClass('admin', { residencyId: 'r1', date: d, slot: 'p1' });
  assert.equal((await svc.checkinState('vzg-aaaaaa', ist(d, '17:30'))).state, 'OPEN');
});

test('moving a class: old date closed, new date opens, the QR never changed', async () => {
  const d = '2026-08-30';
  await svc.moveClass('admin', { residencyId: 'r1', date: d, slot: 'p1', toDate: '2026-08-31', toTime: '18:00', note: 'Moved for a visiting speaker' }, { now: ist('2026-08-25', '10:00') });
  const old = await svc.checkinState('vzg-aaaaaa', ist(d, '17:30'));
  assert.equal(old.state, 'CANCELLED');
  assert.equal(old.note, 'Moved for a visiting speaker');
  assert.equal(old.nextClass.date, '2026-08-31');
  const next = await svc.checkinState('vzg-aaaaaa', ist('2026-08-31', '18:05'));
  assert.equal(next.state, 'OPEN');
  assert.equal(next.session.origin, 'admin');
  await assert.rejects(svc.moveClass('admin', { residencyId: 'r1', date: d, slot: 'p1', toDate: '2026-09-01', toTime: '18:00' }, { now: ist('2026-08-25', '10:00') }), /already cancelled or moved/);
});

test('extra class on a non-class day', async () => {
  await svc.addExtraClass('admin', { residencyId: 'r1', date: '2026-09-02', time: '19:00', title: 'Special talk' }, { now: ist('2026-08-25', '10:00') });
  assert.equal((await svc.checkinState('vzg-aaaaaa', ist('2026-09-02', '19:00'))).state, 'OPEN');
});

test('who may change a schedule: admin anywhere, a granted preacher only at home, nobody else', async () => {
  const cancel = (uid, residencyId, slot) => svc.cancelClass(uid, { residencyId, date: '2026-09-06', slot });
  await assert.rejects(cancel('memberR1', 'r1', 'p1'), { code: 'permission-denied' }, 'member without the manage right');
  await assert.rejects(cancel('preacherR2', 'r1', 'p1'), { code: 'permission-denied' }, 'preacher of another residency');
  await assert.rejects(cancel(null, 'r1', 'p1'), { code: 'unauthenticated' });
  await assert.rejects(cancel('ghost', 'r1', 'p1'), { code: 'permission-denied' });
  assert.equal((await cancel('admin', 'r2', 'p2').catch((e) => e.code)), 'not-found', 'admin may act on any residency (2026-09-06 is not r2\'s Saturday)');
  assert.equal((await cancel('preacherR1', 'r1', 'p1')).status, 'cancelled');
});

test('bad input is rejected, not stored', async () => {
  await assert.rejects(svc.cancelClass('admin', { residencyId: 'r1', date: 'next sunday', slot: 'p1' }), { code: 'invalid-argument' });
  await assert.rejects(svc.addExtraClass('admin', { residencyId: 'r1', date: '2026-09-09', time: '7pm' }, { now: ist('2026-08-25', '10:00') }), { code: 'invalid-argument' });
  await assert.rejects(svc.addExtraClass('admin', { residencyId: 'r1', date: '2026-09-09', time: '19:00', endTime: '18:00' }, { now: ist('2026-08-25', '10:00') }), { code: 'invalid-argument' });
  await assert.rejects(svc.cancelClass('admin', { residencyId: 'r1', date: '2026-09-09', slot: 'p1' }), { code: 'not-found' }, 'a Wednesday has no class');
});

test('a class cannot be added on, or moved into, a date that has already passed; today is fine', async () => {
  const now = ist('2026-08-25', '10:00');
  await assert.rejects(svc.addExtraClass('admin', { residencyId: 'r1', date: '2026-08-24', time: '19:00' }, { now }), { code: 'invalid-argument' });
  await assert.rejects(svc.moveClass('admin', { residencyId: 'r1', date: '2026-09-13', slot: 'p1', toDate: '2026-08-20', toTime: '18:00' }, { now }), { code: 'invalid-argument' });
  await assert.rejects(svc.moveClass('admin', { residencyId: 'r1', date: '2026-08-23', slot: 'p1', toDate: '2026-09-20', toTime: '18:00' }, { now }), /already taken place/);
  const today = await svc.addExtraClass('admin', { residencyId: 'r1', date: '2026-08-25', time: '19:30' }, { now });
  assert.equal(today.success, true);
});
