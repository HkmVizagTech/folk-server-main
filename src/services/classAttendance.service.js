'use strict';

/**
 * Public class check-in: what the page behind a residency's QR does.
 *
 *   getCheckinContext  what does this scan mean right now? (open / no class / cancelled ...), who is this device?
 *   lookupAttendee     is this phone number a known FOLK member? (masked name only)
 *   submitCheckin      mark a member present; a first-time member is registered from the form in the same call
 *
 * These are reachable WITHOUT a login. Safety rests on: the schedule window (classSchedule), one row per member
 * per class (unique id), validated input, rate limits, and never returning anything but a masked first name.
 */
const crypto = require('crypto');
const { db, admin } = require('../config/firebase');
const env = require('../config/env');
const { HttpsError } = require('../utils/errors');
const { normalizePhone: digitsToPhone, isValidIndianPhone } = require('../utils/phone');
// A phone number is typed text: digits with the usual spaces, dashes, brackets and a leading +. Anything else (objects,
// arrays, SQL, scripts) is not a number at all.
const normalizePhone = (raw) => (typeof raw === 'string' && /^[+\d\s().-]{6,25}$/.test(raw) ? digitsToPhone(raw) : '');
const { guideLabel, isGuide, loadGuideDocs, matchGuideByName } = require('../utils/guideLabel');
const deviceToken = require('../utils/deviceToken');
const { checkinState } = require('./classSession.service');
const otpService = require('./otp.service');
const eventCheckin = require('./eventCheckin');
const log = require('../utils/logger').create('checkin');

const ts = () => admin.firestore.FieldValue.serverTimestamp();
const isAlreadyExists = (e) => e && (e.code === 6 || e.code === 'already-exists');

let secret = env.attendance.tokenSecret;
if (!secret) secret = deviceToken.randomSecret();

const STUDY_YEARS = ['1st year', '2nd year', '3rd year', '4th year', '5th year', 'Postgraduate', 'Working', 'Other'];
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

// ------------------------------------------------------------- small helpers
const str = (v, max) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');
const displayName = (u) => str(u && (u.name || u.fullName || u.displayName), 80);
const firstName = (u) => displayName(u).split(' ')[0] || 'friend';

