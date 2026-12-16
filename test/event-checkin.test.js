'use strict';

/** When a residency event takes attendance through the residency QR. Pure window logic: no database. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { eventWindow, isOn } = require('../src/services/eventCheckin');

const TZ = 'Asia/Kolkata';
// 18:30 IST on 2026-12-20 is 13:00 UTC.
const ev = { dateISO: new Date('2026-12-20T13:00:00Z') };

test('an event takes attendance from two hours before it starts to the end of its local day', () => {
  const w = eventWindow(ev, TZ);
  assert.equal(w.opensAt.toISOString(), '2026-12-20T11:00:00.000Z');
  assert.equal(w.closesAt.toISOString(), '2026-12-20T18:30:00.000Z', 'midnight IST');
  assert.equal(isOn(w, new Date('2026-12-20T10:59:00Z')), false, 'too early');
  assert.equal(isOn(w, new Date('2026-12-20T11:00:00Z')), true);
  assert.equal(isOn(w, new Date('2026-12-20T17:00:00Z')), true, 'late evening, after it started');
  assert.equal(isOn(w, new Date('2026-12-20T18:30:00Z')), false, 'the next day');
});

test('an event the day after a class has its own window, so it takes attendance when no class is on', () => {
  const classDay = eventWindow({ dateISO: new Date('2026-12-19T13:00:00Z') }, TZ);
  const eventDay = eventWindow(ev, TZ);
  const now = new Date('2026-12-20T12:00:00Z');
  assert.equal(isOn(classDay, now), false);
  assert.equal(isOn(eventDay, now), true);
});

test('an event without a usable date never opens', () => {
  assert.equal(eventWindow({}, TZ), null);
  assert.equal(eventWindow({ dateISO: 'nonsense' }, TZ), null);
  assert.equal(isOn(null, new Date()), false);
});
