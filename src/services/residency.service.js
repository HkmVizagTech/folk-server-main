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
const { residencyIdsOf, canViewResidency, canManageResidency } = require('../db/policies');
const { guideLabel, isGuide, loadGuideDocs } = require('../utils/guideLabel');
const audit = require('./audit.service');
const eventCheckin = require('./eventCheckin');
const sessions = require('./classSession.service');
const { classesOn, classRules, partsOf, addDays, safeTz, TIME_RE, windowOf } = require('./classSchedule');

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
  const classroom = d.kind === 'classroom';
  const rentFrom = classroom ? null : d.rentFrom === undefined || d.rentFrom === null || d.rentFrom === '' ? null : Number(d.rentFrom);
  if (rentFrom !== null && (!Number.isFinite(rentFrom) || rentFrom < 0 || rentFrom > 500000)) throw new HttpsError('invalid-argument', 'Enter the monthly rent as a number');
  // 'residency' = people live there and pay rent; 'classroom' = only the weekly FOLK class meets there (no stay, no rent).
  const kind = d.kind === 'classroom' ? 'classroom' : 'residency';
  const sharing = kind === 'classroom' ? '' : text(d.sharing, 80);
  const forWhom = kind === 'classroom' ? '' : text(d.forWhom, 80);
  const contactPhone = text(d.contactPhone, 20);
  if (contactPhone && !/^\+?[0-9 ]{7,16}$/.test(contactPhone)) throw new HttpsError('invalid-argument', 'Enter a valid phone number');
  const amenities = (Array.isArray(d.amenities) ? d.amenities : []).slice(0, 20).map((a) => text(a, 40)).filter(Boolean);
  const timezone = d.timezone ? text(d.timezone, 60) : 'Asia/Kolkata';
  if (safeTz(timezone) !== timezone) throw new HttpsError('invalid-argument', 'Unknown timezone');
  const fields = {
    name, kind, address: text(d.address, 200), mapUrl, coverImage, about, gallery, rentFrom, sharing, forWhom, contactPhone, amenities, timezone, active: d.active !== false,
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
    await audit.auditedUpdate(uid, 'residencies', d.id, { ...fields, updatedAt: ts() });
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

/**
 * Put members into a residency (or take them out with residencyId null), and switch the schedule right on or off.
 * An admin does it for any residency. A FOLK guide only for a residency they run, and cannot grant the schedule right.
 */
const assignResidency = async (uid, { userIds, residencyId, manage }) => {
  const who = await loadViewer(uid);
  const isAdmin = !!who && who.role === 'admin';
  const isGuide = !!who && who.role === 'folks_head';
  if (!isAdmin && !isGuide) throw new HttpsError('permission-denied', 'Only an admin or a FOLK guide can do this');
  const ids = [...new Set(Array.isArray(userIds) ? userIds.filter((x) => typeof x === 'string' && x && !x.includes('/')) : [])];
  if (!ids.length) throw new HttpsError('invalid-argument', 'Choose at least one member');
  if (ids.length > 500) throw new HttpsError('invalid-argument', 'Too many members at once (500 at most)');
  if (residencyId) await needResidency(residencyId);
  let updated = 0;
  for (const id of ids) {
    const ref = db.collection('users').doc(id);
    const snap = await ref.get();
    if (!snap.exists) continue;
    const u = snap.data();
    if (!isAdmin) {
      // A guide transfers FOLK members only (never a role), and only people who are theirs: guided by them, or living in
      // a residency they run. The new residency can be any, so a member can be handed to another residency.
      if ((u.role || 'devotee') !== 'devotee') continue;
      if (!(u.guideId === uid || (u.residencyId && canManageResidency(who, u.residencyId)))) continue;
    }
    const patch = { updatedAt: ts() };
    if (residencyId) {
      patch.residencyId = residencyId;
      if (isAdmin && manage !== undefined) patch.residencyManage = manage === true;
    } else {
      patch.residencyId = FV().delete();
      patch.residencyManage = FV().delete();
    }
    await ref.update(patch);
    // A rent stay belongs to the residency it was made for: moving the member (or taking them out) ends it, the bills stay.
    const stays = await db.collection('stays').where('userId', '==', id).get();
    for (const st of stays.docs) {
      if (st.data().status === 'active' && st.data().residencyId !== (residencyId || '')) {
        await st.ref.update({ status: 'ended', endDate: new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10), updatedAt: ts() });
      }
    }
    updated += 1;
  }
  if (!isAdmin && updated === 0) throw new HttpsError('permission-denied', 'These members are not under your care, so you cannot transfer them');
  return { success: true, updated };
};

