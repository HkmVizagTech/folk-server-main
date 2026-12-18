'use strict';

/** Trip payments end to end over HTTP with a fake Razorpay: custom amount, checkout verify, reconcile, tampering. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createDatabase } = require('./helpers/db');
const { createPool } = require('../src/db/store/pool');

let dbh; let server; let base; let appDb; let pool; let pay;
const SECRET = 'test_secret_value';
const call = async (fn, data, uid) => {
  const res = await fetch(`${base}/${fn}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(uid ? { Authorization: `Bearer uid:${uid}` } : {}) }, body: JSON.stringify({ data }) });
  return { status: res.status, body: await res.json() };
};
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.result; };

// A tiny Razorpay: orders get ids, payments are whatever the test says happened.
const orders = {}; const rpPayments = {}; let n = 0;
const fake = {
  orders: {
    create: async (o) => { n += 1; const id = `order_T${n}abcdef`; orders[id] = { id, ...o }; return { id, amount: o.amount, currency: o.currency }; },
    fetchPayments: async (id) => ({ items: Object.values(rpPayments).filter((p) => p.order_id === id) }),
  },
  payments: { fetch: async (id) => rpPayments[id], capture: async (id) => { rpPayments[id].status = 'captured'; return rpPayments[id]; } },
};
const sign = (o, p) => crypto.createHmac('sha256', SECRET).update(`${o}|${p}`).digest('hex');
const paid = (order, pid, status = 'captured') => { rpPayments[pid] = { id: pid, order_id: order.id, amount: order.amount, currency: 'INR', status, method: 'upi' }; return pid; };

before(async () => {
  dbh = await createDatabase();
  pool = createPool(dbh.url, { max: 2 });
  await pool.query(`CREATE TABLE "system" (id text PRIMARY KEY, data jsonb NOT NULL DEFAULT '{}', version bigint NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`);
  await pool.query(`INSERT INTO "system" (id, data) VALUES ('migration', '{"source":"firestore","completedAt":"2026-01-01T00:00:00.000Z","counts":{}}')`);
  process.env.DATABASE_URL = dbh.url;
  process.env.RAZORPAY_KEY_ID = 'rzp_test_abc'; process.env.RAZORPAY_KEY_SECRET = SECRET;
  delete process.env.DATA_BACKEND;
  const admin = require('firebase-admin');
  Object.defineProperty(admin, 'auth', { configurable: true, value: () => ({ verifyIdToken: async (t) => { if (typeof t === 'string' && t.startsWith('uid:')) return { uid: t.slice(4) }; throw new Error('invalid token'); } }) });
  ({ db: appDb } = require('../src/config/firebase'));
  await require('../src/services/database.service').init();
  pay = require('../src/services/payment.service');
  pay.setRazorpayForTests(fake);
  const app = require('../src/app');
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  const put = (c, id, d) => appDb.collection(c).doc(id).set(d);
  await put('users', 'm1', { uid: 'm1', name: 'Ravi', role: 'devotee' });
  await put('users', 'm2', { uid: 'm2', name: 'Hari', role: 'devotee' });
  await put('trips', 't1', { title: 'Vrindavan', price: 5000, advanceAmount: 500, onlinePaymentEnabled: true });
  await put('trip_registrations', 'r1', { userId: 'm1', tripId: 't1', seats: 1, status: 'pending' });
});
after(async () => { await new Promise((resolve) => server.close(resolve)); await appDb.close(); await pool.end(); await dbh.drop(); });

const dues = async (uid) => ok(await call('getMyTripDues', {}, uid));

test('pays ₹2000 of a ₹5000 yatra with a ₹500 reservation: seat confirms and ₹3000 stays due', async () => {
  const bad = await call('createOrder', { tripRegistrationId: 'r1', amount: 300 }, 'm1');
  assert.notEqual(bad.status, 200);
  const order = ok(await call('createOrder', { tripRegistrationId: 'r1', amount: 2000 }, 'm1'));
  assert.equal(order.amount, 200000);
  const pid = paid(order, 'pay_AAAAAA1');
  assert.equal(ok(await call('verifyPayment', { orderId: order.id, paymentId: pid, signature: sign(order.id, pid) }, 'm1')).status, 'completed');
  const d = (await dues('m1')).items[0];
  assert.deepEqual([d.paid, d.due, d.state, d.minNext, d.maxNext], [2000, 3000, 'part', 500, 3000]);
  assert.equal((await appDb.collection('trip_registrations').doc('r1').get()).data().status, 'confirmed');
});

test('a repeat verify does not double count, and a forged signature or another member is refused', async () => {
  const order = ok(await call('createOrder', { tripRegistrationId: 'r1', amount: 1000 }, 'm1'));
  const pid = paid(order, 'pay_AAAAAA2');
  assert.notEqual((await call('verifyPayment', { orderId: order.id, paymentId: pid, signature: 'a'.repeat(64) }, 'm1')).status, 200);
  assert.notEqual((await call('verifyPayment', { orderId: order.id, paymentId: pid, signature: sign(order.id, pid) }, 'm2')).status, 200);
  const sig = sign(order.id, pid);
  ok(await call('verifyPayment', { orderId: order.id, paymentId: pid, signature: sig }, 'm1'));
  ok(await call('verifyPayment', { orderId: order.id, paymentId: pid, signature: sig }, 'm1'));
  assert.equal((await dues('m1')).items[0].paid, 3000);
});

test('a checkout that never reported back is settled by reconcile; an unpaid order is left alone', async () => {
  const lost = ok(await call('createOrder', { tripRegistrationId: 'r1', amount: 500 }, 'm1'));
  assert.deepEqual(ok(await call('reconcileTripPayments', { tripRegistrationId: 'r1' }, 'm1')).settled, 0);
  paid(lost, 'pay_AAAAAA3', 'authorized'); // paid in a UPI app, tab was closed
  assert.equal(ok(await call('reconcileTripPayments', { tripRegistrationId: 'r1' }, 'm1')).settled, 1);
  assert.equal((await dues('m1')).items[0].paid, 3500);
  assert.equal(ok(await call('reconcileTripPayments', { tripRegistrationId: 'r1' }, 'm1')).settled, 0);
  assert.notEqual((await call('reconcileTripPayments', { tripRegistrationId: 'r1' }, 'm2')).body.result?.settled, 1);
});

test('the amount cannot exceed the balance, and paying the balance settles the yatra', async () => {
  assert.notEqual((await call('createOrder', { tripRegistrationId: 'r1', amount: 1501 }, 'm1')).status, 200);
  const order = ok(await call('createOrder', { tripRegistrationId: 'r1', full: true }, 'm1'));
  assert.equal(order.amount, 150000);
  const pid = paid(order, 'pay_AAAAAA4');
  ok(await call('verifyPayment', { orderId: order.id, paymentId: pid, signature: sign(order.id, pid) }, 'm1'));
  const d = (await dues('m1')).items[0];
  assert.deepEqual([d.due, d.state], [0, 'paid']);
  assert.notEqual((await call('createOrder', { tripRegistrationId: 'r1', amount: 100 }, 'm1')).status, 200);
});

test('price categories: a student and a working member pay different totals, and only an admin can move a member', async () => {
  const put = (c, id, d) => appDb.collection(c).doc(id).set(d);
  await put('users', 'adm', { uid: 'adm', name: 'Admin', role: 'admin' });
  await put('users', 'm3', { uid: 'm3', name: 'Work', role: 'devotee' });
  await put('trips', 't2', { title: 'Tiered', price: 6500, advanceAmount: 1000, onlinePaymentEnabled: true,
    priceTiers: [{ id: 'student', label: 'Student', price: 6500 }, { id: 'working', label: 'Working professional', price: 11000 }] });
  await put('trip_registrations', 'rs', { userId: 'm2', tripId: 't2', seats: 1, status: 'pending', tier: 'student', amountDue: 6500 });
  await put('trip_registrations', 'rw', { userId: 'm3', tripId: 't2', seats: 2, status: 'pending', tier: 'working', amountDue: 22000 });
  const s = (await dues('m2')).items[0]; const w = (await dues('m3')).items[0];
  assert.deepEqual([s.total, s.due, s.tier], [6500, 6500, 'Student']);
  assert.deepEqual([w.total, w.reservation, w.due, w.tier], [22000, 2000, 22000, 'Working professional']);
  const order = ok(await call('createOrder', { tripRegistrationId: 'rw', full: true }, 'm3'));
  assert.equal(order.amount, 2200000);
  assert.notEqual((await call('setTripTier', { registrationId: 'rs', tier: 'working' }, 'm2')).status, 200);
  assert.notEqual((await call('setTripTier', { registrationId: 'rs', tier: 'bogus' }, 'adm')).status, 200);
  ok(await call('setTripTier', { registrationId: 'rs', tier: 'working' }, 'adm'));
  assert.equal((await dues('m2')).items[0].total, 11000);
  assert.equal((await appDb.collection('trip_registrations').doc('rs').get()).data().amountDue, 11000);
});
