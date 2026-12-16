'use strict';

/**
 * FOLK class sessions: resolve a scan to today's class, and the schedule changes an admin (or a residency's
 * preacher with the manage right) makes. The decision logic is in classSchedule.js; this file reads and writes.
 *
 * Authorisation is checked here, from the caller's own users row, never from request data: a caller names a
 * residency, and canManageResidency() compares it with the residency the database says they belong to.
 */
const crypto = require('crypto');
const { db, admin } = require('../config/firebase');
const { HttpsError } = require('../utils/errors');
const { canManageResidency } = require('../db/policies');
const {
  resolveCheckin, classesOn, classRules, partsOf, addDays, zonedInstant, safeTz, DATE_RE, TIME_RE,
} = require('./classSchedule');

const ts = () => admin.firestore.FieldValue.serverTimestamp();
const isAlreadyExists = (e) => e && (e.code === 6 || e.code === 'already-exists');
const SLUG_ALPHABET = 'abcdefghjkmnpqrstvwxyz23456789'; // no look-alikes (0/o, 1/l/i)

/** A new unguessable-ish residency slug, e.g. "vzg-k7m2qx". It is the only thing printed in the QR. */
const generateSlug = (prefix = 'vzg') => {
  const bytes = crypto.randomBytes(6);
  return `${prefix}-${[...bytes].map((b) => SLUG_ALPHABET[b % SLUG_ALPHABET.length]).join('')}`;
};

const plainId = (snap) => ({ id: snap.id, ...snap.data() });

const findResidencyBySlug = async (slug) => {
  if (typeof slug !== 'string' || !/^[a-z0-9-]{4,40}$/.test(slug)) return null;
  const snap = await db.collection('residencies').where('slug', '==', slug).limit(1).get();
  return snap.empty ? null : plainId(snap.docs[0]);
};

/** A residency whose QR address was replaced (break-glass rotation) keeps its old address as an alias. */
const findResidencyByAlias = async (slug) => {
  if (typeof slug !== 'string' || !/^[a-z0-9-]{4,40}$/.test(slug)) return null;
  const snap = await db.collection('residencies').where('slugAliases', 'array-contains', slug).limit(1).get();
  return snap.empty ? null : plainId(snap.docs[0]);
};

const loadResidency = async (residencyId) => {
  if (typeof residencyId !== 'string' || !residencyId || residencyId.includes('/')) return null;
  const snap = await db.collection('residencies').doc(residencyId).get();
  return snap.exists ? plainId(snap) : null;
};

const loadPrograms = async (residencyId) => {
  const snap = await db.collection('weekly_programs').where('residencyId', '==', residencyId).get();
  return snap.docs.map(plainId);
};

/** Session rows from `fromDate` on (the resolver looks at most a few weeks ahead, so this stays small). */
const loadSessions = async (residencyId, fromDate) => {
  const snap = await db.collection('class_sessions').where('residencyId', '==', residencyId).where('date', '>=', fromDate).get();
  return snap.docs.map(plainId);
};

const createSessionDoc = async (residencyId, cls, extra = {}) => {
  const doc = {
    residencyId, programId: cls.programId || null, slot: cls.slot, date: cls.date,
    startsAt: cls.startsAt.toISOString(), endsAt: cls.endsAt ? cls.endsAt.toISOString() : null,
    status: cls.status, origin: cls.origin, title: cls.title || '', note: cls.note || '',
    createdAt: ts(), updatedAt: ts(), ...extra,
  };
  try { await db.collection('class_sessions').doc(cls.id).create(doc); } catch (e) { if (!isAlreadyExists(e)) throw e; }
};

/**
 * What does a scan of this QR mean right now? Looks the residency up by slug, resolves the class, and makes sure
 * the class's session row exists (idempotent) so attendance can reference it.
 */
const checkinState = async (slug, now = new Date()) => {
  const residency = await findResidencyBySlug(slug);
  if (!residency) {
    if (await findResidencyByAlias(slug)) return { state: 'REPLACED' };
    return resolveCheckin({ residency: null });
  }
  const tz = safeTz(residency.timezone);
  const [programs, sessions] = await Promise.all([
    loadPrograms(residency.id),
    loadSessions(residency.id, addDays(partsOf(now, tz).date, -1)),
  ]);
  const state = resolveCheckin({ residency, programs, sessions, now });
  const cls = state.session;
  if (cls && cls.persisted === false && state.state === 'OPEN') {
    await createSessionDoc(residency.id, { ...cls, startsAt: new Date(cls.startsAt), endsAt: cls.endsAt ? new Date(cls.endsAt) : null });
    cls.persisted = true;
  }
  return { ...state, residencyDoc: residency };
};

// ------------------------------------------------------- schedule changes
const requireManager = async (uid, residencyId) => {
  if (!uid) throw new HttpsError('unauthenticated', 'Please login first');
  const snap = await db.collection('users').doc(uid).get();
  const user = snap.exists ? snap.data() : null;
  if (!canManageResidency(user, residencyId)) throw new HttpsError('permission-denied', 'You cannot change this residency\'s classes');
  return user;
};

