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
  await put('residencies', 'r1', { name: 'MVP Residency', active: true, contactPhone: '9876500001' });
  await put('residencies', 'r2', { name: 'Gajuwaka', active: true });
  await put('residencies', 'rc', { name: 'FOLK Jonnada', kind: 'classroom', active: true });
  await put('users', 'adm', { uid: 'adm', name: 'Admin', role: 'admin' });
  await put('users', 'g1', { uid: 'g1', name: 'Prabhu Das', role: 'folks_head', phone: '9876500001', managedResidencyIds: ['r1'] });
  await put('users', 'g2', { uid: 'g2', name: 'Anand Das', role: 'folks_head', phone: '9876500002', managedResidencyIds: ['r2'] });
  await put('users', 'm1', { uid: 'm1', name: 'Ravi', role: 'devotee', phone: '9000011111', guideId: 'g2', guideName: 'Anand Das' });
  await put('users', 'm2', { uid: 'm2', name: 'Hari', role: 'devotee', phone: '9000022222' });
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await appDb.close();
  await pool.end();
  await dbh.drop();
});

const NOW = new Date('2026-12-17T05:00:00Z'); // 17 Dec 2026, 10:30 IST
const at = (iso) => ({ now: new Date(iso) });

test('a member asks to join; the right guides see it, others do not', async () => {
  const rent = require('../src/services/rent.service');
  const r = await rent.requestToJoin('m1', { residencyId: 'r1', note: 'Studying near by' }, at('2026-12-17T05:00:00Z'));
  assert.equal(r.status, 'new'); assert.equal(r.contactPhone, '9876500001');
  assert.equal((await rent.requestToJoin('m1', { residencyId: 'r1' })).already, true);
  assert.equal((await rent.listJoinRequests('g1', {})).items.length, 1);   // runs r1
  const notes = (await appDb.collection('notifications').get()).docs.map((d) => ({ id: d.id, ...d.data() })).filter((n) => n.type === 'new_join_request');
  assert.equal(notes.length, 1);   // the repeat ask made no second notice
  assert.equal(notes[0].link, 'residency:r1');
  const { canRead } = require('../src/db/policies');
  assert.equal(canRead({ uid: 'a', role: 'admin' }, 'notifications', 'x', notes[0]), true);
  assert.equal(canRead({ uid: 'g1', role: 'folks_head', managedResidencyIds: ['r1'] }, 'notifications', 'x', notes[0]), true);
  assert.equal(canRead({ uid: 'g3', role: 'folks_head', managedResidencyIds: ['r9'] }, 'notifications', 'x', notes[0]), false);
  assert.equal(canRead({ uid: 'm1', role: 'devotee' }, 'notifications', 'x', notes[0]), false);
  assert.equal((await rent.listJoinRequests('g2', {})).items.length, 1);   // m1's own guide
  await assert.rejects(rent.listJoinRequests('m2', {}), /guide or an admin/);
  await assert.rejects(rent.requestToJoin('g1', { residencyId: 'r1' }), /do not need/);
  await assert.rejects(rent.updateJoinRequest('m2', { id: 'm1_r1', status: 'contacted' }), /guide or an admin|not yours/);
  await rent.updateJoinRequest('g1', { id: 'm1_r1', status: 'contacted' });
  assert.equal((await rent.getMyRent('m1', {}, at('2026-12-17T05:00:00Z'))).requests[0].status, 'contacted');
});

test('starting a stay places the member, makes bills from the start month and approves the request', async () => {
  const rent = require('../src/services/rent.service');
  await assert.rejects(rent.startStay('g2', { userId: 'm2', residencyId: 'r1', monthlyRent: 4000 }), /not under your care/);
  await assert.rejects(rent.startStay('g1', { userId: 'm1', residencyId: 'r1', monthlyRent: 0 }), /monthly rent/);
  await assert.rejects(rent.startStay('g1', { userId: 'm1', residencyId: 'r1', monthlyRent: 4000, dueDay: 31 }), /1 to 28/);
  const s = await rent.startStay('g1', { userId: 'm1', residencyId: 'r1', monthlyRent: 4000, dueDay: 5, deposit: 2000, startDate: '2026-10-12' }, at('2026-12-17T05:00:00Z'));
  assert.equal(s.stay.monthlyRent, 4000);
  const u = (await appDb.collection('users').doc('m1').get()).data();
  assert.equal(u.residencyId, 'r1'); assert.equal(u.stage, 'resident');
  const mine = await rent.getMyRent('m1', {}, at('2026-12-17T05:00:00Z'));
  assert.deepEqual(mine.bills.map((b) => b.month), ['2026-12', '2026-11', '2026-10']);
  assert.equal(mine.bills[0].dueDate, '2026-12-05'); assert.equal(mine.bills[0].status, 'overdue');
  assert.equal(mine.bills[2].dueDate, '2026-10-12'); // joined after the due day: the first bill is due the day they joined
  assert.equal(mine.totalDue, 12000);
  assert.equal(mine.requests.length, 0);
  await assert.rejects(rent.startStay('g1', { userId: 'm1', residencyId: 'r1', monthlyRent: 4000 }), /already lives in this residency/);
});

