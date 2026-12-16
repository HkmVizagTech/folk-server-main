'use strict';

/**
 * site_content: the public website's editable sections (programs, gallery, residency page).
 * Anyone can read; only the super admin can write, and only well-formed content.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { canList, canRead, canWrite } = require('../src/db/policies');

const admin = { uid: 'admin1', role: 'admin' };
const guide = { uid: 'guide1', role: 'folks_head' };
const member = { uid: 'member1', role: 'devotee' };
const anon = {};

const programs = { items: [{ title: 'Youth Programs', meta: 'Weekly', description: 'Sessions.', image: 'https://cdn.example.com/a.jpg', active: true }] };
const write = (ctx, id, type, after) => canWrite(ctx, { collection: 'site_content', type, id, before: null, after }, {});

test('everyone can read website content', () => {
  for (const ctx of [admin, guide, member, anon]) {
    assert.equal(canList(ctx, 'site_content'), true);
    assert.equal(canRead(ctx, 'site_content', 'programs', programs), true);
  }
});

test('only the super admin can change website content', async () => {
  assert.equal(await write(admin, 'programs', 'create', programs), true);
  assert.equal(await write(admin, 'gallery', 'update', { items: [{ title: 'Seva', caption: 'Kitchen' }] }), true);
  assert.equal(await write(admin, 'residency', 'update', { headline: 'Stay close', cards: [{ title: 'Location' }] }), true);
  assert.equal(await write(admin, 'yatras', 'update', { headline: 'Upcoming yatras', stepsTitle: 'How it works', items: [{ title: 'Choose a yatra', description: 'Browse.' }], ctaLabel: 'Plan with us' }), true);
  assert.equal(await write(admin, 'yatras', 'update', { ctaTitle: 'x'.repeat(121) }), false);
  assert.equal(await write(admin, 'programs', 'delete', null), true);
  for (const ctx of [guide, member, anon]) {
    assert.equal(await write(ctx, 'programs', 'update', programs), false);
    assert.equal(await write(ctx, 'programs', 'delete', null), false);
  }
});

test('malformed content and unknown sections are refused', async () => {
  const bad = [
    ['programs', { items: [{ title: '' }] }],
    ['programs', { items: [{ title: 'x'.repeat(81) }] }],
    ['programs', { items: Array.from({ length: 31 }, () => ({ title: 'a' })) }],
    ['programs', { items: [{ title: 'ok', image: 'javascript:alert(1)' }] }],
    ['programs', { items: [{ title: 'ok', image: 'https://x.com/a b.jpg' }] }],
    ['programs', { items: 'nope' }],
    ['gallery', { items: [{ title: 'ok', active: 'yes' }] }],
    ['residency', { headline: 'x'.repeat(101) }],
    ['residency', { photo: 'data:image/png;base64,AAAA' }],
    ['unknown', { items: [] }],
  ];
  for (const [id, doc] of bad) assert.equal(await write(admin, id, 'update', doc), false, JSON.stringify([id, doc]).slice(0, 80));
});
