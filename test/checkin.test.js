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
  await put('residencies', 'r1', { name: 'Vizag Centre', slug: 'vzg-aaaaaa', address: 'MVP Colony', timezone: IST, active: true });
  await put('residencies', 'r2', { name: 'Gajuwaka', slug: 'vzg-bbbbbb', timezone: IST });
  await put('weekly_programs', 'p1', { title: 'Sunday class', kind: 'class', residencyId: 'r1', day: 0, time: '17:30', active: true });
  await put('weekly_programs', 'p2', { title: 'Saturday class', kind: 'class', residencyId: 'r2', day: 6, time: '18:00', active: true });
  await put('users', 'guide1', { uid: 'guide1', name: 'Prabhu Das', role: 'folks_head', phone: '9876500001', residencyId: 'r1' });
  await put('users', 'guide2', { uid: 'guide2', name: 'Anand Das', role: 'folks_head', phone: '9876500002' });
  await put('users', 'nobody', { uid: 'nobody', role: 'folks_head', phone: '9876500003' });
  await put('users', 'm1', { uid: 'm1', name: 'Sita Devi', role: 'devotee', phone: '+91 98765 11111', phoneNormalized: '919876511111', residencyId: 'r1' });
  await put('users', 'm2', { uid: 'm2', name: 'Hari Prasad', role: 'devotee', phone: '9876522222', phoneNormalized: '919876522222', residencyId: 'r2' });
  await put('users', 'adm', { uid: 'adm', name: 'Admin', role: 'admin' });
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await appDb.close();
  await pool.end();
  await dbh.drop();
});

const at = (d, t) => ({ now: ist(d, t) });
const rows = async () => (await pool.query('SELECT id, user_id, is_visitor, source, method FROM class_attendance ORDER BY id')).rows;

test('context: open class lists guide names only (this residency\'s first), nothing private', async () => {
  const r = await svc.getCheckinContext({ slug: 'vzg-aaaaaa' }, {}, at(SUN, '17:30'));
  assert.equal(r.state, 'OPEN');
  assert.deepEqual(r.guides, [{ id: 'guide1', name: 'Prabhu Das' }, { id: 'guide2', name: 'Anand Das' }]);
  assert.equal(r.residency.name, 'Vizag Centre');
  assert.equal(r.knownPerson, undefined);
  const flat = JSON.stringify(r);
  assert.ok(!/9876500001|phone|residencyDoc|persisted/.test(flat), flat);
});

test('context: other states carry the message data, and an unknown slug is a clean not-found', async () => {
  const none = await svc.getCheckinContext({ slug: 'vzg-aaaaaa' }, {}, at('2026-08-18', '17:30'));
  assert.equal(none.state, 'NO_CLASS_TODAY');
  assert.equal(none.nextClass.date, '2026-08-23');
  assert.equal(none.guides, undefined);
  assert.equal((await svc.getCheckinContext({ slug: 'nope' }, {}, at(SUN, '17:30'))).state, 'NOT_FOUND');
  assert.equal((await svc.getCheckinContext({}, {}, at(SUN, '17:30'))).state, 'NOT_FOUND');
  assert.equal((await svc.getCheckinContext({ slug: 'vzg-aaaaaa' }, {}, at(SUN, '15:00'))).state, 'NOT_OPEN_YET');
});

test('lookup: masked name for a known number in any format; not found otherwise; bad numbers refused', async () => {
  for (const phone of ['9876511111', '+91 98765 11111', '09876511111', '919876511111']) {
    assert.deepEqual(ok(await call('lookupAttendee', { slug: 'vzg-aaaaaa', phone, deviceId: DEV })), { found: true, maskedName: 'Sita D.' }, phone);
  }
  assert.deepEqual(ok(await call('lookupAttendee', { slug: 'vzg-aaaaaa', phone: '9123456789', deviceId: DEV })), { found: false });
  fails(await call('lookupAttendee', { slug: 'vzg-aaaaaa', phone: '12345' }), 400, 'invalid-argument');
  fails(await call('lookupAttendee', { slug: 'vzg-zzzzzz', phone: '9876511111' }), 422, 'not-found');
});

