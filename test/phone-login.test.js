'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { canWrite } = require('../src/db/policies');

test('only an admin can switch phone sign-in on for a profile', async () => {
  const w = (ctx, before, after) => canWrite(ctx, { collection: 'users', type: 'update', id: 'u1', before, after }, {});
  const before = { role: 'folks_head', name: 'G' };
  assert.equal(await w({ uid: 'adm', role: 'admin' }, before, { ...before, phoneLogin: true }), true);
  assert.equal(await w({ uid: 'u1', role: 'folks_head' }, before, { ...before, phoneLogin: true }), false);
  assert.equal(await w({ uid: 'u1', role: 'devotee' }, { role: 'devotee' }, { role: 'devotee', phoneLogin: true }), false);
});
