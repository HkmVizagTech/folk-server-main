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

// ---- a FOLK guide who runs several residencies
const multiGuide = { uid: 'g2', role: 'folks_head', managedResidencyIds: ['A', 'C'] };

test('a guide sees and manages every residency an admin gave them, and no other', () => {
  for (const id of ['A', 'C']) {
    assert.equal(canViewResidency(multiGuide, id), true, id);
    assert.equal(canManageResidency(multiGuide, id), true, id);
  }
  assert.equal(canViewResidency(multiGuide, 'B'), false);
  assert.equal(canManageResidency(multiGuide, 'B'), false);
  assert.equal(canManageResidency({ ...guide }, 'A'), false, 'a guide with none runs none');
  assert.equal(canManageResidency({ ...multiGuide, role: 'devotee' }, 'A'), false, 'only guides get the multi right');
  for (const col of ['class_sessions', 'class_attendance']) {
    assert.equal(canRead(multiGuide, col, 'x', { residencyId: 'C' }), true);
    assert.equal(canRead(multiGuide, col, 'x', { residencyId: 'B' }), false);
  }
  assert.equal(canRead(multiGuide, 'residencies', 'C', {}), true);
  assert.equal(canRead(multiGuide, 'residencies', 'B', {}), false);
});

test('a guide can add a FOLK member to a residency they run, but not to one they do not, and cannot hand out rights', async () => {
  const profile = { role: 'devotee', name: 'Ravi' };
  assert.equal(await write(multiGuide, 'users', 'create', 'm1', null, { ...profile, residencyId: 'C' }), true);
  assert.equal(await write(multiGuide, 'users', 'create', 'm1', null, { ...profile, residencyId: 'B' }), false);
  assert.equal(await write(multiGuide, 'users', 'create', 'm1', null, { ...profile, residencyId: 'C', residencyManage: true }), false);
  assert.equal(await write(multiGuide, 'users', 'create', 'm1', null, { ...profile, managedResidencyIds: ['C'] }), false);
  assert.equal(await write(multiGuide, 'users', 'update', 'ma', memberA, { ...memberA, residencyId: 'C' }), true, 'move between two they run');
  assert.equal(await write(multiGuide, 'users', 'update', 'mb', memberB, { ...memberB, residencyId: 'A' }), false, 'cannot take someone out of a residency they do not run');
  assert.equal(await write(multiGuide, 'users', 'update', 'ma', memberA, { ...memberA, residencyManage: true }), false);
  assert.equal(await write(multiGuide, 'users', 'update', 'g3', guide, { ...guide, managedResidencyIds: ['A'] }), false, 'only an admin gives a guide residencies');
  assert.equal(await write(admin, 'users', 'update', 'g3', guide, { ...guide, managedResidencyIds: ['A', 'B'] }), true);
});

test('an event for one residency is seen by its members, its guides and admins only', async () => {
  const ev = { audience: 'residency', residencyId: 'A', ownerId: 'g2' };
  assert.equal(canRead(memberA, 'events', 'e', ev), true);
  assert.equal(canRead(multiGuide, 'events', 'e', ev), true);
  assert.equal(canRead(admin, 'events', 'e', ev), true);
  assert.equal(canRead(memberB, 'events', 'e', ev), false);
  assert.equal(canRead(anon, 'events', 'e', ev), false);
  assert.equal(await write(multiGuide, 'events', 'create', 'e1', null, { ...ev }), true);
  assert.equal(await write(multiGuide, 'events', 'create', 'e1', null, { ...ev, residencyId: 'B' }), false, 'not one they do not run');
  assert.equal(await write(multiGuide, 'events', 'create', 'e1', null, { audience: 'residency', ownerId: 'g2' }), false, 'needs a residency');
  assert.equal(await write(admin, 'events', 'create', 'e1', null, { audience: 'residency', residencyId: 'B', ownerId: 'admin1' }), true);
});