test('scan outside a class is refused politely and writes nothing', async () => {
  const r = await svc.submitCheckin({ slug: 'vzg-aaaaaa', phone: '9876511111' }, {}, at('2026-08-18', '17:30'));
  assert.equal(r.status, 'unavailable');
  assert.equal(r.state, 'NO_CLASS_TODAY');
  assert.equal((await rows()).length, 0);
});

test('a returning member: phone only, no form; twice is "already marked", still one row', async () => {
  const a = await svc.submitCheckin({ slug: 'vzg-aaaaaa', phone: '98765 11111', deviceId: DEV }, {}, at(SUN, '17:35'));
  assert.equal(a.status, 'marked');
  assert.equal(a.firstName, 'Sita');
  assert.equal(a.isVisitor, false);
  assert.ok(a.deviceToken);
  const b = await svc.submitCheckin({ slug: 'vzg-aaaaaa', phone: '9876511111' }, {}, at(SUN, '18:00'));
  assert.equal(b.status, 'already-marked');
  const all = await rows();
  assert.equal(all.length, 1);
  assert.deepEqual([all[0].user_id, all[0].source, all[0].method, all[0].is_visitor], ['m1', 'phone', 'residency-qr', false]);
  // The device now remembers her: one tap, no number.
  const ctx = await svc.getCheckinContext({ slug: 'vzg-aaaaaa', deviceToken: a.deviceToken }, {}, at(SUN, '18:05'));
  assert.deepEqual(ctx.knownPerson, { firstName: 'Sita', source: 'device-token' });
  assert.equal(ctx.alreadyMarked, true);
});

test('a new member: number not known -> needs-profile, then the form creates them and marks them present', async () => {
  const phone = '9000011111';
  const need = await svc.submitCheckin({ slug: 'vzg-aaaaaa', phone }, {}, at(SUN, '17:40'));
  assert.equal(need.status, 'needs-profile');
  assert.equal(need.guides.length, 2);
  assert.equal((await pool.query("SELECT count(*)::int n FROM users WHERE phone_normalized = '919000011111'")).rows[0].n, 0);

  const done = ok(await call('submitCheckin', { slug: 'vzg-aaaaaa', phone, profile, deviceId: DEV }));
  // The HTTP call uses the real clock: it is only open if "now" happens to be class time, so assert on the direct path below.
  assert.ok(['unavailable', 'marked'].includes(done.status));

  const r = await svc.submitCheckin({ slug: 'vzg-aaaaaa', phone, profile, deviceId: DEV }, {}, at(SUN, '17:41'));
  assert.equal(r.status, 'marked');
  const u = (await pool.query("SELECT id, name, role, stage, phone, college, study_year, guide_id, guide_name, guide_phone, center, residency_id FROM users WHERE phone_normalized = '919000011111'")).rows;
  assert.equal(u.length, 1);
  assert.deepEqual({ ...u[0], id: undefined }, {
    id: undefined, name: 'Ravi Kumar', role: 'devotee', stage: 'new', phone: '+919000011111', college: 'GITAM',
    study_year: '2nd year', guide_id: 'guide1', guide_name: 'Prabhu Das', guide_phone: '9876500001', center: 'Vizag Centre', residency_id: null,
  });
  assert.match(u[0].id, /^guest_[0-9a-f]{24}$/);
  // Next week: the same number is now a known member, no form.
  const again = await svc.lookupAttendee({ slug: 'vzg-aaaaaa', phone }, {}, at(SUN, '17:41'));
  assert.deepEqual(again, { found: true, maskedName: 'Ravi K.' });
});

test('two parallel first-time submits of one number create one member and one attendance row', async () => {
  const phone = '9000022222';
  const go = () => svc.submitCheckin({ slug: 'vzg-aaaaaa', phone, profile: { ...profile, name: 'Race Runner' } }, {}, at(SUN, '17:45'));
  const [a, b] = await Promise.all([go(), go()]);
  assert.deepEqual([a.status, b.status].sort(), ['already-marked', 'marked']);
  assert.equal((await pool.query("SELECT count(*)::int n FROM users WHERE phone_normalized = '919000022222'")).rows[0].n, 1);
});

