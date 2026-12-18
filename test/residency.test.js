'use strict';

/** Residency administration over HTTP: who can create, assign, change schedules and read attendance. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase } = require('./helpers/db');
const { createPool } = require('../src/db/store/pool');
const { zonedInstant } = require('../src/services/classSchedule');

let dbh; let server; let base; let appDb; let pool; let att;

const call = async (fn, data, uid) => {
  const res = await fetch(`${base}/${fn}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(uid ? { Authorization: `Bearer uid:${uid}` } : {}) }, body: JSON.stringify({ data }) });
  return { status: res.status, body: await res.json() };
};
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.result; };
const fails = (r, code) => { assert.notEqual(r.status, 200, 'expected an error'); assert.equal(r.body.error.code, code, JSON.stringify(r.body)); };

const IST = 'Asia/Kolkata';
const ist = (d, t) => zonedInstant(d, t, IST);
const SUN = '2026-08-16';
let A; let B; // residency ids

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
  const app = require('../src/app');
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  const put = (id, d) => appDb.collection('users').doc(id).set({ uid: id, ...d });
  await put('adm', { name: 'Admin', role: 'admin' });
  await put('guide', { name: 'Guide', role: 'folks_head' });
  await put('m1', { name: 'Sita Devi', role: 'devotee', phone: '9876511111', phoneNormalized: '919876511111' });
  await put('m2', { name: 'Hari Prasad', role: 'devotee', phone: '9876522222', phoneNormalized: '919876522222' });
  await put('m3', { name: 'Rama Das', role: 'devotee', phone: '9876533333', phoneNormalized: '919876533333' });
  await put('lone', { name: 'Lone', role: 'devotee' });
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await appDb.close(); await pool.end(); await dbh.drop();
});

test('only an admin creates and edits residencies; the QR slug is generated and never edited', async () => {
  fails(await call('saveResidency', { name: 'Vizag Centre' }, 'guide'), 'permission-denied');
  fails(await call('saveResidency', { name: 'Vizag Centre' }, 'm1'), 'permission-denied');
  fails(await call('saveResidency', { name: 'Vizag Centre' }), 'unauthenticated');
  fails(await call('saveResidency', { name: 'X' }, 'adm'), 'invalid-argument');
  fails(await call('saveResidency', { name: 'Ok', mapUrl: 'javascript:alert(1)' }, 'adm'), 'invalid-argument');
  fails(await call('saveResidency', { name: 'Ok', timezone: 'Mars/Base' }, 'adm'), 'invalid-argument');
  fails(await call('saveResidency', { name: 'Ok', checkinOpensMin: -5 }, 'adm'), 'invalid-argument');
  const a = ok(await call('saveResidency', { name: 'Vizag Centre', address: 'MVP Colony', checkinClosesMin: 90 }, 'adm'));
  const b = ok(await call('saveResidency', { name: 'Gajuwaka', address: '' }, 'adm'));
  A = a.residencyId; B = b.residencyId;
  assert.match(a.slug, /^vzg-[a-z2-9]{6}$/);
  assert.notEqual(a.slug, b.slug);
  ok(await call('saveResidency', { id: A, name: 'Vizag Centre (MVP)', slug: 'vzg-hacked', address: 'MVP Colony', checkinClosesMin: 90 }, 'adm'));
  const row = (await pool.query('SELECT name, slug, checkin_closes_min FROM residencies WHERE id = $1', [A])).rows[0];
  assert.deepEqual(row, { name: 'Vizag Centre (MVP)', slug: a.slug, checkin_closes_min: 90 });
});

test('only an admin assigns members; assignment and the manage switch land on the member', async () => {
  fails(await call('assignResidency', { userIds: ['m1'], residencyId: A }, 'guide'), 'permission-denied');
  fails(await call('assignResidency', { userIds: ['m1'], residencyId: A, manage: true }, 'm1'), 'permission-denied');
  fails(await call('assignResidency', { userIds: [], residencyId: A }, 'adm'), 'invalid-argument');
  fails(await call('assignResidency', { userIds: ['m1'], residencyId: 'ghost' }, 'adm'), 'not-found');
  assert.equal(ok(await call('assignResidency', { userIds: ['m1', 'm3', 'nobody'], residencyId: A, manage: false }, 'adm')).updated, 2);
  ok(await call('assignResidency', { userIds: ['m1'], residencyId: A, manage: true }, 'adm'));
  ok(await call('assignResidency', { userIds: ['m2'], residencyId: B }, 'adm'));
  const u = (await pool.query("SELECT id, residency_id, residency_manage FROM users WHERE id IN ('m1','m2','m3') ORDER BY id")).rows;
  assert.deepEqual(u, [{ id: 'm1', residency_id: A, residency_manage: true }, { id: 'm2', residency_id: B, residency_manage: null }, { id: 'm3', residency_id: A, residency_manage: false }]);
});

test('a guide transfers their own FOLK member to any residency, but not other people\'s members or a role', async () => {
  await appDb.collection('users').doc('lone').update({ guideId: 'guide' });
  assert.equal(ok(await call('assignResidency', { userIds: ['lone'], residencyId: B }, 'guide')).updated, 1);
  assert.equal((await pool.query("SELECT residency_id FROM users WHERE id = 'lone'")).rows[0].residency_id, B);
  fails(await call('assignResidency', { userIds: ['m2'], residencyId: A }, 'guide'), 'permission-denied');
  const opts = ok(await call('listResidencyOptions', {}, 'guide'));
  assert.ok(opts.length >= 2 && opts.every((o) => o.id && o.name));
  fails(await call('listResidencyOptions', {}, 'm1'), 'permission-denied');
});

test('whoever runs a residency can pause and resume attendance; others cannot', async () => {
  fails(await call('setAttendancePaused', { residencyId: A, paused: true }, 'm2'), 'permission-denied');
  ok(await call('setAttendancePaused', { residencyId: A, paused: true }, 'adm'));
  assert.equal((await pool.query("SELECT extra->>'attendancePaused' AS p FROM residencies WHERE id = $1", [A])).rows[0].p, 'true');
  ok(await call('setAttendancePaused', { residencyId: A, paused: false }, 'adm'));
});

test('a preacher with the right sets the weekly class; others cannot', async () => {
  const rule = { residencyId: A, title: 'Sunday class', day: 0, time: '17:30', endTime: '19:30' };
  fails(await call('saveClassRule', rule, 'm3'), 'permission-denied');
  fails(await call('saveClassRule', rule, 'm2'), 'permission-denied');
  fails(await call('saveClassRule', rule, 'lone'), 'permission-denied');
  fails(await call('saveClassRule', { ...rule, day: 9 }, 'm1'), 'invalid-argument');
  fails(await call('saveClassRule', { ...rule, time: '5pm' }, 'm1'), 'invalid-argument');
  fails(await call('saveClassRule', { ...rule, endTime: '17:00' }, 'm1'), 'invalid-argument');
  const r = ok(await call('saveClassRule', rule, 'm1'));
  const wp = (await pool.query('SELECT data FROM docs_other WHERE collection = $1 AND doc_id = $2', ['weekly_programs', r.ruleId])).rows[0].data;
  assert.equal(wp.kind, 'class'); assert.equal(wp.residencyId, A); assert.equal(wp.location, 'Vizag Centre (MVP)');
  // the admin edits it too; a preacher of another residency cannot touch it
  ok(await call('saveClassRule', { ...rule, id: r.ruleId, time: '17:45' }, 'adm'));
  fails(await call('saveClassRule', { ...rule, residencyId: B, id: r.ruleId }, 'adm'), 'not-found');
  fails(await call('deleteClassRule', { residencyId: A, id: r.ruleId }, 'm2'), 'permission-denied');
});

test('overview is scoped: members see their residency, managers also see the QR address and controls', async () => {
  const now = ist(SUN, '10:00');
  const svc = require('../src/services/residency.service');
  const asManager = await svc.getResidencyOverview('m1', { residencyId: A, now });
  assert.equal(asManager.canManage, true);
  assert.match(asManager.residency.slug, /^vzg-/);
  assert.equal(asManager.memberCount, 2);
  assert.equal(asManager.rules.length, 1);
  assert.equal(asManager.upcoming[0].date, SUN);
  assert.equal(asManager.upcoming[0].persisted, false);
  assert.equal(asManager.upcoming.filter((c) => c.status === 'scheduled').length, 9, 'a Sunday class for each of the next 9 Sundays in 56 days');
  const asMember = await svc.getResidencyOverview('m3', { residencyId: A, now });
  assert.equal(asMember.canManage, false);
  assert.equal(asMember.residency.slug, asManager.residency.slug);
  await assert.rejects(svc.getResidencyOverview('m2', { residencyId: A, now }), { code: 'permission-denied' });
  await assert.rejects(svc.getResidencyOverview('lone', { residencyId: A, now }), { code: 'permission-denied' });
  assert.equal((await svc.getResidencyOverview('adm', { residencyId: B, now })).canManage, true);
  fails(await call('getResidencyOverview', { residencyId: A }, 'm2'), 'permission-denied');
  ok(await call('getResidencyOverview', { residencyId: A }, 'm3'));
});

test('the public website lists active residencies, with safe fields only and no sign-in', async () => {
  const pub = ok(await call('listPublicResidencies', {}));
  assert.ok(pub.length >= 2, 'every active residency is listed');
  for (const r of pub) {
    assert.deepEqual(Object.keys(r).sort(), ['about', 'address', 'amenities', 'contactPhone', 'coverImage', 'forWhom', 'gallery', 'id', 'joinOpen', 'kind', 'mapUrl', 'name', 'nextClass', 'rentFrom', 'sharing', 'timezone']);
  }
  assert.equal(JSON.stringify(pub).includes('vzg-'), false, 'the QR slug never leaves the server');
  const mvp = pub.find((r) => r.name === 'Vizag Centre (MVP)');
  assert.ok(mvp && mvp.nextClass && /^\d{4}-\d{2}-\d{2}$/.test(mvp.nextClass.date), 'shows the next class');
  // A paused residency disappears from the public list.
  await pool.query('UPDATE residencies SET active = false WHERE id = $1', [A]);
  assert.equal(ok(await call('listPublicResidencies', {})).some((r) => r.name === 'Vizag Centre (MVP)'), false);
  await pool.query('UPDATE residencies SET active = true WHERE id = $1', [A]);
});

test('real scans feed the overview and the attendance list; visitors are tagged with their home residency', async () => {
  const slug = (await pool.query('SELECT slug FROM residencies WHERE id = $1', [A])).rows[0].slug;
  const at = (t) => ({ now: ist(SUN, t) });
  await att.submitCheckin({ slug, phone: '9876511111' }, {}, at('17:50'));
  await att.submitCheckin({ slug, phone: '9876522222' }, {}, at('17:55')); // m2 lives at B: visitor
  await att.submitCheckin({ slug, phone: '9111100000', profile: { name: 'New Person', city: 'Vizag', college: 'AU', studyYear: '1st year' } }, {}, at('18:00'));
  const svc = require('../src/services/residency.service');
  const ov = await svc.getResidencyOverview('m1', { residencyId: A, now: ist('2026-08-17', '09:00') });
  assert.equal(ov.recent.length, 1);
  assert.deepEqual([ov.recent[0].present, ov.recent[0].visitors, ov.recent[0].newMembers], [3, 1, 1]);
  assert.equal(ov.totals.averagePresent, 3);
  const sid = ov.recent[0].id;
  const list = ok(await call('getClassAttendance', { sessionId: sid }, 'm3'));
  assert.equal(list.canManage, false);
  assert.deepEqual(list.present.map((p) => [p.name, p.isVisitor, p.homeResidency]), [['Hari Prasad', true, 'Gajuwaka'], ['New Person', false, ''], ['Sita Devi', false, '']]);
  assert.ok(!JSON.stringify(list).includes('9876'), 'no phone numbers in the list');
  const adminList = ok(await call('getClassAttendance', { sessionId: sid }, 'adm'));
  assert.ok(adminList.present.every((p) => typeof p.phone === 'string') && adminList.present.some((p) => p.phone.includes('9876')), 'the people who run the residency see mobile numbers');
  fails(await call('getClassAttendance', { sessionId: sid }, 'm2'), 'permission-denied');
  fails(await call('getClassAttendance', { sessionId: 'nope' }, 'm1'), 'not-found');
});

test('manual corrections: only managers, idempotent, and removable', async () => {
  const sid = `${A}_${SUN}_${(await pool.query("SELECT slot FROM class_sessions WHERE residency_id = $1", [A])).rows[0].slot}`;
  fails(await call('markClassAttendanceManual', { sessionId: sid, userId: 'm3' }, 'm3'), 'permission-denied');
  fails(await call('markClassAttendanceManual', { sessionId: sid, userId: 'm3' }, 'm2'), 'permission-denied');
  fails(await call('markClassAttendanceManual', { sessionId: sid, userId: 'ghost' }, 'm1'), 'not-found');
  assert.equal(ok(await call('markClassAttendanceManual', { sessionId: sid, userId: 'm3' }, 'm1')).already, undefined);
  assert.equal(ok(await call('markClassAttendanceManual', { sessionId: sid, userId: 'm3' }, 'm1')).already, true);
  assert.equal((await pool.query('SELECT method, marked_by FROM class_attendance WHERE session_id = $1 AND user_id = $2', [sid, 'm3'])).rows[0].method, 'staff-manual');
  fails(await call('removeClassAttendance', { sessionId: sid, userId: 'm3' }, 'm3'), 'permission-denied');
  ok(await call('removeClassAttendance', { sessionId: sid, userId: 'm3' }, 'm1'));
  assert.equal((await pool.query('SELECT count(*)::int n FROM class_attendance WHERE session_id = $1 AND user_id = $2', [sid, 'm3'])).rows[0].n, 0);
});

test('schedule changes over HTTP follow the same rights; ensureClassSession lets a volunteer mark a class not yet scanned', async () => {
  const d = '2026-08-30';
  fails(await call('cancelClass', { residencyId: A, date: d, slot: 'x' }, 'm3'), 'permission-denied');
  const ruleId = (await pool.query("SELECT doc_id FROM docs_other WHERE collection = 'weekly_programs' AND data->>'residencyId' = $1", [A])).rows[0].doc_id;
  assert.equal(ok(await call('cancelClass', { residencyId: A, date: d, slot: ruleId, note: 'Festival' }, 'm1')).status, 'cancelled');
  assert.equal(ok(await call('restoreClass', { residencyId: A, date: d, slot: ruleId }, 'm1')).status, 'scheduled');
  const soon = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
  ok(await call('addExtraClass', { residencyId: A, date: soon, time: '19:00' }, 'm1'));
  fails(await call('addExtraClass', { residencyId: A, date: '2020-01-01', time: '19:00' }, 'm1'), 'invalid-argument');
  fails(await call('ensureClassSession', { residencyId: A, date: '2026-09-06', slot: ruleId }, 'm3'), 'permission-denied');
  const e = ok(await call('ensureClassSession', { residencyId: A, date: '2026-09-06', slot: ruleId }, 'm1'));
  assert.equal(e.sessionId, `${A}_2026-09-06_${ruleId}`);
  assert.equal(ok(await call('markClassAttendanceManual', { sessionId: e.sessionId, userId: 'm3' }, 'm1')).success, true);
});

test('listResidencies is admin-only and carries counts and the next class', async () => {
  fails(await call('listResidencies', {}, 'm1'), 'permission-denied');
  const list = ok(await call('listResidencies', {}, 'adm'));
  assert.deepEqual(list.map((r) => r.name), ['Gajuwaka', 'Vizag Centre (MVP)']);
  const a = list.find((r) => r.id === A);
  assert.equal(a.memberCount, 2);
  assert.deepEqual(a.managers, ['Sita Devi']);
  assert.ok(a.nextClass);
});

test('taking a member out of a residency removes their access immediately', async () => {
  ok(await call('assignResidency', { userIds: ['m3'], residencyId: null }, 'adm'));
  fails(await call('getResidencyOverview', { residencyId: A }, 'm3'), 'permission-denied');
  const row = (await pool.query("SELECT residency_id, residency_manage FROM users WHERE id = 'm3'")).rows[0];
  assert.deepEqual(row, { residency_id: null, residency_manage: null });
});

test('a FOLK guide sees class activity of the members they guide, and only theirs', async () => {
  await appDb.collection('users').doc('m1').update({ guideId: 'guide' });
  await appDb.collection('users').doc('m3').update({ guideId: 'guide' });
  const svc = require('../src/services/residency.service');
  const r = await svc.getMembersClassActivity('guide', { now: ist('2026-08-20', '10:00') });
  assert.deepEqual(Object.keys(r.activity).sort(), ['m1', 'm3'], 'only guided members who came to a class appear (m2 is guided by nobody)');
  assert.equal(r.activity.m1.lastDate, SUN);
  assert.equal(r.activity.m1.last8Weeks, 1);
  const viaHttp = ok(await call('getMembersClassActivity', {}, 'guide'));
  assert.ok(viaHttp.activity);
  fails(await call('getMembersClassActivity', {}, 'm1'), 'permission-denied');
  fails(await call('getMembersClassActivity', {}), 'unauthenticated');
  // a guide cannot ask about another guide
  const other = await svc.getMembersClassActivity('guide', { guideId: 'adm', now: ist('2026-08-20', '10:00') });
  assert.deepEqual(Object.keys(other.activity).sort(), ['m1', 'm3'], 'a non-admin guideId is ignored');
});

test('an admin who is also a FOLK guide (has a guide code) can run a residency and is listed as a guide', async () => {
  const svc = require('../src/services/residency.service');
  await appDb.collection('users').doc('owner').set({ uid: 'owner', name: 'Mukunda Gauranga Dasa', role: 'admin', guideCode: 'MKGD' });
  await appDb.collection('users').doc('plainadm').set({ uid: 'plainadm', name: 'Just Admin', role: 'admin' });
  const guides = await svc.listGuides('adm');
  assert.ok(guides.some((g) => g.code === 'MKGD' && /MKGD · Mukunda/.test(g.name)), 'listed as a guide');
  assert.ok(!guides.some((g) => /Just Admin/.test(g.name)), 'an admin without a guide code is not');
  assert.equal((await svc.setGuideResidencies('adm', { userId: 'owner', residencyIds: [A] })).count, 1);
  assert.equal((await svc.setGuideResidencies('adm', { userId: 'owner', residencyIds: [] })).count, 0);
  await assert.rejects(svc.setGuideResidencies('adm', { userId: 'plainadm', residencyIds: [A] }), /Only FOLK guides/);
});

test('the member profile gathers japa, classes, yatras, volunteer seva and stays; a guide sees only their own members', async () => {
  const svc = require('../src/services/residency.service');
  await appDb.collection('users').doc('pm1').set({ uid: 'pm1', name: 'Profile Member', role: 'devotee', guideId: 'pg1', streak: 3 });
  await appDb.collection('users').doc('pg1').set({ uid: 'pg1', name: 'Guide One', role: 'folks_head' });
  await appDb.collection('users').doc('pg2').set({ uid: 'pg2', name: 'Guide Two', role: 'folks_head' });
  await appDb.collection('sadhana_logs').doc('pm1_2026-12-01').set({ userId: 'pm1', date: '2026-12-01', roundsCompleted: 16, target: 16, completed: true });
  await appDb.collection('seva_registrations').doc('pm1_s1').set({ userId: 'pm1', sevaId: 's1', sevaTitle: 'Prasadam seva', status: 'registered' });
  await appDb.collection('stays').doc('stay_pm1_x').set({ userId: 'pm1', residencyName: 'FOLK X', status: 'active', startDate: '2026-11-01', monthlyRent: 3000 });
  const p = await svc.getMemberProfile('pg1', { memberId: 'pm1' });
  assert.equal(p.japa.totalDays, 1); assert.equal(p.japa.totalRounds, 16);
  assert.equal(p.sevas[0].title, 'Prasadam seva');
  assert.equal(p.stays[0].monthlyRent, 3000);
  await assert.rejects(svc.getMemberProfile('pg2', { memberId: 'pm1' }), /not in your/);
  assert.equal((await svc.getMemberProfile('adm', { memberId: 'pm1' })).member.name, 'Profile Member');
});

test('last class summary: each residency\'s latest class with how many FOLK members came, and a guide\'s own members', async () => {
  const svc = require('../src/services/residency.service');
  const adm = await svc.getLastClassSummary('adm');
  assert.ok(Array.isArray(adm.residencies) && adm.residencies.length > 0);
  for (const r of adm.residencies) assert.ok(r.last === null || (typeof r.last.present === 'number' && r.last.sessionId && r.last.date));
  // a guide with no residency sees an empty list; a plain member is refused
  assert.deepEqual((await svc.getLastClassSummary('pg2')).residencies, []);
  await assert.rejects(svc.getLastClassSummary('pm1'), /Only an admin or a FOLK guide/);
});

test('last class summary counts who came to the latest class, and how many of the guide\'s own members', async () => {
  const svc = require('../src/services/residency.service');
  await appDb.collection('residencies').doc('ls1').set({ name: 'Summary Home', slug: 'vzg-sum111', timezone: 'Asia/Kolkata', active: true });
  await appDb.collection('weekly_programs').doc('lp1').set({ title: 'Thursday class', kind: 'class', residencyId: 'ls1', day: 4, time: '18:00', active: true });
  await appDb.collection('users').doc('pg1').update({ managedResidencyIds: ['ls1'] });
  const sid = 'ls1_2026-12-17_lp1';
  const mk = (userId, extra = {}) => appDb.collection('class_attendance').doc(`${sid}_${userId}`).set({ sessionId: sid, residencyId: 'ls1', userId, name: userId, markedAt: '2026-12-17T12:45:00.000Z', ...extra });
  await mk('pm1'); await mk('someoneelse', { isVisitor: true }); await mk('another');
  const now = new Date('2026-12-18T05:00:00Z'); // Friday morning
  const adm = (await svc.getLastClassSummary('adm', { now })).residencies.find((r) => r.id === 'ls1');
  assert.equal(adm.last.date, '2026-12-17'); assert.equal(adm.last.present, 3); assert.equal(adm.last.visitors, 1);
  const g = (await svc.getLastClassSummary('pg1', { now })).residencies;
  assert.deepEqual(g.map((r) => r.id), ['ls1']);   // a guide sees only the residency they run
  assert.deepEqual(g[0].last.mine, { attended: 1, total: 1 });   // pm1 is pg1's member and came
});
