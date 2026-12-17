'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { canRead } = require('../src/db/policies');

const admin = { uid: 'admin1', role: 'admin' };
const guide = { uid: 'guide1', role: 'folks_head' };
const member = { uid: 'member1', role: 'devotee' };

test('a website contact message notice is visible to staff only', () => {
  const notice = { type: 'new_contact_message', title: 'New message from the website', message: 'Ravi (General question): hello' };
  assert.equal(canRead(admin, 'notifications', 'n1', notice), true);
  assert.equal(canRead(guide, 'notifications', 'n1', notice), true);
  assert.equal(canRead(member, 'notifications', 'n1', notice), false);
});

test('ordinary notices stay visible to every signed-in member', () => {
  const notice = { type: 'new_event', title: 'New event: Satsang' };
  assert.equal(canRead(member, 'notifications', 'n2', notice), true);
});