test('profile validation: nothing is created from a bad form, and a guide must be a real FOLK guide', async () => {
  const phone = '9000033333';
  const bad = (patch, re) => assert.rejects(svc.submitCheckin({ slug: 'vzg-aaaaaa', phone, profile: { ...profile, ...patch } }, {}, at(SUN, '17:45')), re);
  await bad({ name: 'R' }, /name/);
  await bad({ guideId: 'm1' }, /guide/);
  await bad({ guideId: 'ghost' }, /guide/);
  assert.equal((await pool.query("SELECT count(*)::int n FROM users WHERE phone_normalized = '919000033333'")).rows[0].n, 0);
  const noGuide = await svc.submitCheckin({ slug: 'vzg-aaaaaa', phone, profile: { ...profile, guideId: 'none' } }, {}, at(SUN, '17:45'));
  assert.equal(noGuide.status, 'marked');
  assert.equal((await pool.query("SELECT guide_id FROM users WHERE phone_normalized = '919000033333'")).rows[0].guide_id, null);
});

test('the Vaikuntham app: a new person is created from the app details with no form, and their guide shows on the roll', async () => {
  const profileFromApp = { name: 'App Boy', spiritualGuideName: 'Prabhu Das', spiritualGuidePhone: '9876500001', appUserId: '42' };
  const r = await svc.submitAppCheckin({ slug: 'vzg-aaaaaa', phone: '9000044444', profile: profileFromApp }, {}, at(SUN, '17:46'));
  assert.equal(r.status, 'marked');
  const u = (await pool.query("SELECT name, college, extra->>'spiritualGuideName' AS sg FROM users WHERE phone_normalized = '919000044444'")).rows;
  assert.deepEqual(u, [{ name: 'App Boy', college: '', sg: 'Prabhu Das' }]);
  // the typed guide name is matched to the real FOLK guide, so the member is genuinely theirs (not "needs a guide")
  assert.equal((await pool.query("SELECT guide_id FROM users WHERE phone_normalized = '919000044444'")).rows[0].guide_id, 'guide1');
  // a second scan is already-marked, and a missing phone is refused
  const again = await svc.submitAppCheckin({ slug: 'vzg-aaaaaa', phone: '9000044444', profile: profileFromApp }, {}, at(SUN, '17:47'));
  assert.equal(again.status, 'already-marked');
  await assert.rejects(svc.submitAppCheckin({ slug: 'vzg-aaaaaa', profile: profileFromApp }, {}), /mobile number/);
  const row = (await pool.query("SELECT * FROM class_attendance WHERE user_id = (SELECT id FROM users WHERE phone_normalized = '919000044444')")).rows[0];
  assert.equal(JSON.stringify(row).includes('Prabhu Das'), true, 'the guide is stamped on the attendance row');
});

test('a member of another residency is marked as a visitor; their home residency is untouched', async () => {
  const r = await svc.submitCheckin({ slug: 'vzg-aaaaaa', phone: '9876522222' }, {}, at(SUN, '17:50'));
  assert.equal(r.status, 'marked');
  assert.equal(r.isVisitor, true);
  const row = (await rows()).find((x) => x.user_id === 'm2');
  assert.equal(row.is_visitor, true);
  assert.equal((await pool.query("SELECT residency_id FROM users WHERE id = 'm2'")).rows[0].residency_id, 'r2');
});

test('a member under another guide can scan this class; the residency guide sees their name, phone, time and guide', async () => {
  await appDb.collection('users').doc('m2').update({ guideId: 'guide2' });
  await appDb.collection('users').doc('guide1').update({ managedResidencyIds: ['r1'] });   // guide1 runs this residency
  const sid = (await pool.query("SELECT session_id FROM class_attendance WHERE user_id = 'm2' ORDER BY id LIMIT 1")).rows[0].session_id;
  const list = ok(await call('getClassAttendance', { sessionId: sid }, 'guide1'));
  const m2 = list.present.find((p) => p.userId === 'm2');
  assert.ok(m2, 'listed on guide1 class');
  assert.equal(list.checkin.closesAt, ist('2026-08-17', '01:00').toISOString(), 'no end time: check-in closes at 1 AM, so the page can say Live until then');
  assert.equal(list.checkin.opensAt, ist(SUN, '16:30').toISOString());
  assert.equal(m2.name, 'Hari Prasad'); assert.equal(m2.phone, '9876522222');
  assert.ok(m2.markedAt); assert.equal(m2.isVisitor, true);
  assert.match(m2.guideName, /Anand/);   // shown under the guide they belong to
  // guide1 cannot open this member's full record: they are not guide1's member
  await assert.rejects(require('../src/services/residency.service').getMemberProfile('guide1', { memberId: 'm2' }), /not in your/);
});

