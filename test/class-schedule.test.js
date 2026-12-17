'use strict';

/** The pure "which class does this scan belong to" logic. No database. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveCheckin, STATES, zonedInstant, partsOf, addDays, classesOn } = require('../src/services/classSchedule');

const residency = { id: 'r1', name: 'Vizag Centre', timezone: 'Asia/Kolkata' };
// Sunday 17:30-20:00 IST class.
const sunday = { id: 'p1', kind: 'class', residencyId: 'r1', day: 0, time: '17:30', endTime: '20:00', title: 'Sunday class', active: true };
const ist = (date, hhmm) => zonedInstant(date, hhmm, 'Asia/Kolkata');
const SUN = '2026-08-16'; // a Sunday
const at = (date, hhmm, extra = {}) => resolveCheckin({ residency, programs: [sunday], sessions: [], now: ist(date, hhmm), ...extra });

test('date helpers: weekday, add days and IST wall clock', () => {
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(partsOf(ist(SUN, '17:30'), 'Asia/Kolkata').weekday, 0);
  assert.equal(ist(SUN, '17:30').toISOString(), '2026-08-16T12:00:00.000Z');
});

test('class day, inside the window: open, and the rule class has no row yet', () => {
  const r = at(SUN, '17:00');
  assert.equal(r.state, STATES.OPEN);
  assert.equal(r.session.date, SUN);
  assert.equal(r.session.persisted, false);
  assert.equal(r.session.id, `r1_${SUN}_p1`);
  assert.equal(at(SUN, '16:30').state, STATES.OPEN, 'opens exactly 60 minutes before');
  assert.equal(at(SUN, '20:00').state, STATES.OPEN, 'with an end time, it closes when the class ends');
});

test('class day, before and after the window', () => {
  const early = at(SUN, '16:29');
  assert.equal(early.state, STATES.NOT_OPEN_YET);
  assert.equal(early.opensAt, ist(SUN, '16:30').toISOString());
  const late = at(SUN, '20:01');
  assert.equal(late.state, STATES.CLOSED);
  assert.equal(late.nextClass.date, '2026-08-23', 'next class is the following Sunday');
});

test('not a class day: says when the next class is', () => {
  const r = at('2026-08-18', '17:30'); // Tuesday
  assert.equal(r.state, STATES.NO_CLASS_TODAY);
  assert.equal(r.nextClass.date, '2026-08-23');
  assert.equal(r.nextClass.startsAt, ist('2026-08-23', '17:30').toISOString());
});

test('the weekday comes from the residency timezone, not UTC', () => {
  // 23:30 Saturday IST is 18:00 Saturday UTC; 00:30 Sunday IST is 19:00 Saturday UTC. Neither is class time anyway.
  assert.equal(at('2026-08-15', '23:30').state, STATES.NO_CLASS_TODAY);
  // A class at 00:30 IST on Sunday = Saturday 19:00 UTC: still "Sunday" for the residency.
  const early = { ...sunday, time: '00:30', endTime: '02:00' };
  const r = resolveCheckin({ residency, programs: [early], sessions: [], now: new Date('2026-08-15T19:00:00.000Z') });
  assert.equal(r.state, STATES.OPEN);
  assert.equal(r.session.date, SUN);
});

test('a late class still accepts a scan just after midnight', () => {
  const night = { ...sunday, time: '23:30', endTime: '' };
  const r = resolveCheckin({ residency, programs: [night], sessions: [], now: ist('2026-08-17', '00:10') });
  assert.equal(r.state, STATES.OPEN);
  assert.equal(r.session.date, SUN, 'it is still Sunday night\'s class');
});

test('a cancelled class: the note is shown, the QR does not open', () => {
  const sessions = [{ id: `r1_${SUN}_p1`, residencyId: 'r1', date: SUN, slot: 'p1', programId: 'p1', status: 'cancelled', note: 'Ekadashi festival', startsAt: ist(SUN, '17:30').toISOString() }];
  const r = at(SUN, '17:30', { sessions });
  assert.equal(r.state, STATES.CANCELLED);
  assert.equal(r.note, 'Ekadashi festival');
  assert.equal(r.nextClass.date, '2026-08-23');
});

test('a moved class: the old date is closed to scans, the new date opens', () => {
  const sessions = [
    { residencyId: 'r1', date: SUN, slot: 'p1', programId: 'p1', status: 'rescheduled', note: 'Moved to Monday', startsAt: ist(SUN, '17:30').toISOString() },
    { residencyId: 'r1', date: '2026-08-17', slot: 'extra-1800', programId: null, status: 'scheduled', origin: 'admin', startsAt: ist('2026-08-17', '18:00').toISOString() },
  ];
  const sun = at(SUN, '17:30', { sessions });
  assert.equal(sun.state, STATES.CANCELLED);
  assert.equal(sun.note, 'Moved to Monday');
  assert.equal(sun.nextClass.date, '2026-08-17');
  const mon = at('2026-08-17', '18:00', { sessions });
  assert.equal(mon.state, STATES.OPEN);
  assert.equal(mon.session.origin, 'admin');
});

test('an extra class on a non-class day opens, and two classes on one day pick the one in its window', () => {
  const extra = { residencyId: 'r1', date: '2026-08-18', slot: 'extra-1000', status: 'scheduled', origin: 'admin', startsAt: ist('2026-08-18', '10:00').toISOString() };
  assert.equal(at('2026-08-18', '10:00', { sessions: [extra] }).state, STATES.OPEN);
  const morning = { ...sunday, id: 'p2', time: '08:00', endTime: '09:30' };
  const both = (hhmm) => resolveCheckin({ residency, programs: [sunday, morning], sessions: [], now: ist(SUN, hhmm) });
  assert.equal(both('08:10').session.slot, 'p2');
  assert.equal(both('17:40').session.slot, 'p1');
  assert.equal(both('12:00').state, STATES.NOT_OPEN_YET, 'between the two: the evening class is next');
  assert.equal(both('12:00').session.slot, 'p1');
});

test('admin changes to the weekly rule take effect on the next scan', () => {
  const moved = { ...sunday, day: 6 }; // Saturday now
  const sat = '2026-08-15';
  assert.equal(resolveCheckin({ residency, programs: [moved], sessions: [], now: ist(SUN, '17:30') }).state, STATES.NO_CLASS_TODAY);
  assert.equal(resolveCheckin({ residency, programs: [moved], sessions: [], now: ist(sat, '17:30') }).state, STATES.OPEN);
  const inactive = resolveCheckin({ residency, programs: [{ ...sunday, active: false }], sessions: [], now: ist(SUN, '17:30') });
  assert.equal(inactive.state, STATES.NO_CLASS_TODAY);
  assert.equal(inactive.nextClass, null);
});

test('only this residency\'s class rules count, and only kind class', () => {
  const other = { ...sunday, id: 'p9', residencyId: 'r2' };
  const general = { id: 'p8', day: 0, time: '17:30', title: 'Public feast' }; // no kind, no residency
  assert.equal(resolveCheckin({ residency, programs: [other, general], sessions: [], now: ist(SUN, '17:30') }).state, STATES.NO_CLASS_TODAY);
});

test('window settings per residency', () => {
  const tight = { ...residency, checkinOpensMin: 15, checkinClosesMin: 30 };
  const go = (hhmm) => resolveCheckin({ residency: tight, programs: [sunday], sessions: [], now: ist(SUN, hhmm) }).state;
  assert.equal(go('17:14'), STATES.NOT_OPEN_YET);
  assert.equal(go('17:15'), STATES.OPEN);
  assert.equal(go('18:01'), STATES.CLOSED);
});

test('unknown, paused, and a bad timezone', () => {
  assert.equal(resolveCheckin({ residency: null }).state, STATES.NOT_FOUND);
  assert.equal(resolveCheckin({ residency: { ...residency, active: false }, programs: [sunday], sessions: [], now: ist(SUN, '17:30') }).state, STATES.PAUSED);
  const bad = resolveCheckin({ residency: { ...residency, timezone: 'Not/AZone' }, programs: [sunday], sessions: [], now: ist(SUN, '17:30') });
  assert.equal(bad.state, STATES.OPEN, 'falls back to Asia/Kolkata');
});

test('a malformed rule or session never throws', () => {
  const junk = [null, { kind: 'class', residencyId: 'r1', day: 9, time: '17:30' }, { kind: 'class', residencyId: 'r1', day: 0, time: 'soon', id: 'x' }];
  const sessions = [null, { residencyId: 'r1', date: SUN, slot: 's', startsAt: 'garbage' }];
  assert.equal(resolveCheckin({ residency, programs: junk, sessions, now: ist(SUN, '17:30') }).state, STATES.NO_CLASS_TODAY);
});

test('daylight saving zone: a class stays at its local time year-round', () => {
  const ny = { id: 'r1', name: 'NY', timezone: 'America/New_York' };
  const rule = { ...sunday, time: '10:00', endTime: '11:00' };
  const winter = zonedInstant('2026-01-04', '10:00', 'America/New_York').toISOString();
  const summer = zonedInstant('2026-07-05', '10:00', 'America/New_York').toISOString();
  assert.equal(winter, '2026-01-04T15:00:00.000Z');
  assert.equal(summer, '2026-07-05T14:00:00.000Z');
  assert.equal(resolveCheckin({ residency: ny, programs: [rule], sessions: [], now: new Date(summer) }).state, STATES.OPEN);
});

test('a row born from a weekly rule follows that rule when its day or time changes', () => {
  // Today's rule class was cancelled then restored, so a row exists for it.
  const row = { id: `r1_${SUN}_p1`, residencyId: 'r1', date: SUN, slot: 'p1', programId: 'p1', status: 'scheduled', startsAt: ist(SUN, '17:30').toISOString() };
  const run = (rule, hhmm) => resolveCheckin({ residency, programs: [rule], sessions: [row], now: ist(SUN, hhmm) });
  assert.equal(run(sunday, '17:30').state, STATES.OPEN);
  // Rule moved to Wednesday: the old Sunday row must not keep the QR open.
  assert.equal(run({ ...sunday, day: 3 }, '17:30').state, STATES.NO_CLASS_TODAY);
  // Rule deleted: same.
  assert.equal(resolveCheckin({ residency, programs: [], sessions: [row], now: ist(SUN, '17:30') }).state, STATES.NO_CLASS_TODAY);
  // Only the time changed: the new time applies.
  assert.equal(run({ ...sunday, time: '09:00', endTime: '10:00' }, '17:30').state, STATES.CLOSED);
  assert.equal(run({ ...sunday, time: '09:00', endTime: '10:00' }, '08:30').state, STATES.OPEN);
  // A one-off extra class (no rule) is untouched by rule changes.
  const extra = { ...row, id: `r1_${SUN}_extra-1800`, slot: 'extra-1800', programId: null, startsAt: ist(SUN, '18:00').toISOString() };
  assert.equal(resolveCheckin({ residency, programs: [], sessions: [extra], now: ist(SUN, '18:00') }).state, STATES.OPEN);
});

test('looking back keeps past classes even after the weekly day was moved or deleted', () => {
  const row = { id: `r1_${SUN}_p1`, residencyId: 'r1', date: SUN, slot: 'p1', programId: 'p1', status: 'scheduled', startsAt: ist(SUN, '17:30').toISOString() };
  const ctx = (rules, history) => ({ rules, sessions: [row], residencyId: 'r1', tz: 'Asia/Kolkata', history });
  assert.equal(classesOn(SUN, ctx([{ ...sunday, day: 3 }], false)).length, 0, 'forward-looking: stale');
  assert.equal(classesOn(SUN, ctx([{ ...sunday, day: 3 }], true)).length, 1, 'history: the class that happened is still listed');
  assert.equal(classesOn(SUN, ctx([], true)).length, 1, 'history after the rule is deleted');
});

test('no end time: check-in stays open that night and stops at 1:00 AM; an explicit closing time still wins', () => {
  const open = { ...sunday, endTime: '' };
  const run = (date, hhmm, res = residency) => resolveCheckin({ residency: res, programs: [open], sessions: [], now: ist(date, hhmm) });
  assert.equal(run(SUN, '21:30').state, STATES.OPEN, 'long after the old 2-hour limit');
  assert.equal(run(SUN, '23:59').state, STATES.OPEN);
  const after = run('2026-08-17', '00:45');
  assert.equal(after.state, STATES.OPEN, 'still the same night');
  assert.equal(after.session.date, SUN);
  assert.notEqual(run('2026-08-17', '01:01').state, STATES.OPEN, 'closed after 1 AM');
  assert.equal(run(SUN, '19:31', { ...residency, checkinClosesMin: 120 }).state, STATES.CLOSED, 'a residency closing time still applies');
});
