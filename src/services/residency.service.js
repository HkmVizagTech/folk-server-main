'use strict';

/**
 * Residency administration and the residency pages: create / edit residencies, assign members, the weekly class
 * rule, the class overview and attendance lists, manual corrections.
 *
 * Every function takes the CALLER's uid and decides from the caller's own users row what they may do:
 *   admin                        everything, any residency
 *   member of residency R        read R's data (canViewResidency)
 *   ... with residencyManage     also change R's class schedule and attendance (canManageResidency)
 * A residency id sent by the client is only ever compared with the residency the database says the caller is in.
 */
const { db, admin } = require('../config/firebase');
const { HttpsError } = require('../utils/errors');
const { canViewResidency, canManageResidency } = require('../db/policies');
const sessions = require('./classSession.service');
const { classesOn, classRules, partsOf, addDays, safeTz, TIME_RE } = require('./classSchedule');

const FV = () => admin.firestore.FieldValue;
const ts = () => FV().serverTimestamp();
const isAlreadyExists = (e) => e && (e.code === 6 || e.code === 'already-exists');
const text = (v, max) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');
const UPCOMING_DAYS = 56;
const RECENT_SESSIONS = 12;
const COUNT_WINDOW_DAYS = 120;

const displayName = (u) => text(u && (u.name || u.fullName || u.displayName), 80) || 'Unnamed';

// ------------------------------------------------------------------ access
const loadViewer = async (uid) => {
  if (!uid) throw new HttpsError('unauthenticated', 'Please login first');
  const snap = await db.collection('users').doc(uid).get();
  return snap.exists ? { id: uid, ...snap.data() } : null;
};

const needResidency = async (residencyId) => {
  const r = await sessions.loadResidency(residencyId);
  if (!r) throw new HttpsError('not-found', 'Residency not found');
  return r;
};

const viewerFor = async (uid, residencyId) => {
  const who = await loadViewer(uid);
  if (!canViewResidency(who, residencyId)) throw new HttpsError('permission-denied', 'This residency is not yours');
  return { who, manage: canManageResidency(who, residencyId) };
};

const adminOnly = async (uid) => {
  const who = await loadViewer(uid);
  if (!who || who.role !== 'admin') throw new HttpsError('permission-denied', 'Only an admin can do this');
  return who;
};

// ------------------------------------------------------------- residencies
const optInt = (v, lo, hi, what) => {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new HttpsError('invalid-argument', `${what} must be a whole number from ${lo} to ${hi}`);
  return n;
};