test('payments: only the residency guide records, never more than is owed, history is kept', async () => {
  const rent = require('../src/services/rent.service');
  await assert.rejects(rent.recordRentPayment('g2', { billId: 'stay_m1_r1_2026-10', amount: 1000 }), /do not run/);
  await assert.rejects(rent.recordRentPayment('m1', { billId: 'stay_m1_r1_2026-10', amount: 1000 }), /do not run/);
  await assert.rejects(rent.recordRentPayment('g1', { billId: 'stay_m1_r1_2026-10', amount: 9000 }), /Only ₹4,000/);
  const p = await rent.recordRentPayment('g1', { billId: 'stay_m1_r1_2026-10', amount: 4000, mode: 'upi', note: 'GPay' }, at('2026-12-17T05:00:00Z'));
  assert.equal(p.bill.status, 'paid');
  await rent.recordRentPayment('g1', { billId: 'stay_m1_r1_2026-11', amount: 1500 }, at('2026-12-17T05:00:00Z'));
  const mine = await rent.getMyRent('m1', {}, at('2026-12-17T05:00:00Z'));
  assert.equal(mine.totalDue, 4000 + 2500);
  assert.equal(mine.bills.find((b) => b.month === '2026-11').paid, 1500);
  assert.equal(mine.next.month, '2026-11');
  const back = await rent.removeLastRentPayment('g1', { billId: 'stay_m1_r1_2026-11' }, at('2026-12-17T05:00:00Z'));
  assert.equal(back.bill.paid, 0);
});

test('the guide table lists residents and totals; other guides cannot open it', async () => {
  const rent = require('../src/services/rent.service');
  await assert.rejects(rent.getResidencyRent('g2', { residencyId: 'r1' }), /do not run/);
  const t = await rent.getResidencyRent('g1', { residencyId: 'r1', month: '2026-12' }, at('2026-12-17T05:00:00Z'));
  assert.equal(t.rows.length, 1);
  assert.equal(t.totals.billed, 4000); assert.equal(t.totals.overdue, 1);
  assert.equal(t.rows[0].overdueMonths, 2);
  assert.deepEqual(t.unplanned, []);
  const all = await rent.getResidencyRent('adm', { residencyId: 'r1' }, at('2026-12-17T05:00:00Z'));
  assert.equal(all.rows.length, 1);
});

test('the reminder job sends each stage once and keeps going without a template', async () => {
  const notifications = require('../src/services/notification.service');
  const job = require('../src/jobs/rentReminders');
  const sent = [];
  const orig = notifications.sendTemplateMessage;
  notifications.sendTemplateMessage = async (phone, id, params) => { sent.push([phone, id, params]); return true; };
  try {
    assert.equal((await job.run(NOW)).sent, 0); // no template configured: nothing sent, bills still made
    process.env.GUPSHUP_TEMPLATE_RENT_REMINDER_ID = 'rent_tpl';
    const first = await job.run(NOW);
    assert.ok(first.sent >= 2); // the overdue Nov and Dec bills
    assert.equal((await job.run(NOW)).sent, 0); // once only
    assert.equal(sent[0][2].length, 3);
  } finally { notifications.sendTemplateMessage = orig; delete process.env.GUPSHUP_TEMPLATE_RENT_REMINDER_ID; }
});

test('ending a stay stops bills and frees the member; the history stays', async () => {
  const rent = require('../src/services/rent.service');
  await assert.rejects(rent.endStay('m2', { stayId: 'stay_m1_r1' }), /not yours/);
  await rent.endStay('g1', { stayId: 'stay_m1_r1' }, at('2026-12-17T05:00:00Z'));
  const u = (await appDb.collection('users').doc('m1').get()).data();
  assert.ok(!u.residencyId);
  const mine = await rent.getMyRent('m1', {}, at('2027-02-17T05:00:00Z'));
  assert.equal(mine.stay.status, 'ended');
  assert.ok(!(await appDb.collection('rent_bills').doc('stay_m1_r1_2027-02').get()).exists);
});

