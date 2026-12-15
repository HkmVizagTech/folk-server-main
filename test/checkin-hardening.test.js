'use strict';
process.env.NODE_ENV = 'development'; // lets the WhatsApp OTP return its code when no provider is configured

/** Phase 5: location check, WhatsApp-code check, replaced QR, CSV export, "attended elsewhere". */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase } = require('./helpers/db');
const { createPool } = require('../src/db/store/pool');
const { zonedInstant } = require('../src/services/classSchedule');

let dbh; let server; let base; let appDb; let pool; let att; let res;
const call = async (fn, data, uid) => {
  const r = await fetch(`${base}/${fn}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(uid ? { Authorization: `Bearer uid:${uid}` } : {}) }, body: JSON.stringify({ data }) });
  return { status: r.status, body: await r.json() };
};
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.result; };
const fails = (r, code) => { assert.notEqual(r.status, 200, 'expected an error'); assert.equal(r.body.error.code, code, JSON.stringify(r.body)); };

const ist = (d, t) => zonedInstant(d, t, 'Asia/Kolkata');
const SUN = '2026-08-16';
const at = (t) => ({ now: ist(SUN, t) });
const CENTRE = { lat: 17.7231, lng: 83.3012 };
const NEAR = { lat: 17.7233, lng: 83.3013 };   // ~25 m
const FAR = { lat: 17.7400, lng: 83.3300 };    // ~3.6 km
const profile = { name: 'Ravi Kumar', gender: 'Male', city: 'Vizag', college: 'GITAM', studyYear: '2nd year' };
let R; let slug;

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
  att = require('../src/services/classAttendance.service');
  res = require('../src/services/residency.service');
  const app = require('../src/app');
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  const put = (id, d) => appDb.collection('users').doc(id).set({ uid: id, ...d });
  await put('adm', { name: 'Admin', role: 'admin' });
  await put('boss', { name: 'Boss', role: 'devotee', residencyId: 'x', residencyManage: true });
  await put('m1', { name: 'Sita Devi', role: 'devotee', phone: '9876511111', phoneNormalized: '919876511111' });
  await put('m2', { name: '=cmd|calc', role: 'devotee', phone: '9876522222', phoneNormalized: '919876522222' });
  const r = ok(await call('saveResidency', { name: 'Vizag Centre', address: 'MVP' }, 'adm'));
  R = r.residencyId; slug = r.slug;
  ok(await call('assignResidency', { userIds: ['boss', 'm1'], residencyId: R, manage: false }, 'adm'));
  ok(await call('assignResidency', { userIds: ['boss'], residencyId: R, manage: true }, 'adm'));
  await appDb.collection('weekly_programs').doc('p1').set({ title: 'Sunday class', kind: 'class', residencyId: R, day: 0, time: '17:30', active: true });
});
after(async () => { await new Promise((resolve) => server.close(resolve)); await appDb.close(); await pool.end(); await dbh.drop(); });

const save = (patch) => call('saveResidency', { id: R, name: 'Vizag Centre', address: 'MVP', ...patch }, 'adm');

test('saveResidency validates the location and code settings', async () => {
  fails(await save({ geoMode: 'block' }), 'invalid-argument');
  fails(await save({ geoMode: 'sometimes', geo: { ...CENTRE, radiusM: 100 } }), 'invalid-argument');
  fails(await save({ geoMode: 'flag', geo: { lat: 99, lng: 0, radiusM: 100 } }), 'invalid-argument');
  fails(await save({ geoMode: 'flag', geo: { ...CENTRE, radiusM: 5 } }), 'invalid-argument');
  fails(await call('saveResidency', { id: R, name: 'X', requireOtp: true }, 'boss'), 'permission-denied');
});

test('distance maths', () => {
  assert.ok(Math.abs(att._test.distanceM(CENTRE, NEAR) - 25) < 5);
  assert.ok(att._test.distanceM(CENTRE, FAR) > 3000);
  assert.equal(att._test.distanceM(CENTRE, CENTRE), 0);
});

test('location check "flag": everyone is marked, the far or unlocated scan is flagged for review', async () => {
  ok(await save({ geoMode: 'flag', geo: { ...CENTRE, radiusM: 150 } }));
  const ctx = await att.getCheckinContext({ slug }, {}, at('17:30'));
  assert.equal(ctx.geoMode, 'flag');
  assert.ok(!JSON.stringify(ctx).includes('17.72'), 'the centre\'s coordinates are never sent to the public page');
  assert.equal((await att.submitCheckin({ slug, phone: '9876511111', geo: NEAR }, {}, at('17:40'))).status, 'marked');
  assert.equal((await att.submitCheckin({ slug, phone: '9876522222', geo: FAR }, {}, at('17:41'))).status, 'marked');
  const rows = (await pool.query('SELECT user_id, flagged, distance_m FROM class_attendance ORDER BY user_id')).rows;
  assert.deepEqual(rows.map((x) => [x.user_id, x.flagged]), [['m1', false], ['m2', true]]);
  assert.ok(rows[0].distance_m < 60 && rows[1].distance_m > 3000);
  const sid = (await pool.query('SELECT session_id FROM class_attendance LIMIT 1')).rows[0].session_id;
  const list = ok(await call('getClassAttendance', { sessionId: sid }, 'boss'));
  assert.deepEqual(list.present.map((p) => [p.userId, p.flagged]).sort(), [['m1', false], ['m2', true]]);
});

test('location check "block": far or unknown location is refused and nothing is written', async () => {
  await pool.query('DELETE FROM class_attendance');
  ok(await save({ geoMode: 'block', geo: { ...CENTRE, radiusM: 150 } }));
  const far = await att.submitCheckin({ slug, phone: '9876511111', geo: FAR }, {}, at('17:40'));
  assert.equal(far.status, 'too-far');
  assert.equal(far.radiusM, 150);
  assert.equal((await att.submitCheckin({ slug, phone: '9876511111' }, {}, at('17:40'))).status, 'needs-location');
  assert.equal((await att.submitCheckin({ slug, phone: '9876511111', geo: { lat: 'x', lng: 1 } }, {}, at('17:40'))).status, 'needs-location', 'garbage coordinates count as no location');
  // a brand-new person refused for distance is not created
  assert.equal((await att.submitCheckin({ slug, phone: '9000011111', profile, geo: FAR }, {}, at('17:40'))).status, 'too-far');
  assert.equal((await pool.query("SELECT count(*)::int n FROM users WHERE phone_normalized = '919000011111'")).rows[0].n, 0);
  assert.equal((await pool.query('SELECT count(*)::int n FROM class_attendance')).rows[0].n, 0);
  assert.equal((await att.submitCheckin({ slug, phone: '9876511111', geo: NEAR }, {}, at('17:40'))).status, 'marked');
});

test('WhatsApp code: the number must be proven before lookup or check-in, and proofs are tied to one number', async () => {
  await pool.query('DELETE FROM class_attendance');
  ok(await save({ geoMode: 'off', requireOtp: true }));
  assert.equal((await att.getCheckinContext({ slug }, {}, at('17:30'))).requireOtp, true);
  assert.equal((await att.submitCheckin({ slug, phone: '9876511111' }, {}, at('17:40'))).status, 'needs-otp');
  await assert.rejects(att.lookupAttendee({ slug, phone: '9876511111' }, {}, at('17:40')), { code: 'permission-denied' });
  // code outside a class / for a residency without the rule
  await assert.rejects(att.sendCheckinOtp({ slug, phone: '9876511111' }, {}, { now: ist(SUN, '12:00') }), { code: 'failed-precondition' });

  const sent = await att.sendCheckinOtp({ slug, phone: '9876511111' }, {}, at('17:40'));
  assert.match(sent.devCode, /^\d{6}$/);
  await assert.rejects(att.verifyCheckinOtp({ slug, phone: '9876511111', otp: '000000' }, {}, at('17:41')), { code: 'invalid-argument' });
  const { otpProof } = await att.verifyCheckinOtp({ slug, phone: '9876511111', otp: sent.devCode }, {}, at('17:41'));
  await assert.rejects(att.verifyCheckinOtp({ slug, phone: '9876511111', otp: sent.devCode }, {}, at('17:41')), { code: 'invalid-argument' }); // single use

  assert.deepEqual(await att.lookupAttendee({ slug, phone: '9876511111', otpProof }, {}, at('17:41')), { found: true, maskedName: 'Sita D.' });
  assert.equal((await att.submitCheckin({ slug, phone: '9876522222', otpProof }, {}, at('17:42'))).status, 'needs-otp', 'a proof for one number does not work for another');
  assert.equal((await att.submitCheckin({ slug, phone: '9876511111', otpProof: `${otpProof}x` }, {}, at('17:42'))).status, 'needs-otp');
  const expired = att._test.signProof('919876511111', ist(SUN, '17:00').getTime());
  assert.equal((await att.submitCheckin({ slug, phone: '9876511111', otpProof: expired }, {}, at('17:42'))).status, 'needs-otp');
  const done = await att.submitCheckin({ slug, phone: '9876511111', otpProof }, {}, at('17:42'));
  assert.equal(done.status, 'marked');
  // a remembered phone (device token) does not need a new code
  const again = await att.submitCheckin({ slug, deviceToken: done.deviceToken }, {}, at('17:50'));
  assert.equal(again.status, 'already-marked');
  const other = await att.submitCheckin({ slug, deviceToken: att._test.sign('m2', ist(SUN, '17:50').getTime()) }, {}, at('17:50'));
  assert.equal(other.status, 'marked');
});

test('replacing the QR: the old address answers "replaced", the new one works, only an admin can do it', async () => {
  ok(await save({ geoMode: 'off', requireOtp: false }));
  fails(await call('rotateResidencySlug', { residencyId: R }, 'boss'), 'permission-denied');
  const { slug: next } = ok(await call('rotateResidencySlug', { residencyId: R }, 'adm'));
  assert.notEqual(next, slug);
  assert.equal((await att.getCheckinContext({ slug }, {}, at('17:30'))).state, 'REPLACED');
  assert.equal((await att.getCheckinContext({ slug: next }, {}, at('17:30'))).state, 'OPEN');
  assert.equal((await att.submitCheckin({ slug, phone: '9876511111' }, {}, at('17:40'))).status, 'unavailable');
  const { slug: third } = ok(await call('rotateResidencySlug', { residencyId: R }, 'adm'));
  assert.equal((await att.getCheckinContext({ slug }, {}, at('17:30'))).state, 'REPLACED', 'every older address stays retired');
  assert.equal((await att.getCheckinContext({ slug: next }, {}, at('17:30'))).state, 'REPLACED');
  assert.equal((await att.getCheckinContext({ slug: third }, {}, at('17:30'))).state, 'OPEN');
  slug = third;
});

test('CSV export: managers only, spreadsheet formulas neutralised, range validated', async () => {
  fails(await call('exportClassAttendance', { residencyId: R }, 'm1'), 'permission-denied');
  fails(await call('exportClassAttendance', { residencyId: 'nope' }, 'adm'), 'not-found');
  fails(await call('exportClassAttendance', { residencyId: R, from: '2020-01-01', to: '2026-08-20' }, 'boss'), 'invalid-argument');
  const r = await res.exportClassAttendance('boss', { residencyId: R, from: SUN, to: SUN, now: ist(SUN, '20:00') });
  assert.match(r.filename, /^attendance-vizag-centre-2026-08-16-to-2026-08-16\.csv$/);
  const lines = r.csv.split('\r\n');
  assert.equal(lines[0], 'Date,Class,Name,Phone,Visitor,Home residency,Marked by,Source,Flagged (far from centre),Distance (m),Marked at');
  assert.equal(lines.length, 3);
  assert.ok(lines.some((l) => l.includes('Sita Devi') && l.includes('9876511111') && l.includes('QR scan')));
  assert.ok(lines.some((l) => l.includes("'=cmd|calc")), 'a name that looks like a formula is prefixed so it stays text');
  assert.ok(!lines.some((l) => /,=cmd/.test(l) || l.startsWith('=cmd')));
  const viaHttp = ok(await call('exportClassAttendance', { residencyId: R, from: SUN, to: SUN, now: '1999-01-01' }, 'adm'));
  assert.ok(viaHttp.csv.length > 0);
});

test('a residency sees its own members who attended elsewhere', async () => {
  ok(await call('saveResidency', { name: 'Gajuwaka' }, 'adm'));
  const gaj = (await pool.query("SELECT id, slug FROM residencies WHERE name = 'Gajuwaka'")).rows[0];
  await appDb.collection('weekly_programs').doc('p2').set({ title: 'Sunday class', kind: 'class', residencyId: gaj.id, day: 0, time: '17:30', active: true });
  const v = await att.submitCheckin({ slug: gaj.slug, phone: '9876511111' }, {}, at('17:45'));
  assert.equal(v.isVisitor, true);
  const ov = await res.getResidencyOverview('boss', { residencyId: R, now: ist('2026-08-17', '09:00') });
  assert.deepEqual(ov.away.map((a) => [a.name, a.residencyName, a.date]), [['Sita Devi', 'Gajuwaka', SUN]]);
  assert.equal(ov.residency.requireOtp, false);
});
