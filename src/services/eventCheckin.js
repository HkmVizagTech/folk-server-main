'use strict';

/**
 * Event attendance through a residency's QR. A residency can have events of its own (audience "residency"); while one
 * is on, the same QR that takes the weekly-class attendance also takes the event's, as a separate record. An event is
 * "on" from two hours before it starts until the end of its (local) day, so an event the day after a class still takes
 * attendance when there is no class to mark.
 */
const { db, admin } = require('../config/firebase');
const { partsOf, addDays, zonedInstant, safeTz } = require('./classSchedule');

const OPENS_BEFORE_MIN = 120;
const ts = () => admin.firestore.FieldValue.serverTimestamp();

const toDate = (v) => {
  if (!v) return null;
  const d = typeof v.toDate === 'function' ? v.toDate() : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** When an event takes attendance: { startsAt, opensAt, closesAt } in real instants, or null if it has no usable date. */
const eventWindow = (ev, tz) => {
  const startsAt = toDate(ev.dateISO);
  if (!startsAt) return null;
  const day = partsOf(startsAt, safeTz(tz)).date;
  return { startsAt, opensAt: new Date(startsAt.getTime() - OPENS_BEFORE_MIN * 60000), closesAt: zonedInstant(addDays(day, 1), '00:00', safeTz(tz)) };
};

const isOn = (w, now) => !!w && now >= w.opensAt && now < w.closesAt;

/** Residency events that are taking attendance right now. A paused residency takes none. */
const loadOpenEvents = async (residency, now = new Date()) => {
  if (!residency || residency.active === false) return [];
  const snap = await db.collection('events').where('audience', '==', 'residency').get();
  const out = [];
  for (const d of snap.docs) {
    const ev = { id: d.id, ...d.data() };
    if (ev.residencyId !== residency.id || ev.status === 'cancelled') continue;
    const w = eventWindow(ev, residency.timezone);
    if (isOn(w, now)) out.push({ ...ev, window: w });
  }
  return out.sort((a, b) => a.window.startsAt - b.window.startsAt);
};

/** What the public scan page may show about an event. */
const eventView = (ev) => ({
  id: ev.id, title: String(ev.title || '').slice(0, 120), category: String(ev.category || '').slice(0, 40),
  location: String(ev.location || '').slice(0, 120), description: String(ev.description || '').slice(0, 400),
  startsAt: ev.window.startsAt.toISOString(), closesAt: ev.window.closesAt.toISOString(),
});

const attendanceRef = (eventId, userId) => db.collection('attendance').doc(`${eventId}_${userId}`);

const isAlreadyExists = (e) => e && (e.code === 6 || e.code === 'already-exists');

/** Mark one person present at one event. Returns 'marked' or 'already-marked'. */
const markEvent = async (ev, user, { residency, source, isVisitor, home }) => {
  try {
    await attendanceRef(ev.id, user.id).create({
      eventId: ev.id, uid: user.id, userId: user.id, name: String(user.name || user.fullName || user.displayName || '').slice(0, 80),
      status: 'present', method: 'residency-qr', source, residencyId: residency.id, homeResidencyId: home, isVisitor,
      timestamp: ts(), createdAt: ts(),
    });
    return 'marked';
  } catch (e) {
    if (!isAlreadyExists(e)) throw e;
    return 'already-marked';
  }
};

const hasMarked = async (ev, userId) => (await attendanceRef(ev.id, userId).get()).exists;

module.exports = { OPENS_BEFORE_MIN, eventWindow, isOn, loadOpenEvents, eventView, markEvent, hasMarked, toDate };