/**
 * Admin: choose which FOLK guides run a residency. A guide can run several, so this edits each guide's
 * `managedResidencyIds`; the guides not in the list lose this residency, the ones in the list gain it.
 */
const setResidencyGuides = async (uid, { residencyId, guideIds }) => {
  await adminOnly(uid);
  await needResidency(residencyId);
  const want = new Set(Array.isArray(guideIds) ? guideIds.filter((x) => typeof x === 'string' && x && !x.includes('/')) : []);
  const docs = await loadGuideDocs(db);
  const known = new Set(docs.map((d) => d.id));
  for (const id of want) if (!known.has(id)) throw new HttpsError('invalid-argument', 'Only FOLK guides can run a residency');
  let changed = 0;
  for (const d of docs) {
    const cur = Array.isArray(d.data().managedResidencyIds) ? d.data().managedResidencyIds : [];
    const has = cur.includes(residencyId);
    if (want.has(d.id) === has) continue;
    const next = want.has(d.id) ? [...cur, residencyId] : cur.filter((x) => x !== residencyId);
    await db.collection('users').doc(d.id).update({ managedResidencyIds: next, updatedAt: ts() });
    changed += 1;
  }
  return { success: true, changed };
};

/** Admin: set the complete list of residencies one FOLK guide runs. */
const setGuideResidencies = async (uid, { userId, residencyIds }) => {
  await adminOnly(uid);
  if (typeof userId !== 'string' || !userId || userId.includes('/')) throw new HttpsError('invalid-argument', 'Choose a guide');
  const ref = db.collection('users').doc(userId);
  const snap = await ref.get();
  if (!snap.exists || !isGuide(snap.data())) throw new HttpsError('invalid-argument', 'Only FOLK guides can run residencies');
  const ids = [...new Set(Array.isArray(residencyIds) ? residencyIds.filter((x) => typeof x === 'string' && x && !x.includes('/')) : [])].slice(0, 100);
  for (const id of ids) await needResidency(id);
  await ref.update({ managedResidencyIds: ids, updatedAt: ts() });
  return { success: true, count: ids.length };
};

