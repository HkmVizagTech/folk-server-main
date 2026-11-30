'use strict';

/**
 * weekly_programs: the standing weekly timetable. Public to read, admin-only
 * to change, and a row must be something the public page can safely show.
 * Pure policy checks: no database needed.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { canList, canRead, canWrite } = require('../src/db/policies');

const admin = { uid: 'admin1', role: 'admin' };
const guide = { uid: 'guide1', role: 'folks_head' };
const member = { uid: 'member1', role: 'devotee' };
const anon = {};

const row = { title: 'Sunday Feast', day: 0, time: '17:30', endTime: '20:00', location: 'Temple hall', active: true };
const write = (ctx, type, after) => canWrite(ctx, { collection: 'weekly_programs', type, id: 'p1', before: null, after }, {});

test('anyone, signed in or not, can read the weekly schedule', () => {
  for (const ctx of [admin, guide, member, anon]) {
    assert.equal(canList(ctx, 'weekly_programs'), true);
    assert.equal(canRead(ctx, 'weekly_programs', 'p1', row), true);
  }
});

test('only an admin can create, update or delete a program', async () => {
  assert.equal(await write(admin, 'create', row), true);
  assert.equal(await write(admin, 'update', { ...row, title: 'Feast' }), true);
  assert.equal(await write(admin, 'delete', null), true);
  for (const ctx of [guide, member, anon]) {
    assert.equal(await write(ctx, 'create', row), false);
    assert.equal(await write(ctx, 'update', row), false);
    assert.equal(await write(ctx, 'delete', null), false);
  }
});

test('an admin cannot save a malformed program', async () => {
  const bad = [
    { ...row, title: '' },
    { ...row, title: 'x'.repeat(81) },
    { ...row, day: 7 },
    { ...row, day: -1 },
    { ...row, day: 1.5 },
    { ...row, day: '3' },
    { ...row, time: '9:30' },
    { ...row, time: '24:00' },
    { ...row, time: undefined },
    { ...row, endTime: '25:99' },
    { ...row, active: 'yes' },
    { ...row, description: 'x'.repeat(401) },
    { ...row, location: 'x'.repeat(121) },
    null,
  ];
  for (const after of bad) assert.equal(await write(admin, 'create', after), false, JSON.stringify(after));
});

test('optional fields may be left out', async () => {
  assert.equal(await write(admin, 'create', { title: 'Kirtan', day: 5, time: '18:30' }), true);
  assert.equal(await write(admin, 'create', { title: 'Kirtan', day: 5, time: '06:00', endTime: '', location: '', host: '' }), true);
});
