'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { canRead } = require('../src/db/policies');

const admin = { uid: 'admin1', role: 'admin' };
const guide = { uid: 'guide1', role: 'folks_head' };
const member = { uid: 'member1', role: 'devotee' };

test('a website contact message notice is visible to the admin only', () => {
  const notice = { type: 'new_contact_message', title: 'New message from the website', message: 'Ravi (General question): hello' };
  assert.equal(canRead(admin, 'notifications', 'n1', notice), true);
  assert.equal(canRead(guide, 'notifications', 'n1', notice), false);
  assert.equal(canRead(member, 'notifications', 'n1', notice), false);
});

test('ordinary notices stay visible to every signed-in member', () => {
  const notice = { type: 'new_event', title: 'New event: Satsang' };
  assert.equal(canRead(member, 'notifications', 'n2', notice), true);
});

test('a member may announce their own hostel booking to the team, nothing else', async () => {
  const { canWrite } = require('../src/db/policies');
  const w = (ctx, after) => canWrite(ctx, { collection: 'notifications', type: 'create', id: 'n3', before: null, after }, {});
  const ok = { type: 'new_hostel_booking', title: 'New Hostel Booking Request', createdBy: 'member1' };
  assert.equal(await w(member, ok), true);
  assert.equal(await w(member, { ...ok, createdBy: 'someone-else' }), false);
  assert.equal(await w(member, { ...ok, residencyId: 'r1' }), false);
  assert.equal(await w(member, { type: 'new_event', title: 'Free money', createdBy: 'member1' }), false);
  assert.equal(await w(member, ok) && canRead(member, 'notifications', 'n3', ok), false);
});