/** "Ravi Kumar" -> "Ravi K."; the page shows this so a number cannot be turned into a full name. */
const maskName = (u) => {
  const parts = displayName(u).split(' ').filter(Boolean);
  if (!parts.length) return 'a FOLK member';
  return parts.length === 1 ? parts[0] : `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
};

const guestId = (phone) => `guest_${crypto.createHash('sha256').update(phone).digest('hex').slice(0, 24)}`;
const ipHash = (context) => {
  const ip = context && context.rawRequest && context.rawRequest.ip;
  return ip ? crypto.createHmac('sha256', secret).update(String(ip)).digest('hex').slice(0, 16) : null;
};
const cleanDeviceId = (v) => (typeof v === 'string' && DEVICE_ID_RE.test(v) ? v : null);

// ---------------------------------------------------------------- location
const toRad = (d) => (d * Math.PI) / 180;
/** Metres between two points on Earth (haversine). */
const distanceM = (a, b) => {
  const h = Math.sin(toRad(b.lat - a.lat) / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(toRad(b.lng - a.lng) / 2) ** 2;
  return Math.round(2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h))));
};
const cleanGeo = (g) => (g && Number.isFinite(g.lat) && Number.isFinite(g.lng) && Math.abs(g.lat) <= 90 && Math.abs(g.lng) <= 180 ? { lat: g.lat, lng: g.lng } : null);
const geoRule = (residency) => {
  const g = residency.geo;
  const ok = g && Number.isFinite(g.lat) && Number.isFinite(g.lng) && Number.isFinite(g.radiusM) && g.radiusM > 0;
  const mode = ok && ['flag', 'block'].includes(residency.geoMode) ? residency.geoMode : 'off';
  return { mode, centre: ok ? { lat: g.lat, lng: g.lng } : null, radiusM: ok ? g.radiusM : 0 };
};

// Phone-number guessing: how many DIFFERENT numbers one device may try per hour.
const PROBE_LIMIT = 8;
const PROBE_WINDOW = 60 * 60 * 1000;
const probes = new Map();
const noteProbe = (key, phone, now = Date.now()) => {
  const seen = probes.get(key) || new Map();
  for (const [p, t] of seen) if (now - t > PROBE_WINDOW) seen.delete(p);
  if (!seen.has(phone) && seen.size >= PROBE_LIMIT) {
    throw new HttpsError('resource-exhausted', 'Too many different numbers tried. Please ask a volunteer to check you in.');
  }
  seen.set(phone, now);
  probes.set(key, seen);
};
setInterval(() => { const now = Date.now(); for (const [k, m] of probes) { for (const [p, t] of m) if (now - t > PROBE_WINDOW) m.delete(p); if (!m.size) probes.delete(k); } }, 10 * 60 * 1000).unref();

// ------------------------------------------------------------------ people
const snapUser = (snap) => ({ id: snap.id, ...snap.data() });

const loadUser = async (id) => {
  if (typeof id !== 'string' || !id || id.includes('/')) return null;
  const snap = await db.collection('users').doc(id).get();
  return snap.exists ? snapUser(snap) : null;
};

/** The member who owns this phone, same lookups the OTP login uses (indexed fields only). */
const findMemberByPhone = async (phone) => {
  const e164 = `+${phone}`;
  const local = phone.slice(2);
  const pretty = `+91 ${local.slice(0, 5)} ${local.slice(5)}`;
  const lookups = [['phoneNormalized', phone], ['phone', phone], ['phone', e164], ['phone', local], ['phone', pretty]];
  const snaps = await Promise.all(lookups.map(([f, v]) => db.collection('users').where(f, '==', v).limit(5).get()));
  const found = new Map();
  for (const snap of snaps) for (const d of snap.docs) if (digitsToPhone(d.data().phone) === phone) found.set(d.id, snapUser(d));
  if (!found.size) return null;
  // Several profiles on one number: prefer one already placed in a residency, then a stable order.
  return [...found.values()].sort((a, b) => (!!b.residencyId - !!a.residencyId) || a.id.localeCompare(b.id))[0];
};

/** Who is this scanner without being told a phone number: a signed-in member, or a remembered device. */
const identify = async (context, token) => {
  if (context && context.auth && context.auth.uid) {
    const u = await loadUser(context.auth.uid);
    if (u) return { user: u, source: 'login' };
  }
  const id = deviceToken.verify(secret, token);
  if (id) {
    const u = await loadUser(id);
    if (u) return { user: u, source: 'device-token' };
  }
  return null;
};

/** FOLK guides (devotees with the folks_head role), this residency's own first. Names only. */
const listGuides = async (residencyId) => {
  const docs = await loadGuideDocs(db);
  return docs.map(snapUser).filter((g) => displayName(g))
    .sort((a, b) => ((b.residencyId === residencyId) - (a.residencyId === residencyId)) || displayName(a).localeCompare(displayName(b)))
    .map((g) => ({ id: g.id, name: guideLabel(g) || displayName(g) }));
};

/**
 * The details the Vaikuntham app already holds for its signed-in user (it vouches for them with the integration key):
 * name, phone and the user's own spiritual guide. College and year are optional because the app has neither.
 */
const cleanAppProfile = (p) => {
  const profile = p && typeof p === 'object' ? p : {};
  const name = str(profile.name, 80);
  if (name.length < 2) throw new HttpsError('invalid-argument', 'The app profile has no name');
  return {
    name, college: str(profile.college, 120),
    studyYear: STUDY_YEARS.includes(profile.studyYear) ? profile.studyYear : '',
    spiritualGuideName: str(profile.spiritualGuideName, 80), spiritualGuidePhone: str(profile.spiritualGuidePhone, 20),
    appUserId: str(profile.appUserId, 30),
  };
};

/** The guide to show next to a person: their FOLK guide, else the spiritual guide they gave in the app. */
const guideNameOf = (u) => str((u && (u.guideName || u.spiritualGuideName)) || '', 80);

const cleanProfile = async (p) => {
  const profile = p && typeof p === 'object' ? p : {};
  const name = str(profile.name, 80);
  if (name.length < 2) throw new HttpsError('invalid-argument', 'Please enter your name');
  // College and year are optional: the Vaikuntham app does not have them, so they are not required here either.
  const college = str(profile.college, 120);
  const studyYear = STUDY_YEARS.includes(profile.studyYear) ? profile.studyYear : '';
  let guide = null;
  if (typeof profile.guideId === 'string' && profile.guideId && profile.guideId !== 'none') {
    const g = await loadUser(profile.guideId);
    // Only a real FOLK guide may be picked: the form must not be a way to point a member at any account.
    if (!isGuide(g)) throw new HttpsError('invalid-argument', 'Please choose a guide from the list');
    guide = { guideId: g.id, guideName: guideLabel(g) || displayName(g), guidePhone: str(g.phone, 20) };
  }
  return { name, college, studyYear, guide };
};

/** The app gives the member's guide as a typed name: find that FOLK guide so the member really is theirs. */
const guideFromName = async (name) => {
  if (!name) return null;
  const g = matchGuideByName(name, (await loadGuideDocs(db)).map(snapUser));
  return g ? { guideId: g.id, guideName: guideLabel(g) || displayName(g), guidePhone: str(g.phone, 20) } : null;
};

const createGuest = async (phone, p, residency) => {
  const id = guestId(phone);
  if (!p.guide && p.spiritualGuideName) p = { ...p, guide: await guideFromName(p.spiritualGuideName) };
  const doc = {
    uid: id, name: p.name, phone: `+${phone}`, phoneNormalized: phone, role: 'devotee', stage: 'new',
    college: p.college, studyYear: p.studyYear, center: residency.name || '',
    ...(p.guide || {}),
    ...(p.spiritualGuideName ? { spiritualGuideName: p.spiritualGuideName, spiritualGuidePhone: p.spiritualGuidePhone || '' } : {}),
    metadata: { source: p.appUserId ? 'vaikuntham-app' : 'residency-qr', residencyId: residency.id, ...(p.appUserId ? { appUserId: p.appUserId } : {}) },
    createdAt: ts(), updatedAt: ts(),
  };
  try { await db.collection('users').doc(id).create(doc); } catch (e) { if (!isAlreadyExists(e)) throw e; }
  return loadUser(id);
};

// ------------------------------------------------------------ public shapes
const sessionView = (s) => s && ({ id: s.id, date: s.date, title: s.title, note: s.note, startsAt: s.startsAt, endsAt: s.endsAt, opensAt: s.opensAt, closesAt: s.closesAt });
const classView = (c) => c && ({ date: c.date, title: c.title, startsAt: c.startsAt, endsAt: c.endsAt });

const publicState = (r) => ({
  state: r.state,
  ...(r.residencyDoc ? { geoMode: geoRule(r.residencyDoc).mode, requireOtp: r.residencyDoc.requireOtp === true } : {}),
  ...(r.residencyDoc ? { residency: { name: r.residencyDoc.name || '', address: r.residencyDoc.address || '', mapUrl: r.residencyDoc.mapUrl || '', timezone: r.residencyDoc.timezone || 'Asia/Kolkata' } } : {}),
  ...(r.session ? { session: sessionView(r.session) } : {}),
  ...(r.nextClass ? { nextClass: classView(r.nextClass) } : {}),
  ...(r.note ? { note: r.note } : {}),
  ...(r.opensAt ? { opensAt: r.opensAt } : {}),
  ...(r.closesAt ? { closesAt: r.closesAt } : {}),
});

const attendanceRef = (sessionId, userId) => db.collection('class_attendance').doc(`${sessionId}_${userId}`);

// --------------------------------------------------------------- endpoints
const getCheckinContext = async (data, context, { now = new Date() } = {}) => {
  const r = await checkinState(data && data.slug, now);
  const out = publicState(r);
  // Events of this residency that are taking attendance now: the same QR marks them, separately from the class.
  const events = await eventCheckin.loadOpenEvents(r.residencyDoc, now);
  const classOpen = r.state === 'OPEN';
  if (events.length) out.events = events.map(eventCheckin.eventView);
  if (!classOpen && !events.length) return out;
  if (!classOpen) out.eventOnly = true;
  const [guides, who] = await Promise.all([listGuides(r.residencyDoc.id), identify(context, data.deviceToken)]);
  out.guides = guides;
  out.state = 'OPEN';
  if (who) {
    out.knownPerson = { firstName: firstName(who.user), source: who.source };
    const classDone = !classOpen || (await attendanceRef(r.session.id, who.user.id).get()).exists;
    const eventsDone = (await Promise.all(events.map((e) => eventCheckin.hasMarked(e, who.user.id)))).every(Boolean);
    out.alreadyMarked = classDone && eventsDone;
  }
  return out;
};

const lookupAttendee = async (data, context, { now = new Date() } = {}) => {
  const phone = normalizePhone(data && data.phone);
  if (!isValidIndianPhone(phone)) throw new HttpsError('invalid-argument', 'Please enter a valid 10-digit mobile number');
  const r = await checkinState(data.slug, now);
  if (r.state === 'NOT_FOUND') throw new HttpsError('not-found', 'This QR is not active');
  // With OTP on, the number must be proven first: a stranger then learns nothing about whose number it is.
  if (r.residencyDoc && r.residencyDoc.requireOtp === true && !deviceToken.verifyProof(secret, data.otpProof, phone, now.getTime())) {
    throw new HttpsError('permission-denied', 'Please verify this number with the code sent on WhatsApp');
  }
  noteProbe(cleanDeviceId(data.deviceId) || ipHash(context) || 'anon', phone, now.getTime());
  const member = await findMemberByPhone(phone);
  return member ? { found: true, maskedName: maskName(member) } : { found: false };
};

const submitCheckin = async (data, context, { now = new Date(), trusted = false } = {}) => {
  const d = data && typeof data === 'object' ? data : {};
  const r = await checkinState(d.slug, now);
  if (r.state === 'NOT_FOUND') throw new HttpsError('not-found', 'This QR is not active');
  const residency = r.residencyDoc;
  const classOpen = r.state === 'OPEN';
  const events = await eventCheckin.loadOpenEvents(residency, now);
  // Not an error: the page shows the same "no class today / cancelled / closed" message as on load.
  if (!classOpen && !events.length) return { status: 'unavailable', ...publicState(r) };

  // Where is this person? 'block' refuses a scan from outside the centre; 'flag' records it for the preacher to review.
  const rule = geoRule(residency);
  const geo = cleanGeo(d.geo);
  let dist = null;
  let flagged = false;
  if (rule.mode !== 'off') {
    if (geo) dist = distanceM(rule.centre, geo);
    const outside = dist === null || dist > rule.radiusM;
    if (rule.mode === 'block' && dist === null) return { status: 'needs-location', ...publicState(r) };
    if (rule.mode === 'block' && outside) return { status: 'too-far', distanceM: dist, radiusM: rule.radiusM, ...publicState(r) };
    flagged = outside;
  }

  let user = null;
  let source = null;
  const rawPhone = typeof d.phone === 'string' || typeof d.phone === 'number' ? String(d.phone) : '';
  if (rawPhone) {
    const phone = normalizePhone(rawPhone);
    if (!isValidIndianPhone(phone)) throw new HttpsError('invalid-argument', 'Please enter a valid 10-digit mobile number');
    // OTP on: any check-in that goes by phone number must carry a fresh proof for exactly this number.
    if (!trusted && residency.requireOtp === true && !deviceToken.verifyProof(secret, d.otpProof, phone, now.getTime())) {
      return { status: 'needs-otp', ...publicState(r) };
    }
    noteProbe(cleanDeviceId(d.deviceId) || ipHash(context) || 'anon', phone, now.getTime());
    user = await findMemberByPhone(phone);
    if (user) {
      source = trusted ? 'vaikuntham-app' : 'phone';
      // A known person who has no guide on file gets the one the app holds, so the roll shows who guides them.
      const sg = trusted ? cleanAppProfile(d.profile).spiritualGuideName : '';
      if (sg && !guideNameOf(user)) await db.collection('users').doc(user.id).update({ spiritualGuideName: sg, updatedAt: ts() });
      if (sg && !guideNameOf(user)) user = { ...user, spiritualGuideName: sg };
      // No FOLK guide on file but the app names one: link them to that guide.
      if (!user.guideId && (sg || user.spiritualGuideName)) {
        const g = await guideFromName(sg || user.spiritualGuideName);
        if (g) { await db.collection('users').doc(user.id).update({ ...g, updatedAt: ts() }); user = { ...user, ...g }; }
      }
    } else if (!d.profile) return { status: 'needs-profile', ...publicState(r), guides: await listGuides(residency.id) };
    else {
      user = await createGuest(phone, trusted ? cleanAppProfile(d.profile) : await cleanProfile(d.profile), residency);
      source = trusted ? 'vaikuntham-app' : 'new-member';
    }
  } else {
    const who = await identify(context, d.deviceToken);
    if (!who) throw new HttpsError('invalid-argument', 'Please enter your mobile number');
    ({ user, source } = who);
  }

  const home = user.residencyId || null;
  const isVisitor = !!home && home !== residency.id;
  const device = cleanDeviceId(d.deviceId);
  const ip = ipHash(context);

  // 1) The weekly class, when one is on.
  let classStatus = null;
  if (classOpen) {
    const row = {
      sessionId: r.session.id, residencyId: residency.id, userId: user.id, name: displayName(user),
      homeResidencyId: home, isVisitor, guideName: guideNameOf(user),
      method: trusted ? 'vaikuntham-app' : 'residency-qr', source, markedAt: ts(), deviceId: device, ipHash: ip, flagged,
      ...(dist !== null ? { distanceM: dist } : {}),
    };
    classStatus = 'marked';
    try { await attendanceRef(r.session.id, user.id).create(row); } catch (e) {
      if (!isAlreadyExists(e)) throw e;
      classStatus = 'already-marked';
    }
    if (classStatus === 'marked') log.info(`${user.id} present at ${r.session.id} (${source})`);
  }
  // 2) Each event of this residency that is on: its own attendance record, so class and event are counted apart.
  const eventResults = [];
  for (const ev of events) {
    const st = await eventCheckin.markEvent(ev, user, { residency, source, isVisitor, home });
    if (st === 'marked') log.info(`${user.id} present at event ${ev.id} (${source})`);
    eventResults.push({ ...eventCheckin.eventView(ev), status: st });
  }
  const anyNew = classStatus === 'marked' || eventResults.some((e) => e.status === 'marked');
  return {
    status: anyNew ? 'marked' : 'already-marked', firstName: firstName(user), isVisitor,
    ...(classOpen ? { session: sessionView(r.session), classStatus } : {}),
    events: eventResults,
    residency: { name: residency.name || '' }, deviceToken: deviceToken.sign(secret, user.id, now.getTime()),
  };
};

/**
 * A scan made inside the Vaikuntham app. The app's server vouches for the person (name, phone, spiritual guide), so
 * there is no form and no OTP: a new person is created from those details, a known one is simply marked present.
 */
const submitAppCheckin = async (data, context, opts = {}) => {
  const d = data && typeof data === 'object' ? data : {};
  if (!d.phone) throw new HttpsError('invalid-argument', 'The app profile has no mobile number');
  return submitCheckin({ slug: d.slug, phone: d.phone, profile: d.profile, deviceId: d.deviceId, geo: d.geo }, context, { ...opts, trusted: true });
};

/** Send the WhatsApp code that proves a phone number, only for a residency that asks for it and only while class is on. */
const sendCheckinOtp = async (data, context, { now = new Date() } = {}) => {
  const phone = normalizePhone(data && data.phone);
  if (!isValidIndianPhone(phone)) throw new HttpsError('invalid-argument', 'Please enter a valid 10-digit mobile number');
  const r = await checkinState(data.slug, now);
  const eventsOn = r.residencyDoc ? await eventCheckin.loadOpenEvents(r.residencyDoc, now) : [];
  if ((r.state !== 'OPEN' && !eventsOn.length) || r.residencyDoc.requireOtp !== true) throw new HttpsError('failed-precondition', 'A code is not needed right now');
  const code = otpService.generateOTP();
  const issued = await otpService.issueOTP(phone, code);
  if (!issued.ok) throw new HttpsError('resource-exhausted', issued.reason);
  const delivered = await otpService.sendOTP(phone, code);
  if (otpService.isConfigured() && !delivered) {
    await otpService.clearOTP(phone);
    throw new HttpsError('unavailable', 'Could not send the code right now. Please try again, or ask a volunteer to check you in.');
  }
  return { sent: delivered, ttlSeconds: otpService.OTP_TTL_MS / 1000, ...(env.isDevelopment && !otpService.isConfigured() ? { devCode: code } : {}) };
};

const verifyCheckinOtp = async (data, context, { now = new Date() } = {}) => {
  const phone = normalizePhone(data && data.phone);
  if (!isValidIndianPhone(phone)) throw new HttpsError('invalid-argument', 'Please enter a valid 10-digit mobile number');
  const r = await checkinState(data.slug, now);
  if (r.state === 'NOT_FOUND' || r.state === 'REPLACED') throw new HttpsError('not-found', 'This QR is not active');
  const res = await otpService.verifyOTP(phone, data.otp);
  if (!res.ok) throw new HttpsError('invalid-argument', res.reason);
  return { otpProof: deviceToken.signProof(secret, phone, now.getTime()) };
};

module.exports = {
  getCheckinContext, lookupAttendee, submitCheckin, submitAppCheckin, sendCheckinOtp, verifyCheckinOtp,
  findMemberByPhone, createGuest, cleanAppProfile, guideNameOf,
  _test: { distanceM, maskName, signProof: (phone, t) => deviceToken.signProof(secret, phone, t), guestId, noteProbe, probes, sign: (id, t) => deviceToken.sign(secret, id, t), PROBE_LIMIT },
};
