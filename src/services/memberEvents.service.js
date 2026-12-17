'use strict';

/**
 * What FOLK members hear about, through the Vaikuntham app: guides' events and the weekly class.
 *
 * Audience rule (one place, used by the push and by the app's Events list): a FOLK MEMBER (role "devotee") who is in
 * this database AND has a guide. A guide's own event goes only to the members that guide looks after; a residency's
 * event to that residency's members; an admin's public event to every such member. Everyone else gets nothing.
 */
const { db, admin } = require('../config/firebase');
const { HttpsError } = require('../utils/errors');
const { normalizePhone } = require('../utils/phone');
const sessions = require('./classSession.service');
const push = require('./appPush.service');
const { classesOn, classRules, partsOf, addDays, safeTz } = require('./classSchedule');

const ROOM = 'FOLK';
const text = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const phoneOf = (u) => normalizePhone(u.phone || '') || '';
const isMember = (u) => u.role === 'devotee' && !!u.guideId && !!phoneOf(u);
const asDate = (v) => (v && v.toDate ? v.toDate() : v ? new Date(v) : null);

const loadMembers = async () => (await db.collection('users').where('role', '==', 'devotee').get()).docs
  .map((d) => ({ id: d.id, ...d.data() })).filter(isMember);

const residencyNames = async () => new Map((await db.collection('residencies').get()).docs.map((d) => [d.id, text(d.data().name, 120)]));

/** Which members may see this event. */
const audienceOf = (event, members) => {
  if (event.audience === 'mine') return members.filter((m) => m.guideId === event.ownerId);
  if (event.audience === 'residency') return members.filter((m) => m.residencyId && m.residencyId === event.residencyId);
  if (event.audience === 'all') return members;
  return [];
};

const whenLabel = (iso) => new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }).format(new Date(iso));

/**
 * Called by the website right after an event is saved: tells the right members' phones. Once per event.
 * The creator (or an admin) only.
 */
const notifyEvent = async (uid, { eventId }) => {
  const ref = db.collection('events').doc(String(eventId || ''));
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'Event not found');
  const ev = { id: snap.id, ...snap.data() };
  const who = (await db.collection('users').doc(uid).get()).data() || {};
  if (who.role !== 'admin' && ev.ownerId !== uid) throw new HttpsError('permission-denied', 'Only the person who made the event can send it');
  if (ev.appPushedAt) return { sent: 0, already: true };
  const members = audienceOf(ev, await loadMembers());
  const names = await residencyNames();
  // One push per residency or class room, so each names the place the member belongs to.
  const groups = new Map();
  for (const m of members) {
    const key = m.residencyId || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(phoneOf(m));
  }
  let sent = 0;
  for (const [rid, phones] of groups) {
    const place = names.get(rid) || ROOM;
    const r = await push.pushToPhones(phones, {
      title: `${place}: ${text(ev.title, 80)}`,
      message: `${whenLabel(ev.dateISO)}${ev.location ? ` · ${text(ev.location, 80)}` : ''}`,
      section: 'events',
    });
    if (r.ok && !r.skipped) sent += phones.length;
  }
  if (members.length && sent) await ref.update({ appPushedAt: admin.firestore.FieldValue.serverTimestamp() });
  return { sent, members: members.length };
};

const nextClassOf = async (residency, now) => {
  const tz = safeTz(residency.timezone);
  const today = partsOf(now, tz).date;
  const [programs, rows] = await Promise.all([sessions.loadPrograms(residency.id), sessions.loadSessions(residency.id, today)]);
  const ctx = { rules: classRules(programs, residency.id), sessions: rows, residencyId: residency.id, tz };
  for (let i = 0; i <= 14; i += 1) {
    const c = classesOn(addDays(today, i), ctx).find((x) => x.status === 'scheduled' && x.startsAt > now);
    if (c) return c;
  }
  return null;
};

/**
 * The app's Events list for one member (called by the app's server with the shared key): events meant for them and the
 * next weekly class of each residency or class room they have scanned into. Shaped for the app's festival cards.
 */
const memberEvents = async ({ phone, now = new Date() }) => {
  const p = normalizePhone(String(phone || ''));
  if (!p) return { events: [] };
  const me = (await loadMembers()).find((m) => phoneOf(m) === p);
  if (!me) return { events: [] };
  const names = await residencyNames();
  const out = [];
  const all = (await db.collection('events').get()).docs.map((d) => ({ id: d.id, ...d.data() }));
  for (const ev of all) {
    if (ev.source === 'vaikuntham-app') continue; // an event the office made in the app is already in the app's own list
    if (!audienceOf(ev, [me]).length) continue;
    const start = asDate(ev.dateISO);
    if (!start) continue;
    const hours = Number(ev.duration) > 0 ? Number(ev.duration) : 2;
    const end = new Date(start.getTime() + hours * 3600000);
    if (end < now) continue;
    out.push({
      key: `event_${ev.id}`, kind: 'event', title: text(ev.title, 100), description: text(ev.description, 2000), location: text(ev.location, 150),
      banner: typeof ev.img === 'string' && /^https?:\/\//i.test(ev.img) ? ev.img : '', startsAt: start.toISOString(), endsAt: end.toISOString(),
      durationHours: hours, place: names.get(ev.residencyId || me.residencyId) || ROOM,
    });
  }
  const scanned = new Set((await db.collection('class_attendance').where('userId', '==', me.id).get()).docs.map((d) => d.data().residencyId).filter(Boolean));
  if (me.residencyId) scanned.add(me.residencyId); // people who live in it have its weekly class too, scanned yet or not
  for (const rid of scanned) {
    const rs = await sessions.loadResidency(rid);
    if (!rs || rs.active === false) continue;
    const c = await nextClassOf({ id: rid, ...rs }, now);
    if (!c) continue;
    const end = c.endsAt || new Date(c.startsAt.getTime() + 3600000);
    out.push({
      key: `class_${rid}_${c.date}`, kind: 'class', title: `${text(rs.name, 100)}: weekly class`, description: c.title || 'The weekly FOLK class. Turn up and scan the QR to mark your attendance.',
      location: text(rs.address, 150), banner: typeof rs.coverImage === 'string' && /^https?:\/\//i.test(rs.coverImage) ? rs.coverImage : '',
      startsAt: c.startsAt.toISOString(), endsAt: end.toISOString(), durationHours: Math.round(((end - c.startsAt) / 3600000) * 10) / 10 || 1,
      place: text(rs.name, 100),
    });
  }
  out.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  return { events: out };
};

module.exports = { notifyEvent, memberEvents, audienceOf, loadMembers, isMember, nextClassOf, phoneOf };