const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const needDate = (v) => {
  if (typeof v !== 'string' || !DATE_RE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) throw new HttpsError('invalid-argument', 'A valid date (YYYY-MM-DD) is required');
  return v;
};
const needTime = (v, what) => {
  if (typeof v !== 'string' || !TIME_RE.test(v)) throw new HttpsError('invalid-argument', `${what} must look like 17:30`);
  return v;
};

/** The class on a date, found by id among everything the schedule says is on that date (rule classes included). */
const findClass = async (residency, date, slot) => {
  const tz = safeTz(residency.timezone);
  const [programs, sessions] = await Promise.all([loadPrograms(residency.id), loadSessions(residency.id, date)]);
  const list = classesOn(date, { rules: classRules(programs, residency.id), sessions, residencyId: residency.id, tz });
  return list.find((c) => c.slot === slot) || null;
};

const setStatus = async (uid, { residencyId, date, slot, note }, status) => {
  await requireManager(uid, residencyId);
  needDate(date);
  const residency = await loadResidency(residencyId);
  if (!residency) throw new HttpsError('not-found', 'Residency not found');
  const cls = await findClass(residency, date, text(slot, 80));
  if (!cls) throw new HttpsError('not-found', 'There is no class on that date');
  if (cls.persisted) {
    await db.collection('class_sessions').doc(cls.id).update({ status, note: text(note, 300), updatedAt: ts() });
  } else {
    await createSessionDoc(residencyId, { ...cls, status, note: text(note, 300) }, { createdBy: uid });
  }
  return { success: true, sessionId: cls.id, status };
};

/** Cancel one class (a festival, a holiday). The weekly rule and the QR are untouched. */
const cancelClass = (uid, data) => setStatus(uid, data, 'cancelled');

/** Put a cancelled class back. */
const restoreClass = (uid, data) => setStatus(uid, data, 'scheduled');

/** Add a one-off class on a date (a second class that week, or the new date of a moved class). */
const addExtraClass = async (uid, { residencyId, date, time, endTime, title, note }, { origin = 'admin', now = new Date() } = {}) => {
  await requireManager(uid, residencyId);
  needDate(date);
  needTime(time, 'Start time');
  if (endTime) needTime(endTime, 'End time');
  const residency = await loadResidency(residencyId);
  if (!residency) throw new HttpsError('not-found', 'Residency not found');
  const tz = safeTz(residency.timezone);
  if (date < partsOf(now, tz).date) throw new HttpsError('invalid-argument', 'That date has already passed. Choose today or a later date.');
  const startsAt = zonedInstant(date, time, tz);
  const endsAt = endTime ? zonedInstant(date, endTime, tz) : null;
  if (endsAt && endsAt <= startsAt) throw new HttpsError('invalid-argument', 'End time must be after the start time');
  const slot = `extra-${time.replace(':', '')}`;
  const cls = {
    id: `${residencyId}_${date}_${slot}`, slot, programId: null, date, startsAt, endsAt,
    status: 'scheduled', origin, title: text(title, 80), note: text(note, 300),
  };
  const existing = await db.collection('class_sessions').doc(cls.id).get();
  if (existing.exists) {
    await db.collection('class_sessions').doc(cls.id).update({ status: 'scheduled', title: cls.title, note: cls.note, endsAt: cls.endsAt ? cls.endsAt.toISOString() : null, updatedAt: ts() });
  } else {
    await createSessionDoc(residencyId, cls, { createdBy: uid });
  }
  return { success: true, sessionId: cls.id };
};

/** Move a class to another date/time: the old one is marked rescheduled (with a note), a one-off is added. */
const moveClass = async (uid, { residencyId, date, slot, toDate, toTime, endTime, note }, { now = new Date() } = {}) => {
  await requireManager(uid, residencyId);
  needDate(date); needDate(toDate); needTime(toTime, 'New start time');
  const residency = await loadResidency(residencyId);
  if (!residency) throw new HttpsError('not-found', 'Residency not found');
  if (date < partsOf(now, safeTz(residency.timezone)).date) throw new HttpsError('invalid-argument', 'That class has already taken place, so it cannot be moved.');
  const from = await findClass(residency, date, text(slot, 80));
  if (!from) throw new HttpsError('not-found', 'There is no class on that date');
  if (from.status !== 'scheduled') throw new HttpsError('failed-precondition', 'That class is already cancelled or moved');
  const msg = text(note, 300) || `Moved to ${toDate}`;
  const created = await addExtraClass(uid, { residencyId, date: toDate, time: toTime, endTime, title: from.title, note: text(note, 300) }, { now });
  if (from.persisted) await db.collection('class_sessions').doc(from.id).update({ status: 'rescheduled', note: msg, updatedAt: ts() });
  else await createSessionDoc(residencyId, { ...from, status: 'rescheduled', note: msg }, { createdBy: uid });
  return { success: true, movedFrom: from.id, sessionId: created.sessionId };
};

/** Write a rule-generated class's row (idempotent) so attendance can reference it. */
const persistClass = (residencyId, cls, uid) => createSessionDoc(residencyId, cls, { createdBy: uid });

module.exports = {
  findClass, persistClass, loadPrograms, loadSessions,
  generateSlug, findResidencyBySlug, loadResidency, checkinState, cancelClass, restoreClass, addExtraClass, moveClass,
};
