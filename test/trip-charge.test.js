'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { nextTripCharge } = require('../src/services/payment.service');

const trip = { price: 14500, advance: 1000, seats: 2 };

test('first online payment is the reservation amount per seat', () => {
  assert.deepEqual(nextTripCharge({ ...trip, paid: 0 }), { amount: 2000, kind: 'reservation', total: 29000, due: 29000, paid: 0 });
});

test('once the reservation is paid, the next charge is the whole balance', () => {
  const c = nextTripCharge({ ...trip, paid: 2000 });
  assert.equal(c.amount, 27000);
  assert.equal(c.kind, 'balance');
});

test('cash already received counts toward the reservation and the balance', () => {
  assert.equal(nextTripCharge({ ...trip, paid: 500 }).amount, 1500);      // tops the reservation up
  assert.equal(nextTripCharge({ ...trip, paid: 10000 }).amount, 19000);   // reservation covered: pay the rest
});

test('paying in full is always possible while a balance remains', () => {
  assert.equal(nextTripCharge({ ...trip, paid: 0, full: true }).amount, 29000);
  assert.equal(nextTripCharge({ ...trip, paid: 2000, full: true }).amount, 27000);
});

test('no reservation set: the whole fee is the first charge', () => {
  const c = nextTripCharge({ price: 5200, advance: 0, seats: 1, paid: 0 });
  assert.equal(c.amount, 5200);
  assert.equal(c.kind, 'full');
});

test('a reservation can never exceed the fee, and a settled registration owes nothing', () => {
  assert.equal(nextTripCharge({ price: 800, advance: 1000, seats: 1, paid: 0 }).amount, 800);
  assert.equal(nextTripCharge({ ...trip, paid: 29000 }).amount, 0);
  assert.equal(nextTripCharge({ ...trip, paid: 40000 }).kind, 'none');
  assert.equal(nextTripCharge({ price: 0, advance: 0, seats: 2, paid: 0 }).amount, 0);
});

test('a member can pay any amount from the reservation up to the balance', () => {
  const t = { price: 5000, advance: 500, seats: 1 };
  const c = nextTripCharge({ ...t, paid: 0, amount: 2000 });
  assert.equal(c.amount, 2000);
  assert.equal(c.kind, 'reservation');
  assert.equal(nextTripCharge({ ...t, paid: 0, amount: 5000 }).kind, 'full');
  assert.throws(() => nextTripCharge({ ...t, paid: 0, amount: 300 }), /least you can pay now is ₹500/);
  assert.throws(() => nextTripCharge({ ...t, paid: 0, amount: 5001 }), /only owe/);
  assert.throws(() => nextTripCharge({ ...t, paid: 0, amount: 10.5 }), /whole rupee/);
  assert.throws(() => nextTripCharge({ ...t, paid: 0, amount: -5 }), /whole rupee/);
});

test('every payment is at least the reservation (or the whole rest if that is smaller) and at most the balance', () => {
  const t = { price: 5000, advance: 500, seats: 1 };
  assert.equal(nextTripCharge({ ...t, paid: 2000, amount: 500 }).kind, 'part');
  assert.equal(nextTripCharge({ ...t, paid: 2000, amount: 3000 }).kind, 'balance');
  assert.throws(() => nextTripCharge({ ...t, paid: 2000, amount: 499 }), /least you can pay now is ₹500/);
  assert.throws(() => nextTripCharge({ ...t, paid: 2000, amount: 3001 }), /only owe/);
  assert.equal(nextTripCharge({ ...t, paid: 4800, amount: 200 }).amount, 200); // the last bit below the reservation
  assert.throws(() => nextTripCharge({ ...t, paid: 4800, amount: 100 }), /least/);
  assert.equal(nextTripCharge({ ...t, paid: 500 }).amount, 4500); // no amount keeps the old behaviour
});