/** Admin: the FOLK guides, for the "who runs this residency" picker. */
const listGuides = async (uid) => {
  await adminOnly(uid);
  const docs = await loadGuideDocs(db);
  return docs.map((d) => ({
    id: d.id, name: guideLabel(d.data()) || displayName(d.data()), code: d.data().guideCode || '', phone: d.data().phone || '',
    residencyIds: Array.isArray(d.data().managedResidencyIds) ? d.data().managedResidencyIds : [],
  })).sort((a, b) => a.name.localeCompare(b.name));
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
  await audit.auditedUpdate(uid, 'residencies', residencyId, { slug, slugAliases: aliases, updatedAt: ts() });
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

/** This residency's own events (a month back, anything upcoming) with how many scanned in. Counts are for the people who run it. */
const loadResidencyEvents = async (residencyId, tz, now, withCounts) => {
  const snap = await db.collection('events').where('audience', '==', 'residency').get();
  const from = now.getTime() - 30 * 24 * 3600 * 1000;
  const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((e) => e.residencyId === residencyId)
    .map((e) => ({ e, w: eventCheckin.eventWindow(e, tz) })).filter((x) => x.w && x.w.startsAt.getTime() >= from)
    .sort((a, b) => b.w.startsAt - a.w.startsAt).slice(0, 12);
  const counts = withCounts ? await Promise.all(rows.map(({ e }) => db.collection('attendance').where('eventId', '==', e.id).get().then((s) => s.size))) : [];
  return rows.map(({ e, w }, i) => ({
    id: e.id, title: String(e.title || ''), category: e.category || '', location: e.location || '', description: e.description || '',
    startsAt: w.startsAt.toISOString(), open: eventCheckin.isOn(w, now), past: now >= w.closesAt,
    ...(withCounts ? { attended: counts[i] } : {}),
  }));
};

/** Who scanned in to one residency event. For the people who run that residency. */
const getEventAttendance = async (uid, { eventId }) => {
  if (typeof eventId !== 'string' || !eventId || eventId.includes('/')) throw new HttpsError('invalid-argument', 'Missing event');
  const snap = await db.collection('events').doc(eventId).get();
  if (!snap.exists || snap.data().audience !== 'residency' || !snap.data().residencyId) throw new HttpsError('not-found', 'Event not found');
  const ev = { id: snap.id, ...snap.data() };
  const { manage } = await viewerFor(uid, ev.residencyId);
  if (!manage) throw new HttpsError('permission-denied', 'Only the people who run this residency can see who attended');
  const rows = await db.collection('attendance').where('eventId', '==', eventId).get();
  return {
    event: { id: ev.id, title: String(ev.title || ''), date: ev.date || '' },
    attendees: rows.docs.map((d) => { const r = d.data(); return { id: r.userId, name: r.name || 'Unnamed', isVisitor: r.isVisitor === true, method: r.method || '', at: r.createdAt || r.timestamp || null }; })
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
};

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
  const events = await loadResidencyEvents(residencyId, tz, now, manage);

  return {
    residency: {
      id: residency.id, name: residency.name, address: residency.address || '', mapUrl: residency.mapUrl || '', timezone: tz,
      rentFrom: residency.rentFrom ?? null, sharing: residency.sharing || '', forWhom: residency.forWhom || '', contactPhone: residency.contactPhone || '', amenities: Array.isArray(residency.amenities) ? residency.amenities : [],
      coverImage: residency.coverImage || '', about: residency.about || '', gallery: Array.isArray(residency.gallery) ? residency.gallery : [],
      kind: residency.kind === 'classroom' ? 'classroom' : 'residency', active: residency.active !== false, attendancePaused: residency.attendancePaused === true, joinOpen: residency.joinOpen !== false, paused: residency.active === false || residency.attendancePaused === true, checkinOpensMin: residency.checkinOpensMin ?? null, checkinClosesMin: residency.checkinClosesMin ?? null,
      headId: residency.headId || null,
      geoMode: residency.geoMode || 'off', requireOtp: residency.requireOtp === true,
      ...(manage && residency.geo ? { geo: residency.geo } : {}),
      // Members of the residency (anyone who passed viewerFor) see its QR too; they are the ones who scan it.
      slug: residency.slug,
    },
    canManage: manage,
    isAdmin: who.role === 'admin',
    rules: rules.map((r) => ({ id: r.id, title: r.title || '', day: r.day, time: r.time, endTime: r.endTime || '' })),
    upcoming,
    recent,
    away,
    memberCount: members.length,
    events,
    totals: {
      sessions: recent.length,
      averagePresent: recent.length ? Math.round(recent.reduce((n, s) => n + s.present, 0) / recent.length) : 0,
    },
  };
};

/** One residency's summary: member count, next class, who runs it. */
const summarize = async (r, now, guides) => {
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
  return {
    id: r.id, name: r.name, kind: r.kind === 'classroom' ? 'classroom' : 'residency', address: r.address || '', slug: r.slug, active: r.active !== false, timezone: tz,
    memberCount: members.size, nextClass: next ? { date: next.date, title: next.title, startsAt: next.startsAt.toISOString() } : null,
    managers: members.docs.filter((m) => m.data().residencyManage === true).map((m) => displayName(m.data())),
    guides: guides.filter((g) => Array.isArray(g.managedResidencyIds) && g.managedResidencyIds.includes(r.id)).map((g) => ({ id: g.id, name: displayName(g) })),
  };
};

const loadGuides = async () => (await loadGuideDocs(db)).map((d) => ({ id: d.id, ...d.data() }));

/** Residencies for the admin list: each with member count, next class and the guides who run it. */
const listResidencies = async (uid, { now = new Date() } = {}) => {
  await adminOnly(uid);
  const [snap, guides] = await Promise.all([db.collection('residencies').get(), loadGuides()]);
  const out = [];
  for (const d of snap.docs) out.push(await summarize({ id: d.id, ...d.data() }, now, guides));
  return out.sort((a, b) => a.name.localeCompare(b.name));
};

/**
 * Pause or resume class attendance (the QR) for one residency. The admin or a devotee who runs it can do this; it is
 * separate from the residency being active on the website, which only an admin controls.
 */
const setAttendancePaused = async (uid, { residencyId, paused }) => {
  const { manage } = await viewerFor(uid, residencyId);
  if (!manage) throw new HttpsError('permission-denied', 'You cannot change attendance here');
  await needResidency(residencyId);
  await audit.auditedUpdate(uid, 'residencies', residencyId, { attendancePaused: paused === true, updatedAt: ts() });
  return { success: true, paused: paused === true };
};

/**
 * Full / not full. When a residency is full its guide (or the admin) hides the rent and the join button from the website
 * and the Stay page; turning it back on shows them again. Classes, attendance and the people already living there carry on.
 */
const setJoinOpen = async (uid, { residencyId, open }) => {
  const { manage } = await viewerFor(uid, residencyId);
  if (!manage) throw new HttpsError('permission-denied', 'You cannot change this residency');
  await needResidency(residencyId);
  await audit.auditedUpdate(uid, 'residencies', residencyId, { joinOpen: open !== false, updatedAt: ts() });
  return { success: true, joinOpen: open !== false };
};

/** Every residency by name, so a guide can hand a member over to one they do not run. Names only. */
const listResidencyOptions = async (uid) => {
  const who = await loadViewer(uid);
  if (!who || (who.role !== 'admin' && who.role !== 'folks_head')) throw new HttpsError('permission-denied', 'Only an admin or a FOLK guide can do this');
  const snap = await db.collection('residencies').get();
  return snap.docs.filter((d) => d.data().active !== false).map((d) => ({ id: d.id, name: text(d.data().name, 120) })).sort((a, b) => a.name.localeCompare(b.name));
};

/** The residencies the signed-in guide runs (or an ordinary member belongs to), with the same summary. */
const listMyResidencies = async (uid, { now = new Date() } = {}) => {
  const who = await loadViewer(uid);
  if (!who) throw new HttpsError('permission-denied', 'Unknown user');
  const ids = who.role === 'admin' ? null : residencyIdsOf(who);
  if (ids && !ids.length) return [];
  const snap = await db.collection('residencies').get();
  const out = [];
  for (const d of snap.docs) {
    if (ids && !ids.includes(d.id)) continue;
    out.push(await summarize({ id: d.id, ...d.data() }, now, []));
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
      id: r.id, name: text(r.name, 120), kind: r.kind === 'classroom' ? 'classroom' : 'residency', address: text(r.address, 300), mapUrl, timezone: tz,
      // A full residency hides its rent and the join button (its guide or the admin decides); the rest of the page stays.
      joinOpen: r.kind !== 'classroom' && r.joinOpen !== false, rentFrom: r.kind !== 'classroom' && r.joinOpen !== false && Number.isFinite(r.rentFrom) ? r.rentFrom : null,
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
const getResidencyMembers = async (uid, { residencyId, now = new Date() }) => {
  const { manage } = await viewerFor(uid, residencyId);
  const snap = await db.collection('users').where('residencyId', '==', residencyId).get();
  const ids = snap.docs.map((d) => d.id);
  // Activity (classes attended, japa) is for the people who run the residency: its guides and the admin.
  const activity = {};
  if (manage && ids.length) {
    const since = new Date(now.getTime() - COUNT_WINDOW_DAYS * 24 * 3600 * 1000).toISOString();
    const att = await db.collection('class_attendance').where('userId', 'in', ids.slice(0, 200)).where('markedAt', '>=', since).get();
    const cutoff = addDays(partsOf(now, 'Asia/Kolkata').date, -56);
    for (const d of att.docs) {
      const r = d.data();
      const m = /_(\d{4}-\d{2}-\d{2})_/.exec(r.sessionId || '');
      if (!m) continue;
      const a = activity[r.userId] || (activity[r.userId] = { lastClass: '', classes8w: 0 });
      if (m[1] > a.lastClass) a.lastClass = m[1];
      if (m[1] >= cutoff) a.classes8w += 1;
    }
  }
  return snap.docs.map((d) => {
    const u = d.data();
    return {
      id: d.id, name: displayName(u), ...(manage ? { phone: u.phone || '' } : {}), manages: u.residencyManage === true,
      ...(manage ? {
        guideName: u.guideName || '', streak: Number(u.streak) || 0, lastSadhanaDate: u.lastSadhanaDate || '',
        lastClass: (activity[d.id] || {}).lastClass || '', classes8w: (activity[d.id] || {}).classes8w || 0,
      } : {}),
    };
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
  // When this class's check-in opens and closes, so the page can say whether it is still taking attendance.
  let checkin = null;
  try {
    const residency = await needResidency(session.residencyId);
    const tz = safeTz(residency.timezone);
    const [programs, rows] = await Promise.all([sessions.loadPrograms(session.residencyId), sessions.loadSessions(session.residencyId, session.date)]);
    const cls = classesOn(session.date, { rules: classRules(programs, session.residencyId), sessions: rows, residencyId: session.residencyId, tz, history: true }).find((c) => c.id === session.id);
    if (cls) { const w = windowOf(cls, residency); checkin = { opensAt: w.opensAt.toISOString(), closesAt: w.closesAt.toISOString() }; }
  } catch { /* the list still works without it */ }
  const snap = await db.collection('class_attendance').where('sessionId', '==', sessionId).get();
  const rows = snap.docs.map((d) => d.data());
  const homeIds = [...new Set(rows.map((r) => r.homeResidencyId).filter(Boolean))];
  // Whose people are they: the guide stamped when they were marked, else the one on their profile today.
  const guides = new Map();
  await Promise.all([...new Set(rows.filter((r) => !r.guideName).map((r) => r.userId))].slice(0, 300).map(async (id) => {
    const u = await db.collection('users').doc(id).get();
    const d = u.exists ? u.data() : {};
    let g = d.guideName || d.spiritualGuideName || '';
    if (!g && d.guideId) { const gu = await db.collection('users').doc(d.guideId).get(); g = gu.exists ? guideLabel(gu.data()) : ''; }
    if (g) guides.set(id, g);
  }));
  // Mobile numbers only for the people who run this residency (admin or its guides), never for a resident looking in.
  const phones = new Map();
  if (manage) {
    await Promise.all([...new Set(rows.map((r) => r.userId))].slice(0, 500).map(async (id) => {
      const u = await db.collection('users').doc(id).get();
      const p = u.exists ? (u.data().phone || '') : '';
      if (p) phones.set(id, String(p));
    }));
  }
  const homes = new Map((await Promise.all(homeIds.map((id) => sessions.loadResidency(id)))).filter(Boolean).map((r) => [r.id, r.name]));
  return {
    session: { id: session.id, date: session.date, title: session.title || '', status: session.status },
    checkin,
    canManage: manage,
    present: rows.map((r) => ({
      userId: r.userId, name: r.name || 'Unnamed', phone: phones.get(r.userId) || '', guideName: r.guideName || guides.get(r.userId) || '', isVisitor: r.isVisitor === true, source: r.source || '', method: r.method || '',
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
    await audit.auditedUpdate(uid, 'weekly_programs', ref.id, doc);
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
 * One FOLK member, end to end, for the people who look after them: profile, family, japa, classes, events, yatras and
 * the guide's follow-up notes. An admin sees any member; a devotee (guide) sees their own members and the members of
 * the residencies they run. Nobody else, and a member sees their own page through the normal app.
 */
const getMemberProfile = async (uid, { memberId, now = new Date() }) => {
  if (typeof memberId !== 'string' || !memberId || memberId.includes('/')) throw new HttpsError('invalid-argument', 'Missing member');
  const who = await loadViewer(uid);
  if (!who || (who.role !== 'admin' && who.role !== 'folks_head')) throw new HttpsError('permission-denied', 'Only an admin or a devotee can open a member profile');
  const snap = await db.collection('users').doc(memberId).get();
  if (!snap.exists) throw new HttpsError('not-found', 'Member not found');
  const u = snap.data();
  const mine = u.guideId === uid || (!!u.residencyId && residencyIdsOf(who).includes(u.residencyId));
  if (who.role !== 'admin' && !mine) throw new HttpsError('permission-denied', 'This member is not in your residencies or under your guidance');

  const str = (v, n = 200) => (typeof v === 'string' ? v.slice(0, n) : '');
  const iso = (v) => { const d = v && typeof v.toDate === 'function' ? v.toDate() : v ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null; };
  const [logsSnap, classSnap, eventSnap, tripSnap, followSnap, resSnap, sevaSnap, staySnap] = await Promise.all([
    db.collection('sadhana_logs').where('userId', '==', memberId).get(),
    db.collection('class_attendance').where('userId', '==', memberId).get(),
    db.collection('attendance').where('userId', '==', memberId).get(),
    db.collection('trip_registrations').where('userId', '==', memberId).get(),
    db.collection('followups').where('memberId', '==', memberId).get(),
    u.residencyId ? sessions.loadResidency(u.residencyId) : Promise.resolve(null),
    db.collection('seva_registrations').where('userId', '==', memberId).get(),
    db.collection('stays').where('userId', '==', memberId).get(),
  ]);

  const logs = logsSnap.docs.map((d) => d.data()).filter((l) => l.date)
    .sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 45)
    .map((l) => ({ date: String(l.date).slice(0, 10), rounds: Number(l.roundsCompleted) || 0, target: Number(l.target) || 0, completed: l.completed === true }));

  const cutoff = addDays(partsOf(now, 'Asia/Kolkata').date, -56);
  const classRows = classSnap.docs.map((d) => d.data()).map((r) => ({ r, date: (/_(\d{4}-\d{2}-\d{2})_/.exec(r.sessionId || '') || [])[1] || '' })).filter((x) => x.date)
    .sort((a, b) => b.date.localeCompare(a.date));
  const resNames = new Map();
  for (const id of new Set(classRows.slice(0, 20).map((x) => x.r.residencyId).filter(Boolean))) { const r = await sessions.loadResidency(id); if (r) resNames.set(id, r.name); }

  const eventDocs = eventSnap.docs.map((d) => d.data()).sort((a, b) => String(iso(b.createdAt || b.timestamp) || '').localeCompare(String(iso(a.createdAt || a.timestamp) || ''))).slice(0, 10);
  const eventTitles = new Map();
  for (const id of new Set(eventDocs.map((e) => e.eventId).filter(Boolean))) { const e = await db.collection('events').doc(id).get(); if (e.exists) eventTitles.set(id, str(e.data().title, 120)); }

  return {
    member: {
      id: memberId, name: displayName(u), photo: str(u.photo || u.photoURL || u.profileImage, 600), role: u.role || 'devotee',
      email: str(u.email, 120), phone: str(u.phone, 20), dob: str(u.dob, 12),
      occupation: str(u.occupation, 80), qualification: str(u.qualification, 80), college: str(u.college, 120), studyYear: str(u.studyYear, 30),
      city: str(u.city, 60), state: str(u.state, 60), country: str(u.country, 60), center: str(u.center, 80), address: str(u.address, 200),
      fatherName: str(u.fatherName, 80), fatherPhone: str(u.fatherPhone, 20), spouseId: str(u.spouseId, 60),
      level: str(u.level, 30), stage: str(u.stage, 20), guideId: u.guideId || null, guideName: str(u.guideName, 80), guidePhone: str(u.guidePhone, 20),
      residency: resSnap ? { id: resSnap.id, name: resSnap.name } : null, joinedAt: iso(u.createdAt),
    },
    japa: { streak: Number(u.streak) || 0, longestStreak: Number(u.longestStreak) || 0, score: Number(u.score) || 0, target: Number(u.sadhanaTarget) || 16, lastDate: str(u.lastSadhanaDate, 12), logs,
      totalDays: logsSnap.docs.filter((d) => d.data().date).length, totalRounds: logsSnap.docs.reduce((n, d) => n + (Number(d.data().roundsCompleted) || 0), 0) },
    classes: {
      last8Weeks: classRows.filter((x) => x.date >= cutoff).length, total: classRows.length, lastDate: classRows[0] ? classRows[0].date : '',
      recent: classRows.slice(0, 20).map((x) => ({ date: x.date, residency: resNames.get(x.r.residencyId) || '', visitor: x.r.isVisitor === true })),
    },
    events: { total: eventSnap.size, recent: eventDocs.map((e) => ({ title: eventTitles.get(e.eventId) || 'Event', at: iso(e.createdAt || e.timestamp) })) },
    yatras: tripSnap.docs.map((d) => d.data()).sort((a, b) => String(iso(b.createdAt) || '').localeCompare(String(iso(a.createdAt) || ''))).slice(0, 20)
      .map((t) => ({ title: str(t.tripTitle, 120), status: t.status || '', seats: Number(t.seats) || 1, amountDue: Number(t.amountDue) || 0, mode: t.paymentMode || '' })),
    followUps: followSnap.docs.map((d) => d.data()).sort((a, b) => String(iso(b.createdAt) || '').localeCompare(String(iso(a.createdAt) || ''))).slice(0, 6)
      .map((f) => ({ note: str(f.note, 400), channel: str(f.channel, 20), guideName: str(f.guideName, 80), at: iso(f.createdAt) })),
    nextFollowUpDate: str(u.nextFollowUpDate, 12),
    sevas: sevaSnap.docs.map((d) => d.data()).sort((a, b) => String(iso(b.createdAt) || '').localeCompare(String(iso(a.createdAt) || ''))).slice(0, 20)
      .map((v) => ({ title: str(v.sevaTitle, 120) || 'Volunteer seva', status: v.status || 'registered', at: iso(v.createdAt) })),
    stays: staySnap.docs.map((d) => d.data()).sort((a, b) => String(b.startDate || '').localeCompare(String(a.startDate || ''))).slice(0, 10)
      .map((st) => ({ residency: str(st.residencyName, 120), status: st.status || '', startDate: str(st.startDate, 12), endDate: str(st.endDate, 12), monthlyRent: Number(st.monthlyRent) || 0 })),
  };
};

/**
 * FOLK class attendance of a FOLK guide's members, for the "My members" care page: for each member, their most
 * recent FOLK class and how many classes they came to in the last 8 weeks. A guide sees only the people they guide;
 * an admin may look at any guide.
 */
/**
 * "How was the last class?" for the dashboard: for each residency the viewer runs (an admin: all), the most recent class
 * that has started, how many FOLK members came (visitors from other residencies counted separately), and, for a guide,
 * how many of THEIR members were there. Names and numbers stay in the residency's own attendance page.
 */
const getLastClassSummary = async (uid, { now = new Date() } = {}) => {
  const who = await loadViewer(uid);
  if (!who || (who.role !== 'admin' && who.role !== 'folks_head')) throw new HttpsError('permission-denied', 'Only an admin or a FOLK guide can see this');
  const ids = who.role === 'admin' ? null : residencyIdsOf(who);
  if (ids && !ids.length) return { residencies: [] };
  const resSnap = await db.collection('residencies').get();
  const mineSnap = await db.collection('users').where('guideId', '==', uid).get();
  const myIds = new Set(mineSnap.docs.map((d) => d.id).filter((id) => id !== uid));
  const since = new Date(now.getTime() - COUNT_WINDOW_DAYS * 24 * 3600 * 1000).toISOString();
  const out = [];
  for (const d of resSnap.docs) {
    if (ids && !ids.includes(d.id)) continue;
    const residency = { id: d.id, ...d.data() };
    const tz = safeTz(residency.timezone);
    const today = partsOf(now, tz).date;
    const [programs, sessionRows, attSnap] = await Promise.all([
      sessions.loadPrograms(d.id),
      sessions.loadSessions(d.id, addDays(today, -COUNT_WINDOW_DAYS)),
      db.collection('class_attendance').where('residencyId', '==', d.id).where('markedAt', '>=', since).get(),
    ]);
    const ctx = { rules: classRules(programs, d.id), sessions: sessionRows, residencyId: d.id, tz, history: true };
    let last = null;
    for (let i = 0; i <= 60 && !last; i += 1) {
      const started = classesOn(addDays(today, -i), ctx).filter((c) => c.status === 'scheduled' && c.startsAt <= now).sort((a, b) => b.startsAt - a.startsAt);
      if (started.length) last = started[0];
    }
    const base = { id: d.id, name: residency.name || '', kind: residency.kind === 'classroom' ? 'classroom' : 'residency' };
    if (!last) { out.push({ ...base, last: null }); continue; }
    const rows = attSnap.docs.map((x) => x.data()).filter((r) => r.sessionId === last.id);
    out.push({
      ...base,
      last: {
        sessionId: last.id, date: last.date, title: last.title || '', startsAt: last.startsAt.toISOString(),
        present: rows.length, visitors: rows.filter((r) => r.isVisitor).length, newMembers: rows.filter((r) => r.source === 'new-member').length,
        mine: myIds.size ? { attended: rows.filter((r) => myIds.has(r.userId)).length, total: myIds.size } : null,
      },
    });
  }
  out.sort((a, b) => String((b.last && b.last.startsAt) || '').localeCompare(String((a.last && a.last.startsAt) || '')) || a.name.localeCompare(b.name));
  return { residencies: out };
};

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
  getLastClassSummary, getMembersClassActivity, getMemberProfile, getEventAttendance, listPublicResidencies, saveResidency, assignResidency, setResidencyGuides, setGuideResidencies, listGuides, listMyResidencies, listResidencyOptions, setAttendancePaused, setJoinOpen, listResidencies, getResidencyOverview, getResidencyMembers, getClassAttendance,
  markClassAttendanceManual, removeClassAttendance, ensureClassSession, saveClassRule, deleteClassRule,
  rotateResidencySlug, exportClassAttendance,
};