test('a resident can ask to switch residency; the new guide approves; the old stay ends and its dues stay behind', async () => {
  const rent = require('../src/services/rent.service');
  await rent.startStay('g1', { userId: 'm1', residencyId: 'r1', monthlyRent: 4000, startDate: '2026-12-01' }, at('2026-12-17T05:00:00Z'));
  await assert.rejects(rent.requestToJoin('m1', { residencyId: 'r1' }), /already live/);
  const q = await rent.requestToJoin('m1', { residencyId: 'r2', note: 'Closer to college' }, at('2026-12-17T05:00:00Z'));
  assert.equal(q.status, 'new');
  const asked = (await rent.listJoinRequests('g2', {})).items.find((r) => r.residencyId === 'r2');
  assert.equal(asked.type, 'switch'); assert.equal(asked.fromResidencyName, 'MVP Residency'); assert.equal(asked.fromOwed, 8000);
  await assert.rejects(rent.startStay('g2', { userId: 'm2', residencyId: 'r1', monthlyRent: 1 }), /not under your care|ask to switch|permission/i);
  const moved = await rent.startStay('g2', { userId: 'm1', residencyId: 'r2', monthlyRent: 3500, startDate: '2026-12-17' }, at('2026-12-17T05:00:00Z'));
  assert.equal(moved.movedFrom, 'MVP Residency'); assert.equal(moved.leftOwing, 8000);
  const u = (await appDb.collection('users').doc('m1').get()).data();
  assert.equal(u.residencyId, 'r2');
  const old = await rent.getResidencyRent('g1', { residencyId: 'r1' }, at('2026-12-17T05:00:00Z'));
  assert.equal(old.rows.length, 0);
  assert.equal(old.formerOwing[0].owed, 8000);
});

test('moving a member with the residency picker ends their rent stay at the old residency', async () => {
  const rent = require('../src/services/rent.service');
  const residency = require('../src/services/residency.service');
  await residency.assignResidency('adm', { userIds: ['m1'], residencyId: 'r1' });
  await rent.startStay('g1', { userId: 'm1', residencyId: 'r1', monthlyRent: 4000, startDate: '2026-12-01' }, at('2026-12-17T05:00:00Z'));
  await residency.assignResidency('adm', { userIds: ['m1'], residencyId: 'r2' });
  assert.equal((await appDb.collection('stays').doc('stay_m1_r1').get()).data().status, 'ended');
  await residency.assignResidency('adm', { userIds: ['m1'], residencyId: null });
});

test('a full residency hides its rent, refuses new requests, and can be opened again', async () => {
  const rent = require('../src/services/rent.service');
  const res = require('../src/services/residency.service');
  await appDb.collection('residencies').doc('r2').update({ rentFrom: 3000 });
  await assert.rejects(res.setJoinOpen('m2', { residencyId: 'r2', open: false }), /permission|not yours/i);
  await res.setJoinOpen('g2', { residencyId: 'r2', open: false });
  const hidden = (await res.listPublicResidencies()).find((r) => r.id === 'r2');
  assert.equal(hidden.joinOpen, false); assert.equal(hidden.rentFrom, null);
  await assert.rejects(rent.requestToJoin('m2', { residencyId: 'r2' }), /full right now/);
  await res.setJoinOpen('adm', { residencyId: 'r2', open: true });
  const shown = (await res.listPublicResidencies()).find((r) => r.id === 'r2');
  assert.equal(shown.joinOpen, true); assert.equal(shown.rentFrom, 3000);
  assert.equal((await rent.requestToJoin('m2', { residencyId: 'r2' })).status, 'new');
});

test('a FOLK class room takes no stays and shows no rent or join button on the website', async () => {
  const rent = require('../src/services/rent.service');
  await assert.rejects(rent.requestToJoin('m1', { residencyId: 'rc' }), /class room/);
  await assert.rejects(rent.startStay('g1', { userId: 'm1', residencyId: 'rc', monthlyRent: 3000, dueDay: 5 }), /class room/);
  const pub = (await require('../src/services/residency.service').listPublicResidencies()).find((x) => x.id === 'rc');
  assert.equal(pub.kind, 'classroom');
  assert.equal(pub.rentFrom, null);
  assert.equal(pub.joinOpen, false);
});
