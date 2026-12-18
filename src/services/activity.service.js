'use strict';

const { db } = require('../config/firebase');
const { HttpsError } = require('../utils/errors');

const MIN = 60 * 1000;
const ONLINE_MS = 6 * MIN; // the app pings every few minutes while open
const WRITE_GAP_MS = 90 * 1000; // never write more often than this per member

/**
 * A signed-in member's app or website is open. Keeps `lastSeenAt` fresh and, once per browser session, counts a
 * login (`lastLoginAt`, `loginCount`). Cheap on purpose: a throttled write, never more than one per 90 seconds.
 */
const recordActivity = async (uid, { newSession } = {}, { now = new Date() } = {}) => {
  if (!uid) throw new HttpsError('unauthenticated', 'Please login first');
  const ref = db.collection('users').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) return { ok: false };
  const u = snap.data();
  const last = u.lastSeenAt ? Date.parse(String(u.lastSeenAt)) : 0;
  if (!newSession && now.getTime() - last < WRITE_GAP_MS) return { ok: true, skipped: true };
  const iso = now.toISOString();
  const patch = { lastSeenAt: iso };
  if (newSession || !u.lastLoginAt) { patch.lastLoginAt = iso; patch.loginCount = (Number(u.loginCount) || 0) + 1; }
  await ref.update(patch);
  return { ok: true };
};

const statusOf = (u, nowMs) => {
  const seen = u.lastSeenAt ? Date.parse(String(u.lastSeenAt)) : 0;
  if (!seen) return 'never';
  if (nowMs - seen <= ONLINE_MS) return 'online';
  const day = (ms) => new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10); // IST calendar day
  if (day(seen) === day(nowMs)) return 'today';
  if (nowMs - seen <= 7 * 86400000) return 'week';
  return 'earlier';
};

/** Admin: every member with when they last logged in / used the app. */
const getMemberActivity = async (uid, { now = new Date() } = {}) => {
  if (!uid) throw new HttpsError('unauthenticated', 'Please login first');
  const me = await db.collection('users').doc(uid).get();
  if (!me.exists || me.data().role !== 'admin') throw new HttpsError('permission-denied', 'Only an admin can see this');
  const nowMs = now.getTime();
  const snap = await db.collection('users').get();
  const rows = snap.docs.map((d) => {
    const u = d.data();
    return {
      id: d.id, name: u.name || u.fullName || u.displayName || 'Member', phone: u.phone || '', role: u.role || 'devotee',
      guideName: u.guideName || '', lastSeenAt: u.lastSeenAt ? String(u.lastSeenAt) : '', lastLoginAt: u.lastLoginAt ? String(u.lastLoginAt) : '', loginCount: Number(u.loginCount) || 0,
      status: statusOf(u, nowMs),
    };
  });
  rows.sort((a, b) => String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')) || a.name.localeCompare(b.name));
  const count = (f) => rows.filter(f).length;
  return {
    summary: {
      total: rows.length,
      online: count((r) => r.status === 'online'),
      today: count((r) => r.status === 'online' || r.status === 'today'),
      week: count((r) => ['online', 'today', 'week'].includes(r.status)),
      never: count((r) => r.status === 'never'),
    },
    rows,
  };
};

module.exports = { recordActivity, getMemberActivity };