test('a hostel belongs to a residency: devotees manage and see the stays of their own residencies only', async () => {
  const g = { uid: 'g', role: 'folks_head', managedResidencyIds: ['A'] };
  const own = { residencyId: 'A', name: 'Block' };
  const other = { residencyId: 'B', name: 'Block' };
  assert.equal(await write(admin, 'hostel_listings', 'create', 'h', null, other), true);
  assert.equal(await write(g, 'hostel_listings', 'create', 'h', null, own), true);
  assert.equal(await write(g, 'hostel_listings', 'create', 'h', null, other), false);
  assert.equal(await write(g, 'hostel_listings', 'create', 'h', null, { name: 'No residency' }), false);
  assert.equal(await write(g, 'hostel_listings', 'update', 'h', own, other), false);
  assert.equal(await write(memberA, 'hostel_listings', 'create', 'h', null, own), false);

  const stay = { userId: 'ma', residencyId: 'A', status: 'pending' };
  assert.equal(canRead(g, 'hostel_bookings', 'b', stay), true);
  assert.equal(canRead(g, 'hostel_bookings', 'b', { ...stay, residencyId: 'B' }), false);
  assert.equal(canRead(g, 'hostel_bookings', 'b', { userId: 'ma', status: 'pending' }), false);
  assert.equal(canRead(admin, 'hostel_bookings', 'b', { ...stay, residencyId: 'B' }), true);
  assert.equal(canRead(memberA, 'hostel_bookings', 'b', stay), true);
  assert.equal(canRead(memberB, 'hostel_bookings', 'b', stay), false);
  assert.equal(await write(g, 'hostel_bookings', 'update', 'b', stay, { ...stay, status: 'approved' }), true);
  assert.equal(await write(g, 'hostel_bookings', 'update', 'b', { ...stay, residencyId: 'B' }, { ...stay, residencyId: 'B', status: 'approved' }), false);
});

test('a stay request goes to the requesting member\'s own guide (and admin), who can approve it', async () => {
  const guide = { uid: 'gd', role: 'folks_head', managedResidencyIds: [] };
  const otherGuide = { uid: 'gx', role: 'folks_head', managedResidencyIds: [] };
  const member = { uid: 'mm', role: 'devotee', guideId: 'gd' };
  const req = { userId: 'mm', guideId: 'gd', guideName: 'Guide', residencyId: 'A', status: 'pending' };
  assert.equal(await write(member, 'hostel_bookings', 'create', 'b', null, req), true);
  assert.equal(await write(member, 'hostel_bookings', 'create', 'b', null, { ...req, guideId: 'gx' }), false, 'cannot choose another approver');
  assert.equal(canRead(guide, 'hostel_bookings', 'b', req), true);
  assert.equal(canRead(otherGuide, 'hostel_bookings', 'b', req), false);
  assert.equal(await write(guide, 'hostel_bookings', 'update', 'b', req, { ...req, status: 'approved' }), true);
  assert.equal(await write(otherGuide, 'hostel_bookings', 'update', 'b', req, { ...req, status: 'approved' }), false);
  assert.equal(await write(admin, 'hostel_bookings', 'update', 'b', req, { ...req, status: 'approved' }), true);
});

test('yatra registrations: an admin sees all, a devotee only the members they guide, a member only their own', () => {
  const g = { uid: 'g', role: 'folks_head' };
  const mine = { userId: 'm1', guideId: 'g', status: 'pending' };
  const theirs = { userId: 'm2', guideId: 'other', status: 'pending' };
  const unstamped = { userId: 'm3', status: 'pending' };
  assert.equal(canRead(admin, 'trip_registrations', 'r', theirs), true);
  assert.equal(canRead(g, 'trip_registrations', 'r', mine), true);
  assert.equal(canRead(g, 'trip_registrations', 'r', theirs), false);
  assert.equal(canRead(g, 'trip_registrations', 'r', unstamped), false);
  assert.equal(canRead({ uid: 'm1', role: 'devotee' }, 'trip_registrations', 'r', mine), true);
  assert.equal(canRead({ uid: 'm9', role: 'devotee' }, 'trip_registrations', 'r', mine), false);
});

test('a residency event notice reaches only that residency; public notices reach everyone', async () => {
  const forA = { type: 'new_event', title: 'Kirtan night', residencyId: 'A' };
  const pub = { type: 'new_event', title: 'Gita Jayanti' };
  assert.equal(canRead(memberA, 'notifications', 'n1', forA), true);
  assert.equal(canRead(memberB, 'notifications', 'n1', forA), false);
  assert.equal(canRead(loner, 'notifications', 'n1', forA), false);
  assert.equal(canRead(admin, 'notifications', 'n1', forA), true);
  assert.equal(canRead(memberB, 'notifications', 'n2', pub), true);
  const guideOfA = { uid: 'g', role: 'folks_head', managedResidencyIds: ['A'] };
  assert.equal(await write(guideOfA, 'notifications', 'create', 'n3', null, forA), true);
  assert.equal(await write(guideOfA, 'notifications', 'create', 'n4', null, { ...forA, residencyId: 'B' }), false);
  assert.equal(await write(admin, 'notifications', 'create', 'n5', null, { ...forA, residencyId: 'B' }), true);
  assert.equal(await write(memberA, 'notifications', 'create', 'n6', null, forA), false);
});
