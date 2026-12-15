'use strict';

/** Residency data scoping and the admin-only fields on users. Pure policy checks: no database. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { canList, canRead, canWrite, canViewResidency, canManageResidency } = require('../src/db/policies');

const admin = { uid: 'admin1', role: 'admin' };
const guide = { uid: 'guide1', role: 'folks_head' };
const preacherA = { uid: 'pa', role: 'devotee', residencyId: 'A', residencyManage: true };
const memberA = { uid: 'ma', role: 'devotee', residencyId: 'A' };
const memberB = { uid: 'mb', role: 'devotee', residencyId: 'B' };
const loner = { uid: 'lo', role: 'devotee' };
const anon = {};
const env = { getBefore: async () => null, getAfter: async () => null };
const write = (ctx, collection, type, id, before, after) => canWrite(ctx, { collection, type, id, before, after }, env);

test('residency, its classes and its attendance are visible to that residency only (admin sees all)', () => {
  const session = { residencyId: 'A', date: '2026-08-16' };
  const seen = (ctx, col, id, data) => canRead(ctx, col, id, data);
  for (const col of ['class_sessions', 'class_attendance']) {
    assert.equal(canList(anon, col), false);
    assert.equal(canList(memberA, col), true);
    assert.equal(seen(admin, col, 'x', session), true);
    assert.equal(seen(memberA, col, 'x', session), true);
    assert.equal(seen(preacherA, col, 'x', session), true);
    assert.equal(seen(memberB, col, 'x', session), false);
    assert.equal(seen(loner, col, 'x', session), false);
    assert.equal(seen(anon, col, 'x', session), false);
  }
  assert.equal(seen(memberA, 'residencies', 'A', {}), true);
  assert.equal(seen(memberA, 'residencies', 'B', {}), false);
  assert.equal(seen(admin, 'residencies', 'B', {}), true);
  assert.equal(seen(loner, 'residencies', 'A', {}), false);
  assert.equal(seen(anon, 'residencies', 'A', {}), false);
});

test('the browser can never write residencies, sessions or attendance, not even an admin: the server does', async () => {
  for (const col of ['residencies', 'class_sessions', 'class_attendance']) {
    for (const ctx of [admin, guide, preacherA, memberA, anon]) {
      for (const type of ['create', 'update', 'delete']) {
        assert.equal(await write(ctx, col, type, 'x', { residencyId: 'A' }, { residencyId: 'A' }), false, `${col} ${type} by ${ctx.role || 'anon'}`);
      }
    }
  }
});

test('only an admin can assign a residency or grant the schedule right', async () => {
  const profile = { role: 'devotee', name: 'Ravi' };
  for (const field of [{ residencyId: 'B' }, { residencyManage: true }]) {
    const after = { ...memberA, ...field };
    assert.equal(await write(admin, 'users', 'update', 'ma', memberA, after), true, 'admin');
    assert.equal(await write(guide, 'users', 'update', 'ma', memberA, after), false, 'a FOLK guide cannot move a member');
    assert.equal(await write(memberA, 'users', 'update', 'ma', memberA, after), false, 'a member cannot change their own');
    assert.equal(await write(preacherA, 'users', 'update', 'mb', memberB, { ...memberB, ...field }), false, 'a managing preacher cannot move anyone');
    assert.equal(await write(guide, 'users', 'create', 'manual_1', null, { ...profile, ...field }), false, 'nor create someone already assigned');
  }
  assert.equal(await write(guide, 'users', 'create', 'manual_1', null, profile), true, 'creating a plain profile still works');
  assert.equal(await write(admin, 'users', 'create', 'manual_2', null, { ...profile, residencyId: 'A' }), true);
  // A self-created profile cannot claim a residency either.
  assert.equal(await write(loner, 'users', 'create', 'lo', null, { role: 'devotee', residencyId: 'A' }), false);
  // Editing the new student fields is ordinary profile editing.
  assert.equal(await write(memberA, 'users', 'update', 'ma', memberA, { ...memberA, college: 'GITAM', studyYear: '2nd' }), true);
});

test('canViewResidency / canManageResidency', () => {
  assert.equal(canViewResidency(admin, 'B'), true);
  assert.equal(canViewResidency(memberA, 'A'), true);
  assert.equal(canViewResidency(memberA, 'B'), false);
  assert.equal(canViewResidency(loner, 'A'), false);
  assert.equal(canViewResidency(null, 'A'), false);
  assert.equal(canManageResidency(admin, 'B'), true);
  assert.equal(canManageResidency(preacherA, 'A'), true);
  assert.equal(canManageResidency(preacherA, 'B'), false);
  assert.equal(canManageResidency(memberA, 'A'), false, 'no manage right');
  assert.equal(canManageResidency({ role: 'devotee', residencyManage: true }, 'A'), false, 'right without a residency');
  assert.equal(canManageResidency({ ...preacherA, residencyManage: 'true' }, 'A'), false, 'must be literally true');
  assert.equal(canManageResidency(preacherA, ''), false);
});
