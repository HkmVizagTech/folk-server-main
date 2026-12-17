'use strict';

/** A FOLK guide ("devotee" role in the portal) works only with their own FOLK members; the admin works with all. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { canWrite, canRead, guideOwnsMember, MEMBER_SCOPE } = require('../src/db/policies');

const g1 = { uid: 'g1', role: 'folks_head', managedResidencyIds: ['r1'] };
const adm = { uid: 'adm', role: 'admin' };
const mine = { role: 'devotee', guideId: 'g1' };
const inMyHome = { role: 'devotee', residencyId: 'r1' };
const other = { role: 'devotee', guideId: 'g2', residencyId: 'r2' };
const unguided = { role: 'devotee' };
const envOf = (docs) => ({ getBefore: async (p) => docs[p] || null, getAfter: async (p) => docs[p] || null });
const docs = { 'users/mine': mine, 'users/home': inMyHome, 'users/other': other, 'users/free': unguided };

test('who is a guide\'s own member', () => {
  assert.equal(guideOwnsMember(g1, mine), true);
  assert.equal(guideOwnsMember(g1, inMyHome), true);
  assert.equal(guideOwnsMember(g1, other), false);
  assert.equal(guideOwnsMember(g1, null), false);
});

test('a guide edits only their own members; they may take on a member with no guide, nothing more', async () => {
  const upd = (id, before, after, ctx = g1) => canWrite(ctx, { collection: 'users', id, type: 'update', before, after }, envOf(docs));
  assert.equal(await upd('mine', mine, { ...mine, occupation: 'Student' }), true);
  assert.equal(await upd('other', other, { ...other, occupation: 'Student' }), false);
  assert.equal(await upd('free', unguided, { ...unguided, occupation: 'Student' }), false);
  assert.equal(await upd('free', unguided, { ...unguided, guideId: 'g1', guideName: 'G', guidePhone: '1' }), true);   // claim
  assert.equal(await upd('free', unguided, { ...unguided, guideId: 'g9' }), false);                                   // not for someone else
  assert.equal(await upd('other', other, { ...other, guideId: 'g1' }), false);                                        // cannot take another guide's member
  assert.equal(await upd('other', other, { ...other, occupation: 'x' }, adm), true);
});

test('records about a member: a guide writes only for their own members; courses are the admin\'s', async () => {
  const w = (collection, userId, ctx = g1, type = 'create') => canWrite(ctx, { collection, id: 'x', type, before: type === 'create' ? null : { userId }, after: type === 'delete' ? null : { userId } }, envOf(docs));
  assert.equal(await w('attendance', 'mine'), true);
  assert.equal(await w('attendance', 'other'), false);
  assert.equal(await w('attendance', 'other', adm), true);
  assert.equal(await w('prasadam_logs', 'other'), false);
  assert.equal(await w('prasadam_logs', 'home'), true);
  assert.equal(await w('attendance', 'mine', { uid: 'm', role: 'devotee' }), false);
  assert.equal(await canWrite(g1, { collection: 'courses', id: 'c', type: 'create', before: null, after: { title: 'x' } }, envOf({})), false);
  assert.equal(await canWrite(adm, { collection: 'courses', id: 'c', type: 'create', before: null, after: { title: 'x' } }, envOf({})), true);
});

test('follow-up notes are read by the guide who wrote them and by the admin', () => {
  const n = { memberId: 'm', guideId: 'g1' };
  assert.equal(canRead(g1, 'followups', 'f', n), true);
  assert.equal(canRead({ uid: 'g2', role: 'folks_head' }, 'followups', 'f', n), false);
  assert.equal(canRead(adm, 'followups', 'f', n), true);
});

test('every record type about a member is in the guide scope', () => {
  for (const c of ['sadhana_logs', 'attendance', 'prasadam_logs', 'seva_registrations', 'registrations', 'accommodation_requests']) assert.equal(MEMBER_SCOPE[c], 'userId');
});