test('device token: only the server can mint it; tampered, foreign or expired ones identify nobody', async () => {
  const good = svc._test.sign('m1', Date.now());
  const ctx = (token) => svc.getCheckinContext({ slug: 'vzg-aaaaaa', deviceToken: token }, {}, at(SUN, '17:30'));
  assert.equal((await ctx(good)).knownPerson.firstName, 'Sita');
  const [payload] = good.split('.');
  const forged = `${Buffer.from(JSON.stringify({ u: 'adm', iat: Date.now() })).toString('base64url')}.${good.split('.')[1]}`;
  for (const t of [`${payload}.deadbeef`, forged, 'garbage', '', null, svc._test.sign('m1', Date.now() - 200 * 24 * 3600 * 1000), svc._test.sign('ghost', Date.now())]) {
    assert.equal((await ctx(t)).knownPerson, undefined, String(t).slice(0, 20));
  }
  // one-tap check-in with a token and no phone
  const r = await svc.submitCheckin({ slug: 'vzg-aaaaaa', deviceToken: svc._test.sign('guide1', Date.now()) }, {}, at(SUN, '17:55'));
  assert.equal(r.status, 'marked');
  await assert.rejects(svc.submitCheckin({ slug: 'vzg-aaaaaa', deviceToken: 'garbage' }, {}, at(SUN, '17:55')), /mobile number/);
});

test('a signed-in member is recognised without a number', async () => {
  const r = ok(await call('getCheckinContext', { slug: 'vzg-aaaaaa' }, 'adm'));
  assert.ok(['OPEN', 'NO_CLASS_TODAY', 'NOT_OPEN_YET', 'CLOSED'].includes(r.state));
  const direct = await svc.getCheckinContext({ slug: 'vzg-aaaaaa' }, { auth: { uid: 'm1' } }, at(SUN, '17:30'));
  assert.deepEqual(direct.knownPerson, { firstName: 'Sita', source: 'login' });
});

test('trying many different numbers from one device is stopped; the same number again is fine', async () => {
  const dev = 'probeprobeprobe01';
  for (let i = 0; i < svc._test.PROBE_LIMIT; i += 1) {
    ok(await call('lookupAttendee', { slug: 'vzg-aaaaaa', phone: `91234500${String(i).padStart(2, '0')}`, deviceId: dev }));
  }
  fails(await call('lookupAttendee', { slug: 'vzg-aaaaaa', phone: '9123450099', deviceId: dev }), 429, 'resource-exhausted');
  ok(await call('lookupAttendee', { slug: 'vzg-aaaaaa', phone: '9123450000', deviceId: dev }));
  ok(await call('lookupAttendee', { slug: 'vzg-aaaaaa', phone: '9123450099', deviceId: 'anotherdevice0001' }));
});

test('masked names', () => {
  const m = svc._test.maskName;
  assert.equal(m({ name: 'Ravi Kumar' }), 'Ravi K.');
  assert.equal(m({ name: 'Ravi' }), 'Ravi');
  assert.equal(m({ name: '  ravi   kumar  rao ' }), 'ravi R.');
  assert.equal(m({}), 'a FOLK member');
});

test('browser data API still cannot write attendance, and cannot read another residency\'s rows', async () => {
  const w = await call('dbCommit', { writes: [{ type: 'set', path: 'class_attendance/x_y', data: { residencyId: 'r1', userId: 'm1' } }] }, 'adm');
  assert.equal(w.status, 403);
  const q = ok(await call('dbQuery', { collection: 'class_attendance', filters: [] }, 'm2'));
  assert.ok(q.docs.every((d) => d.data.residencyId === 'r2'), 'm2 (residency r2) sees no r1 attendance');
  const q1 = ok(await call('dbQuery', { collection: 'class_attendance', filters: [] }, 'm1'));
  assert.ok(q1.docs.length > 0 && q1.docs.every((d) => d.data.residencyId === 'r1'));
});

test('time helpers sanity: the Sunday used here is a Sunday in IST', () => {
  assert.equal(partsOf(ist(SUN, '17:30'), IST).weekday, 0);
});