/** Create (no id) or edit a residency. The slug, i.e. the QR, is generated once and never edited here. */
const saveResidency = async (uid, d) => {
  await adminOnly(uid);
  const name = text(d.name, 80);
  if (name.length < 2) throw new HttpsError('invalid-argument', 'Please enter the residency name');
  const mapUrl = text(d.mapUrl, 300);
  if (mapUrl && !/^https?:\/\//i.test(mapUrl)) throw new HttpsError('invalid-argument', 'The map link must start with http:// or https://');
  const coverImage = text(d.coverImage, 600);
  if (coverImage && !/^https?:\/\//i.test(coverImage)) throw new HttpsError('invalid-argument', 'The photo must be an uploaded picture');
  const about = typeof d.about === 'string' ? d.about.trim().slice(0, 800) : '';
  const gallery = (Array.isArray(d.gallery) ? d.gallery : []).slice(0, 8).map((u) => text(u, 600)).filter(Boolean);
  if (gallery.some((u) => !/^https?:\/\//i.test(u))) throw new HttpsError('invalid-argument', 'Photos must be uploaded pictures');
  const rentFrom = d.rentFrom === undefined || d.rentFrom === null || d.rentFrom === '' ? null : Number(d.rentFrom);
  if (rentFrom !== null && (!Number.isFinite(rentFrom) || rentFrom < 0 || rentFrom > 500000)) throw new HttpsError('invalid-argument', 'Enter the monthly rent as a number');
  const sharing = text(d.sharing, 80);
  const forWhom = text(d.forWhom, 80);
  const contactPhone = text(d.contactPhone, 20);
  if (contactPhone && !/^\+?[0-9 ]{7,16}$/.test(contactPhone)) throw new HttpsError('invalid-argument', 'Enter a valid phone number');
  const amenities = (Array.isArray(d.amenities) ? d.amenities : []).slice(0, 20).map((a) => text(a, 40)).filter(Boolean);
  const timezone = d.timezone ? text(d.timezone, 60) : 'Asia/Kolkata';
  if (safeTz(timezone) !== timezone) throw new HttpsError('invalid-argument', 'Unknown timezone');
  const fields = {
    name, address: text(d.address, 200), mapUrl, coverImage, about, gallery, rentFrom, sharing, forWhom, contactPhone, amenities, timezone, active: d.active !== false,
    ...Object.fromEntries(Object.entries({
      checkinOpensMin: optInt(d.checkinOpensMin, 0, 720, 'Check-in opens (minutes before)'),
      checkinClosesMin: optInt(d.checkinClosesMin, 0, 720, 'Check-in closes (minutes after)'),
    }).filter(([, v]) => v !== undefined)),
  };
  // Optional location check and WhatsApp-code check for the attendance QR (see classAttendance.service).
  const geoMode = d.geoMode === undefined ? 'off' : d.geoMode;
  if (!['off', 'flag', 'block'].includes(geoMode)) throw new HttpsError('invalid-argument', 'Unknown location check mode');
  fields.geoMode = geoMode;
  const g = d.geo;
  if (g && (g.lat !== undefined || g.lng !== undefined || g.radiusM !== undefined)) {
    const lat = Number(g.lat); const lng = Number(g.lng); const radiusM = Number(g.radiusM);
    if (!(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180) || !(radiusM >= 20 && radiusM <= 5000)) {
      throw new HttpsError('invalid-argument', 'Give the centre\'s latitude, longitude and a radius of 20 to 5000 metres');
    }
    fields.geo = { lat, lng, radiusM: Math.round(radiusM) };
  } else if (geoMode !== 'off') {
    throw new HttpsError('invalid-argument', 'Set the centre\'s location before turning the location check on');
  } else if (d.id) {
    fields.geo = FV().delete();
  }
  fields.requireOtp = d.requireOtp === true;
  if (typeof d.headId === 'string' && d.headId) {
    const head = await loadViewer(d.headId);
    if (!head) throw new HttpsError('invalid-argument', 'The chosen head does not exist');
    fields.headId = d.headId;
  }

  if (d.id) {
    await needResidency(d.id);
    await db.collection('residencies').doc(d.id).update({ ...fields, updatedAt: ts() });
    return { success: true, residencyId: d.id };
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const slug = sessions.generateSlug();
    const ref = db.collection('residencies').doc();
    try {
      await ref.create({ ...fields, slug, createdBy: uid, createdAt: ts(), updatedAt: ts() });
      return { success: true, residencyId: ref.id, slug };
    } catch (e) {
      if (!isAlreadyExists(e) && !/unique|duplicate/i.test(String(e.message))) throw e;
    }
  }
  throw new HttpsError('internal', 'Could not create a unique QR address. Please try again.');
};

/** Put members into a residency (or take them out with residencyId null), and switch the schedule right on or off. */
const assignResidency = async (uid, { userIds, residencyId, manage }) => {
  await adminOnly(uid);
  const ids = [...new Set(Array.isArray(userIds) ? userIds.filter((x) => typeof x === 'string' && x && !x.includes('/')) : [])];
  if (!ids.length) throw new HttpsError('invalid-argument', 'Choose at least one member');
  if (ids.length > 500) throw new HttpsError('invalid-argument', 'Too many members at once (500 at most)');
  if (residencyId) await needResidency(residencyId);
  let updated = 0;
  for (const id of ids) {
    const ref = db.collection('users').doc(id);
    if (!(await ref.get()).exists) continue;
    const patch = { updatedAt: ts() };
    if (residencyId) {
      patch.residencyId = residencyId;
      if (manage !== undefined) patch.residencyManage = manage === true;
    } else {
      patch.residencyId = FV().delete();
      patch.residencyManage = FV().delete();
    }
    await ref.update(patch);
    updated += 1;
  }
  return { success: true, updated };
};

/**
 * Break-glass: the QR leaked or is being abused. A new address is made; the old one is kept as an alias that tells
 * scanners "this QR was replaced" instead of failing silently. Normal changes (schedule, dates) never need this.
 */
const rotateResidencySlug = async (uid, { residencyId }) => {
  await adminOnly(uid);
  const r = await needResidency(residencyId);
  const slug = sessions.generateSlug();
  const aliases = [...new Set([...(Array.isArray(r.slugAliases) ? r.slugAliases : []), r.slug])].slice(-20);
  await db.collection('residencies').doc(residencyId).update({ slug, slugAliases: aliases, updatedAt: ts() });
  return { success: true, slug };
};

// --------------------------------------------------------------- overview
const countBySession = (rows) => {
  const by = new Map();
  for (const r of rows) {
    const c = by.get(r.sessionId) || { present: 0, visitors: 0, newMembers: 0 };
    c.present += 1;
    if (r.isVisitor) c.visitors += 1;
    if (r.flagged) c.flagged = (c.flagged || 0) + 1;
    if (r.source === 'new-member') c.newMembers += 1;
    by.set(r.sessionId, c);
  }
  return by;
};

const ZERO = { present: 0, visitors: 0, newMembers: 0 };

const getResidencyOverview = async (uid, { residencyId, now = new Date() }) => {
  const { manage, who } = await viewerFor(uid, residencyId);
  const residency = await needResidency(residencyId);
  const tz = safeTz(residency.timezone);
  const today = partsOf(now, tz).date;
  const since = new Date(now.getTime() - COUNT_WINDOW_DAYS * 24 * 3600 * 1000).toISOString();

  const [programsAll, sessionRows, attendanceSnap, memberSnap, awaySnap] = await Promise.all([
    sessions.loadPrograms(residencyId),
    sessions.loadSessions(residencyId, addDays(today, -COUNT_WINDOW_DAYS)),
    db.collection('class_attendance').where('residencyId', '==', residencyId).where('markedAt', '>=', since).get(),
    db.collection('users').where('residencyId', '==', residencyId).get(),
    db.collection('class_attendance').where('homeResidencyId', '==', residencyId).where('markedAt', '>=', since).get(),
  ]);
  // This residency's own members who went to another residency's class (the row says where, its id says when).
  const awayRows = awaySnap.docs.map((d) => d.data()).filter((r) => r.isVisitor === true && r.residencyId !== residencyId);
  const awayNames = new Map((await Promise.all([...new Set(awayRows.map((r) => r.residencyId))].map((id) => sessions.loadResidency(id)))).filter(Boolean).map((x) => [x.id, x.name]));
  const away = awayRows.map((r) => ({
    name: r.name || 'Unnamed', residencyName: awayNames.get(r.residencyId) || '', date: (String(r.sessionId).match(/_(\d{4}-\d{2}-\d{2})_/) || [])[1] || '',
  })).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 30);
  const counts = countBySession(attendanceSnap.docs.map((d) => d.data()));
  const rules = classRules(programsAll, residencyId);
  const view = (c) => ({
    id: c.id, slot: c.slot, programId: c.programId, date: c.date, title: c.title, note: c.note, status: c.status, origin: c.origin,
    startsAt: c.startsAt.toISOString(), endsAt: c.endsAt ? c.endsAt.toISOString() : null, persisted: c.persisted,
    ...(counts.get(c.id) || ZERO),
  });

  const upcoming = [];
  const ctx = { rules, sessions: sessionRows, residencyId, tz };
  for (let i = 0; i <= UPCOMING_DAYS; i += 1) {
    for (const c of classesOn(addDays(today, i), ctx)) {
      // today's class stays listed until the end of the day; later days list everything
      if (i > 0 || c.date === today) upcoming.push(view(c));
    }
  }
  const recent = [];
  for (let i = 1; i <= COUNT_WINDOW_DAYS && recent.length < RECENT_SESSIONS; i += 1) {
    for (const c of classesOn(addDays(today, -i), { ...ctx, history: true })) {
      if (c.status === 'scheduled' && (c.persisted || counts.has(c.id))) recent.push(view(c));
    }
  }
  const members = memberSnap.docs;

  return {
    residency: {
      id: residency.id, name: residency.name, address: residency.address || '', mapUrl: residency.mapUrl || '', timezone: tz,
      rentFrom: residency.rentFrom ?? null, sharing: residency.sharing || '', forWhom: residency.forWhom || '', contactPhone: residency.contactPhone || '', amenities: Array.isArray(residency.amenities) ? residency.amenities : [],
      coverImage: residency.coverImage || '', about: residency.about || '', gallery: Array.isArray(residency.gallery) ? residency.gallery : [],
      active: residency.active !== false, checkinOpensMin: residency.checkinOpensMin ?? null, checkinClosesMin: residency.checkinClosesMin ?? null,
      headId: residency.headId || null,
      geoMode: residency.geoMode || 'off', requireOtp: residency.requireOtp === true,
      ...(manage && residency.geo ? { geo: residency.geo } : {}),
      // The QR address is not a secret, but only people who run the residency need it.
      ...(manage ? { slug: residency.slug } : {}),
    },
    canManage: manage,
    isAdmin: who.role === 'admin',
    rules: rules.map((r) => ({ id: r.id, title: r.title || '', day: r.day, time: r.time, endTime: r.endTime || '' })),
    upcoming,
    recent,
    away,
    memberCount: members.length,
    totals: {
      sessions: recent.length,
      averagePresent: recent.length ? Math.round(recent.reduce((n, s) => n + s.present, 0) / recent.length) : 0,
    },
  };
};

/** Residencies for the admin list: each with member count and its next class. */
const listResidencies = async (uid, { now = new Date() } = {}) => {
  await adminOnly(uid);
  const snap = await db.collection('residencies').get();
  const out = [];
  for (const d of snap.docs) {
    const r = { id: d.id, ...d.data() };
    const tz = safeTz(r.timezone);
    const [programs, rows, members] = await Promise.all([
      sessions.loadPrograms(r.id), sessions.loadSessions(r.id, partsOf(now, tz).date),
      db.collection('users').where('residencyId', '==', r.id).get(),
    ]);
    const ctx = { rules: classRules(programs, r.id), sessions: rows, residencyId: r.id, tz };
    const today = partsOf(now, tz).date;
    let next = null;
    for (let i = 0; i <= UPCOMING_DAYS && !next; i += 1) {
      next = classesOn(addDays(today, i), ctx).find((c) => c.status === 'scheduled' && (i > 0 || c.startsAt > now)) || null;
    }
    out.push({
      id: r.id, name: r.name, address: r.address || '', slug: r.slug, active: r.active !== false, timezone: tz,
      memberCount: members.size, nextClass: next ? { date: next.date, title: next.title, startsAt: next.startsAt.toISOString() } : null,
      managers: members.docs.filter((m) => m.data().residencyManage === true).map((m) => displayName(m.data())),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
};

/**
 * The residencies the PUBLIC website lists (no sign-in). Only active ones, and only what a visitor may see: the name,
 * address, map link and the next class. Never the QR slug, the people, the counts or the geo settings.
 */
const listPublicResidencies = async ({ now = new Date() } = {}) => {
  const snap = await db.collection('residencies').get();
  const out = [];
  for (const d of snap.docs) {
    const r = { id: d.id, ...d.data() };
    if (r.active === false) continue;
    const tz = safeTz(r.timezone);
    const today = partsOf(now, tz).date;
    const [programs, rows] = await Promise.all([sessions.loadPrograms(r.id), sessions.loadSessions(r.id, today)]);
    const ctx = { rules: classRules(programs, r.id), sessions: rows, residencyId: r.id, tz };
    let next = null;
    for (let i = 0; i <= UPCOMING_DAYS && !next; i += 1) {
      next = classesOn(addDays(today, i), ctx).find((c) => c.status === 'scheduled' && (i > 0 || c.startsAt > now)) || null;
    }
    const mapUrl = typeof r.mapUrl === 'string' && /^https?:\/\//i.test(r.mapUrl) ? r.mapUrl : '';
    out.push({
      name: text(r.name, 120), address: text(r.address, 300), mapUrl, timezone: tz,
      rentFrom: Number.isFinite(r.rentFrom) ? r.rentFrom : null,
      sharing: text(r.sharing, 80), forWhom: text(r.forWhom, 80), contactPhone: text(r.contactPhone, 20),
      amenities: (Array.isArray(r.amenities) ? r.amenities : []).filter((a) => typeof a === 'string').map((a) => text(a, 40)).filter(Boolean).slice(0, 20),
      about: typeof r.about === 'string' ? r.about.slice(0, 800) : '',
      gallery: (Array.isArray(r.gallery) ? r.gallery : []).filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u)).slice(0, 8),
      coverImage: typeof r.coverImage === 'string' && /^https?:\/\//i.test(r.coverImage) ? r.coverImage.slice(0, 600) : '',
      nextClass: next ? { title: next.title, date: next.date, startsAt: next.startsAt.toISOString() } : null,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
};

// ----------------------------------------------------------- people + lists
const getResidencyMembers = async (uid, { residencyId }) => {
  const { manage } = await viewerFor(uid, residencyId);
  const snap = await db.collection('users').where('residencyId', '==', residencyId).get();
  return snap.docs.map((d) => {
    const u = d.data();
    return { id: d.id, name: displayName(u), ...(manage ? { phone: u.phone || '' } : {}), manages: u.residencyManage === true };
  }).sort((a, b) => a.name.localeCompare(b.name));
};

const loadSession = async (sessionId) => {
  if (typeof sessionId !== 'string' || !sessionId || sessionId.includes('/')) throw new HttpsError('invalid-argument', 'Missing class');
  const snap = await db.collection('class_sessions').doc(sessionId).get();
  if (!snap.exists) throw new HttpsError('not-found', 'That class has no attendance yet');
  return { id: snap.id, ...snap.data() };
};

const getClassAttendance = async (uid, { sessionId }) => {
  const session = await loadSession(sessionId);
  const { manage } = await viewerFor(uid, session.residencyId);
  const snap = await db.collection('class_attendance').where('sessionId', '==', sessionId).get();
  const rows = snap.docs.map((d) => d.data());
  const homeIds = [...new Set(rows.map((r) => r.homeResidencyId).filter(Boolean))];
  const homes = new Map((await Promise.all(homeIds.map((id) => sessions.loadResidency(id)))).filter(Boolean).map((r) => [r.id, r.name]));
  return {
    session: { id: session.id, date: session.date, title: session.title || '', status: session.status },
    canManage: manage,
    present: rows.map((r) => ({
      userId: r.userId, name: r.name || 'Unnamed', isVisitor: r.isVisitor === true, source: r.source || '', method: r.method || '',
      homeResidency: r.isVisitor ? (homes.get(r.homeResidencyId) || '') : '',
      flagged: r.flagged === true, distanceM: Number.isFinite(r.distanceM) ? r.distanceM : null,
      markedAt: r.markedAt && r.markedAt.toDate ? r.markedAt.toDate().toISOString() : r.markedAt || null,
    })).sort((a, b) => a.name.localeCompare(b.name)),
  };
};

const markClassAttendanceManual = async (uid, { sessionId, userId }) => {
  const session = await loadSession(sessionId);
  const { manage } = await viewerFor(uid, session.residencyId);
  if (!manage) throw new HttpsError('permission-denied', 'You cannot change attendance here');
  const user = await loadViewer(typeof userId === 'string' ? userId : '');
  if (!user) throw new HttpsError('not-found', 'Member not found');
  const home = user.residencyId || null;
  try {
    await db.collection('class_attendance').doc(`${sessionId}_${user.id}`).create({
      sessionId, residencyId: session.residencyId, userId: user.id, name: displayName(user), homeResidencyId: home,
      isVisitor: !!home && home !== session.residencyId, method: 'staff-manual', source: 'staff', markedBy: uid, markedAt: ts(), flagged: false,
    });
  } catch (e) { if (!isAlreadyExists(e)) throw e; return { success: true, already: true }; }
  return { success: true };
};

const removeClassAttendance = async (uid, { sessionId, userId }) => {
  const session = await loadSession(sessionId);
  const { manage } = await viewerFor(uid, session.residencyId);
  if (!manage) throw new HttpsError('permission-denied', 'You cannot change attendance here');
  if (typeof userId !== 'string' || !userId || userId.includes('/')) throw new HttpsError('invalid-argument', 'Missing member');
  await db.collection('class_attendance').doc(`${sessionId}_${userId}`).delete();
  return { success: true };
};

/** A class that has no row yet (it only exists as the weekly rule) is created so a volunteer can mark people in it. */
const ensureClassSession = async (uid, { residencyId, date, slot }) => {
  const { manage } = await viewerFor(uid, residencyId);
  if (!manage) throw new HttpsError('permission-denied', 'You cannot change attendance here');
  const residency = await needResidency(residencyId);
  const cls = await sessions.findClass(residency, date, text(slot, 80));
  if (!cls) throw new HttpsError('not-found', 'There is no class on that date');
  if (!cls.persisted) await sessions.persistClass(residencyId, cls, uid);
  return { success: true, sessionId: cls.id };
};

// ---------------------------------------------------------------- export
// A cell that starts with = + - @ would run as a formula when opened in a spreadsheet.
const csvCell = (v) => {
  let t = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};

/** One row per person per class, for a date range (default: the last 120 days). Managers only: it carries phone numbers. */
const exportClassAttendance = async (uid, { residencyId, from, to, now = new Date() }) => {
  const { manage } = await viewerFor(uid, residencyId);
  if (!manage) throw new HttpsError('permission-denied', 'Only the people who run this residency can export attendance');
  const residency = await needResidency(residencyId);
  const day = (v, fallback) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) ? v : fallback);
  const today = partsOf(now, safeTz(residency.timezone)).date;
  const toDay = day(to, today);
  const fromDay = day(from, addDays(toDay, -120));
  if (fromDay > toDay || Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`) > 366 * 86400000) throw new HttpsError('invalid-argument', 'Choose a range of up to one year');

  const [sessSnap, attSnap] = await Promise.all([
    db.collection('class_sessions').where('residencyId', '==', residencyId).where('date', '>=', fromDay).get(),
    db.collection('class_attendance').where('residencyId', '==', residencyId).get(),
  ]);
  const byId = new Map(sessSnap.docs.filter((d) => d.data().date <= toDay).map((d) => [d.id, d.data()]));
  const rows = attSnap.docs.map((d) => d.data()).filter((r) => byId.has(r.sessionId));
  const userIds = [...new Set(rows.map((r) => r.userId))];
  const users = new Map((await Promise.all(userIds.map((id) => loadViewer(id)))).filter(Boolean).map((u) => [u.id, u]));
  const homeIds = [...new Set(rows.map((r) => r.homeResidencyId).filter(Boolean))];
  const homes = new Map((await Promise.all(homeIds.map((id) => sessions.loadResidency(id)))).filter(Boolean).map((x) => [x.id, x.name]));
  const iso = (m) => (m && m.toDate ? m.toDate().toISOString() : m || '');

  const header = ['Date', 'Class', 'Name', 'Phone', 'Visitor', 'Home residency', 'Marked by', 'Source', 'Flagged (far from centre)', 'Distance (m)', 'Marked at'];
  const lines = rows
    .map((r) => ({ r, s: byId.get(r.sessionId) }))
    .sort((a, b) => a.s.date.localeCompare(b.s.date) || String(a.r.name).localeCompare(String(b.r.name)))
    .map(({ r, s }) => [
      s.date, s.title || 'FOLK class', r.name || '', (users.get(r.userId) || {}).phone || '', r.isVisitor ? 'Yes' : 'No',
      r.isVisitor ? (homes.get(r.homeResidencyId) || '') : '', r.method === 'residency-qr' ? 'QR scan' : 'Added by volunteer', r.source || '',
      r.flagged ? 'Yes' : '', Number.isFinite(r.distanceM) ? r.distanceM : '', iso(r.markedAt),
    ]);
  const csv = [header, ...lines].map((l) => l.map(csvCell).join(',')).join('\r\n');
  const safe = String(residency.name || 'residency').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'residency';
  return { filename: `attendance-${safe}-${fromDay}-to-${toDay}.csv`, rows: lines.length, csv };
};

// ------------------------------------------------------------ weekly rule
const saveClassRule = async (uid, d) => {
  const { manage } = await viewerFor(uid, d.residencyId);
  if (!manage) throw new HttpsError('permission-denied', 'You cannot change this residency\'s classes');
  const residency = await needResidency(d.residencyId);
  if (!Number.isInteger(d.day) || d.day < 0 || d.day > 6) throw new HttpsError('invalid-argument', 'Choose the class day');
  if (typeof d.time !== 'string' || !TIME_RE.test(d.time)) throw new HttpsError('invalid-argument', 'Start time must look like 17:30');
  if (d.endTime && !TIME_RE.test(d.endTime)) throw new HttpsError('invalid-argument', 'End time must look like 19:00');
  if (d.endTime && d.endTime <= d.time) throw new HttpsError('invalid-argument', 'End time must be after the start time');
  const doc = {
    kind: 'class', residencyId: d.residencyId, title: text(d.title, 80) || 'FOLK class', day: d.day, time: d.time,
    endTime: d.endTime || '', location: residency.name || '', active: true, updatedAt: ts(),
  };
  if (d.id) {
    const ref = db.collection('weekly_programs').doc(String(d.id));
    const cur = await ref.get();
    if (!cur.exists || cur.data().residencyId !== d.residencyId || cur.data().kind !== 'class') throw new HttpsError('not-found', 'Class rule not found');
    await ref.update(doc);
    return { success: true, ruleId: ref.id };
  }
  const ref = db.collection('weekly_programs').doc();
  await ref.create({ ...doc, createdBy: uid, createdAt: ts() });
  return { success: true, ruleId: ref.id };
};

const deleteClassRule = async (uid, { residencyId, id }) => {
  const { manage } = await viewerFor(uid, residencyId);
  if (!manage) throw new HttpsError('permission-denied', 'You cannot change this residency\'s classes');
  const ref = db.collection('weekly_programs').doc(String(id || ''));
  const cur = await ref.get();
  if (!cur.exists || cur.data().residencyId !== residencyId || cur.data().kind !== 'class') throw new HttpsError('not-found', 'Class rule not found');
  await ref.delete();
  return { success: true };
};

/**
 * FOLK class attendance of a FOLK guide's members, for the "My members" care page: for each member, their most
 * recent FOLK class and how many classes they came to in the last 8 weeks. A guide sees only the people they guide;
 * an admin may look at any guide.
 */
const getMembersClassActivity = async (uid, { guideId, now = new Date() } = {}) => {
  const who = await loadViewer(uid);
  if (!who || (who.role !== 'admin' && who.role !== 'folks_head')) throw new HttpsError('permission-denied', 'Only a FOLK guide or an admin can see this');
  const gid = who.role === 'admin' && typeof guideId === 'string' && guideId ? guideId : uid;
  const members = await db.collection('users').where('guideId', '==', gid).get();
  const ids = members.docs.map((d) => d.id).filter((id) => id !== gid);
  const out = {};
  if (!ids.length) return { activity: out, windowDays: 56 };
  const since = new Date(now.getTime() - COUNT_WINDOW_DAYS * 24 * 3600 * 1000).toISOString();
  const snap = await db.collection('class_attendance').where('userId', 'in', ids).where('markedAt', '>=', since).get();
  const today = partsOf(now, 'Asia/Kolkata').date;
  const cutoff = addDays(today, -56);
  for (const d of snap.docs) {
    const r = d.data();
    const m = /_(\d{4}-\d{2}-\d{2})_/.exec(r.sessionId || '');
    if (!m) continue;
    const a = out[r.userId] || (out[r.userId] = { lastDate: '', last8Weeks: 0 });
    if (m[1] > a.lastDate) a.lastDate = m[1];
    if (m[1] >= cutoff) a.last8Weeks += 1;
  }
  return { activity: out, windowDays: 56 };
};

module.exports = {
  getMembersClassActivity, listPublicResidencies, saveResidency, assignResidency, listResidencies, getResidencyOverview, getResidencyMembers, getClassAttendance,
  markClassAttendanceManual, removeClassAttendance, ensureClassSession, saveClassRule, deleteClassRule,
  rotateResidencySlug, exportClassAttendance,
};
