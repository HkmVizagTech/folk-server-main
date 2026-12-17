'use strict';

/**
 * FOLK events made in the Vaikuntham app, mirrored onto folkvizag.org (app -> website only).
 *
 *   syncAppEvent        the app server sends an event whenever a FOLK event is saved, cancelled or deleted. It becomes a
 *                       public `events` document (id "app_<appId>") so the site, calendar and admin dashboard show it.
 *   appEventAttendance  someone scanned that event's QR in the app: they are matched by phone (or created as a FOLK
 *                       member) and marked present for that day.
 *
 * Only the app's server may call these (shared integration key, see checkin.routes.js).
 */
const { db, admin } = require('../config/firebase');
const { HttpsError } = require('../utils/errors');
const { normalizePhone: digitsToPhone, isValidIndianPhone } = require('../utils/phone');
const attendance = require('./classAttendance.service');

const ts = () => admin.firestore.FieldValue.serverTimestamp();
const str = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}$/;
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const IST = '+05:30';
// App events are the temple's own, never a residency's: the name is shown on every list so nobody mixes them up.
const TEMPLE = 'Hare Krishna Vaikuntham Temple';

const eventId = (appId) => {
  const id = str(String(appId == null ? '' : appId), 30);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new HttpsError('invalid-argument', 'Missing event id');
  return `app_${id}`;
};

const istDate = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 10);

/** The day the event is next on (today counts), skipping cancelled days; a one-day event is just its date. */
const nextDay = (d, now) => {
  if (d.repeatWeekday === null) return d.date;
  const cancelled = new Set(d.cancelledDates);
  const today = istDate(now);
  let day = new Date(`${d.date > today ? d.date : today}T00:00:00${IST}`);
  for (let i = 0; i < 400; i += 1) {
    const iso = istDate(day);
    const dow = new Date(`${iso}T12:00:00${IST}`).getUTCDay();
    if (dow === d.repeatWeekday && iso >= d.date && !cancelled.has(iso)) return iso;
    day = new Date(day.getTime() + 86400000);
  }
  return d.date;
};

const clean = (data) => {
  const x = data && typeof data === 'object' ? data : {};
  const title = str(x.title, 120);
  if (title.length < 2) throw new HttpsError('invalid-argument', 'The event has no title');
  if (!DATE.test(x.date || '')) throw new HttpsError('invalid-argument', 'The event has no date');
  const w = x.repeatWeekday;
  const repeatWeekday = Number.isInteger(w) && w >= 0 && w <= 6 ? w : null;
  return {
    title, description: str(x.description, 600), date: x.date, repeatWeekday,
    startsAt: TIME.test(x.startsAt || '') ? x.startsAt : '', endsAt: TIME.test(x.endsAt || '') ? x.endsAt : '',
    active: x.active !== false, prasadam: x.prasadam === true,
    cancelledDates: Array.isArray(x.cancelledDates) ? x.cancelledDates.filter((c) => DATE.test(c)).slice(0, 400) : [],
  };
};

const label = (d, day) => {
  const hours = d.startsAt ? `${d.startsAt}${d.endsAt ? `–${d.endsAt}` : ''}` : '';
  if (d.repeatWeekday !== null) return `Every ${DAYS[d.repeatWeekday]}${hours ? `, ${hours}` : ''}`;
  return `${day}${hours ? `, ${hours}` : ''}`;
};

/** Create/update (or remove) the website copy of one app event. */
const syncAppEvent = async (data, context, { now = new Date() } = {}) => {
  const id = eventId(data && data.appEventId);
  const ref = db.collection('events').doc(id);
  if (data.deleted === true) {
    const snap = await ref.get();
    if (snap.exists) await ref.delete();
    return { ok: true, id, removed: snap.exists };
  }
  const d = clean(data);
  const day = nextDay(d, now);
  const dateISO = new Date(`${day}T${d.startsAt || '00:00'}:00${IST}`).toISOString();
  const doc = {
    title: d.title, category: 'FOLK', venue: 'temple', location: TEMPLE, description: d.description, img: '',
    date: label(d, day), dateISO, audience: 'all', status: d.active ? 'active' : 'cancelled',
    source: 'vaikuntham-app', appEventId: String(data.appEventId), repeatWeekday: d.repeatWeekday,
    startsAt: d.startsAt, endsAt: d.endsAt, prasadam: d.prasadam, updatedAt: ts(),
  };
  const snap = await ref.get();
  if (snap.exists) await ref.update(doc);
  else await ref.set({ ...doc, attendingCount: 0, declinedCount: 0, ownerId: null, ownerName: 'Vaikuntham app', groupId: 'system', createdAt: ts() });
  return { ok: true, id, created: !snap.exists };
};

/** Mark an app user present at an app event on one day. Creates the member if the phone is new. */
const appEventAttendance = async (data, context, { now = new Date() } = {}) => {
  const x = data && typeof data === 'object' ? data : {};
  const id = eventId(x.appEventId);
  const date = DATE.test(x.date || '') ? x.date : istDate(now);
  const phone = typeof x.phone === 'string' ? digitsToPhone(x.phone) : '';
  if (!isValidIndianPhone(phone)) throw new HttpsError('invalid-argument', 'The app profile has no valid mobile number');

  const evSnap = await db.collection('events').doc(id).get();
  if (!evSnap.exists) throw new HttpsError('not-found', 'This event is not on the website yet');
  const ev = evSnap.data();

  let user = await attendance.findMemberByPhone(phone);
  let isNew = false;
  if (!user) {
    user = await attendance.createGuest(phone, attendance.cleanAppProfile(x.profile), { id: '', name: 'Vaikuntham app' });
    isNew = true;
  }
  const rowId = `${id}_${date}_${user.id}`;
  try {
    await db.collection('attendance').doc(rowId).create({
      eventId: id, uid: user.id, userId: user.id, date,
      name: str(user.name || user.fullName || user.displayName || '', 80), status: 'present', method: 'vaikuntham-app',
      source: 'vaikuntham-app', prasadam: x.prasadam === 'given' || x.prasadam === 'already', guideName: attendance.guideNameOf(user),
      timestamp: ts(), createdAt: ts(),
    });
  } catch (e) {
    if (!(e && (e.code === 6 || e.code === 'already-exists'))) throw e;
    return { ok: true, status: 'already-marked', isNew: false, title: ev.title };
  }
  return { ok: true, status: 'marked', isNew, title: ev.title };
};

module.exports = { syncAppEvent, appEventAttendance, _test: { nextDay, clean } };
