/**
 * Who may read and write what through the browser data API (/db).
 *
 * A line-by-line port of folk-client/firestore.rules, which stopped applying
 * once the data moved to Postgres. `before` / `after` are plain JSON
 * documents (null when missing), like `resource.data` / `request.resource.data`.
 * Anything not listed here is denied. Server handlers use `db` directly and
 * are not affected by these checks (same as the Admin SDK before).
 */
const { toJson } = require('./pgstore');

const ROOT_ADMIN_UID = 'wRbvUaFiBOYeXEEtF8OuXnzGWXs2';

// Who an event is for. 'all' is public (it also appears on folkvizag.org);
// 'mine' is the circle of members a FOLK guide looks after; 'residents' is
// the FOLK residency. Anything else is refused.
const EVENT_AUDIENCES = ['all', 'mine', 'residents', 'residency'];

// A member's journey stage, matching the client's stageOf() (one shared module).
const { stageOf } = require('../utils/stages');

// Profile fields only the team sets (guide, stage, follow-up bookkeeping).
const STAFF_MANAGED_FIELDS = ['stage', 'level', 'guideId', 'guideName', 'guidePhone',
  'nextFollowUpDate', 'lastFollowUpAt', 'lastFollowUpNote', 'modules', 'residencyId', 'residencyManage', 'managedResidencyIds'];

// Fields only an admin may write, for anyone (a FOLK guide cannot move a member to another residency, nor
// grant schedule rights): the member's home residency, the right to manage its schedule, and `modules`.
const ADMIN_ONLY_USER_FIELDS = ['modules', 'residencyId', 'residencyManage', 'managedResidencyIds', 'phoneLogin'];

/**
 * Every residency this person belongs to or runs: their home residency plus the ones an admin put in their
 * `managedResidencyIds` (a FOLK guide can run several). Works on a /db ctx or a users document.
 */
const residencyIdsOf = (who) => {
  if (!who) return [];
  const ids = new Set(Array.isArray(who.managedResidencyIds) ? who.managedResidencyIds.filter((x) => typeof x === 'string' && x) : []);
  if (who.residencyId) ids.add(who.residencyId);
  return [...ids];
};

// `modules` = the app sections an admin has switched on for a member. Only admins may write it
// (it is also in STAFF_MANAGED_FIELDS so a member cannot touch it on their own profile).

const TRIP_STAFF_FIELDS = ['status', 'staffNotes', 'updatedAt',
  'cashCollected', 'cashAmount', 'cashCollectedAt', 'cashCollectedBy', 'cashLog'];

// What a devotee may fill in about their own booking after it is made.
// Booking is kept short so a seat can be taken in seconds; these are the
// details the team needs afterwards to buy tickets. Deliberately excludes
// seats, status and anything to do with payment.
const TRIP_OWNER_DETAIL_FIELDS = ['travellers', 'emergencyContact', 'pickup', 'travellerNotes', 'updatedAt'];

const ID_TYPES = ['aadhaar', 'pan', 'passport', 'voter', 'driving', 'student', 'other'];

/** One traveller's details, as typed by the devotee. */
const validTraveller = (t) => {
  if (t === null || typeof t !== 'object' || Array.isArray(t)) return false;
  const str = (v, max) => v === undefined || v === null || v === '' || (typeof v === 'string' && v.length <= max);
  if (!str(t.name, 80) || !str(t.gender, 20) || !str(t.idNumber, 40) || !str(t.relation, 40)) return false;
  // Student details: most FOLK members are at college, and the team uses
  // these to group boys and to plan the next campus visit.
  if (!str(t.college, 120) || !str(t.course, 80) || !str(t.year, 24)) return false;
  if (t.idType !== undefined && t.idType !== null && t.idType !== '' && !ID_TYPES.includes(t.idType)) return false;
  if (t.age !== undefined && t.age !== null && t.age !== '') {
    const n = Number(t.age);
    if (!Number.isFinite(n) || n < 1 || n > 120) return false;
  }
  return true;
};

const same = (a, b) => JSON.stringify(toJson(a) ?? null) === JSON.stringify(toJson(b) ?? null);
const keysOf = (d) => Object.keys(d || {});
const affectedKeys = (before, after) => {
  const keys = new Set([...keysOf(before), ...keysOf(after)]);
  return [...keys].filter((k) => !same((before || {})[k], (after || {})[k]));
};
const hasOnly = (keys, allowed) => keys.every((k) => allowed.includes(k));
const hasAny = (keys, list) => keys.some((k) => list.includes(k));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const signedIn = (ctx) => !!ctx.uid;
// A member creating their own profile starts with an empty chanting record.
const freshSadhanaSummary = (u) => ['streak', 'longestStreak', 'score'].every((k) => u[k] === undefined || u[k] === 0);
/** A FOLK guide's own member: guided by them, or living in a residency they run. */
const guideOwnsMember = (ctx, u) => !!u && (u.guideId === ctx.uid || (!!u.residencyId && residencyIdsOf(ctx).includes(u.residencyId)));
/** Records about one member (collection -> the field naming the member). A guide reads only their own members' records. */
const MEMBER_SCOPE = {
  sadhana_logs: 'userId', attendance: 'userId', prasadam_logs: 'userId', seva_registrations: 'userId', registrations: 'userId',
  accommodation_requests: 'userId', enrollments: 'userId', payments: 'userId',
};
/** Write check for a member's record: admin any; a guide only for their own member. */
const ownMemberWrite = async (ctx, userId, env) => {
  if (isSuperAdmin(ctx)) return true;
  if (!isStaff(ctx) || typeof userId !== 'string' || !userId || userId.includes('/')) return false;
  return guideOwnsMember(ctx, await env.getBefore(`users/${userId}`));
};

const STAFF_ONLY_NOTICES = ['new_contact_message', 'new_hostel_booking', 'new_join_request'];
// Website contact messages are read by the admin alone.
const ADMIN_ONLY_NOTICES = ['new_contact_message'];
const isStaff = (ctx) => ctx.role === 'admin' || ctx.role === 'folks_head';
const isSuperAdmin = (ctx) => ctx.role === 'admin';

// "Owner or staff" read used by most per-person collections. A missing
// document is readable (nothing to leak), like `resource == null` in the rules.
const ownerOrStaff = (ctx, id, data) => signedIn(ctx) && (!data || data.userId === ctx.uid || isStaff(ctx));

// ------------------------------------------------------------ sadhana limits
// Derived from the client's sadhanaTx.js: a day's log score is rounds * 2, plus
// 10 once the target is reached, plus a streak bonus when the new streak is
// exactly 3 / 7 / 30 days.
const SADHANA_MAX_ROUNDS = 64;
const SADHANA_MIN_TARGET = 8;
const SADHANA_MAX_TARGET = 64;
const SADHANA_COMPLETION_TARGET = 16; // what admins / folks heads must reach
const SADHANA_BONUS = { 3: 20, 7: 50, 30: 200 };
const SADHANA_MAX_LOG_SCORE = SADHANA_MAX_ROUNDS * 2 + 10 + Math.max(...Object.values(SADHANA_BONUS));
const SADHANA_USER_FIELDS = ['streak', 'longestStreak', 'score', 'lastSadhanaDate', 'lastCompletedSadhanaDate'];

const istDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const todayIST = () => istDate(new Date());
const yesterdayIST = () => istDate(new Date(Date.now() - 24 * 60 * 60 * 1000));
const isRecentSadhanaDate = (d) => typeof d === 'string' && (d === todayIST() || d === yesterdayIST());

const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;
const maxLogScore = (rounds, completed, streak) => rounds * 2 + (completed ? 10 + (SADHANA_BONUS[streak] || 0) : 0);

/** Is this the write of a sadhana log the real client could have produced? (`before` null = create.) */
const validSadhanaLog = async (ctx, id, before, after, env) => {
  if (after.userId !== ctx.uid || id !== `${ctx.uid}_${after.date}` || !isRecentSadhanaDate(after.date)) return false;
  const rounds = after.roundsCompleted === undefined ? 0 : after.roundsCompleted;
  const score = after.score === undefined ? 0 : after.score;
  const streak = after.streak === undefined ? 0 : after.streak;
  if (!isNonNegInt(rounds) || rounds > SADHANA_MAX_ROUNDS || !isNonNegInt(score) || !isNonNegInt(streak)) return false;
  // Logs written before targets were stored count as 16, like the client's `old.target || 16`.
  const target = after.target === undefined && before && before.target === undefined ? SADHANA_COMPLETION_TARGET : after.target;
  if (!Number.isInteger(target) || target < SADHANA_MIN_TARGET || target > SADHANA_MAX_TARGET) return false;
  const profile = (await env.getBefore(`users/${ctx.uid}`)) || {};
  const carried = isNonNegInt(profile.streak) ? profile.streak : 0;

  if (!before) {
    // Taking the vow: nothing achieved yet, and the chain walked in with is the most it can carry.
    return rounds === 0 && score === 0 && !after.completed && streak <= carried;
  }
  if (before.userId !== ctx.uid || after.date !== before.date || !same(after.target, before.target)) return false;
  const effectiveTarget = isStaff(ctx) ? SADHANA_COMPLETION_TARGET : target;
  const done = rounds >= effectiveTarget;
  if ((after.completed === undefined ? false : after.completed) !== done) return false;
  if (streak > carried + 1) return false;
  return score <= maxLogScore(rounds, done, streak) && score <= SADHANA_MAX_LOG_SCORE;
};

/** An owner's change to the chanting summary on their own profile, bounded by what one log write can do. */
const validSadhanaProfile = async (ctx, id, before, after, env) => {
  const num0 = (v) => (v === undefined || v === null ? 0 : v);
  for (const k of ['streak', 'longestStreak', 'score']) if (!isNonNegInt(num0(after[k]))) return false;
  for (const k of ['lastSadhanaDate', 'lastCompletedSadhanaDate']) {
    if (after[k] !== undefined && after[k] !== null && !isRecentSadhanaDate(after[k])
        && !same(after[k], (before || {})[k])) return false;
  }
  const was = { streak: num0(before && before.streak), longest: num0(before && before.longestStreak), score: num0(before && before.score) };
  const now = { streak: num0(after.streak), longest: num0(after.longestStreak), score: num0(after.score) };
  if (now.streak > was.streak + 1 || now.longest > Math.max(was.longest, now.streak)) return false;
  const gain = now.score - was.score;
  if (gain > SADHANA_MAX_LOG_SCORE) return false;
  if (gain > 0 || now.streak > was.streak) {
    // Going up needs today's (or yesterday's) log in the same commit, and the
    // profile can rise by no more than that log did.
    const date = after.lastSadhanaDate;
    if (!isRecentSadhanaDate(date)) return false;
    const path = `sadhana_logs/${id}_${date}`;
    const logAfter = await env.getAfter(path);
    if (!logAfter || logAfter.userId !== id) return false;
    const logBefore = await env.getBefore(path);
    if (gain > (num(logAfter.score) ?? 0) - (num(logBefore && logBefore.score) ?? 0)) return false;
    if (now.streak > was.streak && !(logAfter.completed === true && !(logBefore && logBefore.completed === true))) return false;
  }
  return true;
};

/** Admin-only user fields a guide may NOT set when adding a member: all of them except a home residency the guide runs. */
const guideBlockedFields = (ctx, after) => {
  const allowHome = !after.residencyId || residencyIdsOf(ctx).includes(after.residencyId);
  return ADMIN_ONLY_USER_FIELDS.filter((k) => !(k === 'residencyId' && allowHome));
};

// ------------------------------------------------------------------- reads
// collection → (ctx, id, data) => boolean. `list` says whether a query on the
// collection is allowed at all (results are then filtered document by document).
/**
 * Can this person see this event?
 *
 * Public events stay public (the website lists them signed out). An event a
 * guide made for their own members is visible to that guide, to the members
 * whose guideId is that guide, and to admins — nobody else, which is what
 * keeps it off folkvizag.org.
 */
const canSeeEvent = (ctx, data) => {
  const audience = (data && data.audience) || 'all';
  if (audience === 'all') return true;
  if (!signedIn(ctx)) return false;
  if (isSuperAdmin(ctx)) return true;
  if (data.ownerId && data.ownerId === ctx.uid) return true;
  if (audience === 'mine') return !!ctx.guideId && ctx.guideId === data.ownerId;
  if (audience === 'residents') return ctx.stage === 'resident' || isStaff(ctx);
  // An event for one residency: its members, the guides who run it, and admins.
  if (audience === 'residency') return !!data.residencyId && residencyIdsOf(ctx).includes(data.residencyId);
  return false;
};

// A row that belongs to the reader's home residency (admin: any). A missing document leaks nothing.
const ofMyResidency = (ctx, data) => signedIn(ctx)
  && (isSuperAdmin(ctx) || !data || (!!data.residencyId && residencyIdsOf(ctx).includes(data.residencyId)));

const READ = {
  // Rows are filtered one by one by canSeeEvent, so a guide's private event
  // never reaches the public site or another guide's members.
  events: { list: () => true, doc: (ctx, id, data) => canSeeEvent(ctx, data) },
  // The standing weekly timetable (Sunday feast, Gita class...). Public: it is shown on the site.
  weekly_programs: { list: () => true, doc: () => true },
  hostel_listings: { list: () => true, doc: () => true },
  // Website content the super admin edits (programs, gallery, residency page). Public: it is shown on the site.
  site_content: { list: () => true, doc: () => true },
  // A residency's own people see their residency's centre, classes and attendance; an admin sees all of them.
  // Other residencies stay invisible (rows are filtered one by one).
  residencies: { list: signedIn, doc: (ctx, id) => signedIn(ctx) && (isSuperAdmin(ctx) || residencyIdsOf(ctx).includes(id)) },
  class_sessions: { list: signedIn, doc: (ctx, id, data) => ofMyResidency(ctx, data) },
  class_attendance: { list: signedIn, doc: (ctx, id, data) => ofMyResidency(ctx, data) },
  trips: { list: () => true, doc: () => true },
  // A notice with a residencyId (a residency's own event) reaches only that residency's people; the rest are for everyone.
  // Notices about a visitor's contact message are for FOLK guides and admins only: they carry the visitor's name and text.
  notifications: { list: signedIn, doc: (ctx, id, data) => signedIn(ctx) && (!data || !STAFF_ONLY_NOTICES.includes(data.type) || isStaff(ctx)) && (!data || !ADMIN_ONLY_NOTICES.includes(data.type) || isSuperAdmin(ctx)) && (!data || !data.residencyId || isSuperAdmin(ctx) || residencyIdsOf(ctx).includes(data.residencyId))
    // A request to join a residency is for the admin and the guides who run that residency only.
    && (!data || data.type !== 'new_join_request' || isSuperAdmin(ctx) || residencyIdsOf(ctx).includes(data.joinResidencyId)) },
  sevas: { list: signedIn, doc: signedIn },
  courses: { list: signedIn, doc: signedIn },
  // A profile is readable by its owner and an admin. A devotee (guide) sees only the FOLK members they guide, or who live
  // in a residency they run, not every member of the club.
  users: { list: signedIn, doc: (ctx, id, data) => signedIn(ctx) && (ctx.uid === id || isSuperAdmin(ctx) || (isStaff(ctx) && !!data && (data.guideId === ctx.uid || (!!data.residencyId && residencyIdsOf(ctx).includes(data.residencyId))))) },
  registrations: { list: signedIn, doc: ownerOrStaff },
  sadhana_logs: { list: signedIn, doc: ownerOrStaff },
  attendance: { list: signedIn, doc: ownerOrStaff },
  prasadam_logs: { list: signedIn, doc: ownerOrStaff },
  accommodation_requests: { list: signedIn, doc: ownerOrStaff },
  seva_registrations: { list: signedIn, doc: ownerOrStaff },
  // A stay request belongs to one residency: its owner, an admin and the devotees who run that residency can read it.
  // A stay request is read by its owner, an admin, the devotee (guide) of the member who asked, and the devotees who run the
  // residency being asked for.
  hostel_bookings: { list: signedIn, doc: (ctx, id, data) => signedIn(ctx) && (!data || data.userId === ctx.uid || isSuperAdmin(ctx) || (isStaff(ctx) && ((!!data.guideId && data.guideId === ctx.uid) || (!!data.residencyId && residencyIdsOf(ctx).includes(data.residencyId))))) },
  enrollments: { list: signedIn, doc: ownerOrStaff },
  // An admin sees every registration; a devotee only their own and those of the members they guide (stamped guideId).
  trip_registrations: { list: signedIn, doc: (ctx, id, data) => signedIn(ctx) && (!data || data.userId === ctx.uid || isSuperAdmin(ctx) || (isStaff(ctx) && !!data.guideId && data.guideId === ctx.uid)) },
  payments: { list: signedIn, doc: ownerOrStaff },
  followups: { list: isStaff, doc: (ctx, id, data) => isSuperAdmin(ctx) || (isStaff(ctx) && (!data || data.guideId === ctx.uid)) },
  contact_messages: { list: isSuperAdmin, doc: isSuperAdmin },
  broadcasts: { list: isStaff, doc: isStaff },
  // otp_codes, event_secrets, system: server only.
};

const canList = (ctx, col) => !!READ[col] && READ[col].list(ctx);
const canRead = (ctx, col, id, data) => !!READ[col] && READ[col].doc(ctx, id, data);

// ------------------------------------------------------------------ writes
// Each returns true/false; `env.getBefore(path)` / `env.getAfter(path)` read
// other documents before / after the whole commit (like get / getAfter).
/** A weekly programme row: a day, a start time and a title, nothing the public page could not safely show. */
const WEEKLY_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const validWeeklyProgram = (d) => {
  if (!d || typeof d !== 'object') return false;
  const text = (v, max, required) => (v === undefined || v === null || v === '' ? !required : typeof v === 'string' && v.length <= max);
  if (!text(d.title, 80, true) || !text(d.description, 400) || !text(d.location, 120) || !text(d.host, 80)) return false;
  if (!Number.isInteger(d.day) || d.day < 0 || d.day > 6) return false;
  if (typeof d.time !== 'string' || !WEEKLY_TIME.test(d.time)) return false;
  if (d.endTime !== undefined && d.endTime !== null && d.endTime !== '' && !(typeof d.endTime === 'string' && WEEKLY_TIME.test(d.endTime))) return false;
  return d.active === undefined || typeof d.active === 'boolean';
};

/**
 * Public-website content: one document per section, edited only by the super admin.
 * `programs` and `gallery` hold a list of cards; `residency` holds the page's wording and photo.
 * Every string is length-capped and every picture must be an http(s) URL or a site path.
 */
const SITE_SECTIONS = ['programs', 'gallery', 'residency', 'yatras'];
const validSiteContent = (id, d) => {
  if (!SITE_SECTIONS.includes(id) || !d || typeof d !== 'object') return false;
  const text = (v, max) => v === undefined || v === null || v === '' || (typeof v === 'string' && v.length <= max);
  const image = (v) => v === undefined || v === null || v === '' || (typeof v === 'string' && v.length <= 600 && /^(https?:\/\/|\/)[^\s"'<>]+$/.test(v));
  const card = (c) => !!c && typeof c === 'object' && typeof c.title === 'string' && c.title.length > 0 && c.title.length <= 80
    && text(c.meta, 30) && text(c.description, 400) && text(c.caption, 140) && text(c.icon, 30) && image(c.image)
    && (c.active === undefined || typeof c.active === 'boolean');
  const list = (v, max) => Array.isArray(v) && v.length <= max && v.every(card);
  if (id === 'residency') {
    return text(d.eyebrow, 40) && text(d.headline, 100) && text(d.accent, 100) && text(d.body, 400)
      && text(d.cardTitle, 120) && text(d.cardBody, 400) && text(d.ctaLabel, 40) && image(d.photo)
      && (d.cards === undefined || list(d.cards, 8));
  }
  if (id === 'yatras') {
    // Yatras page wording: upcoming heading, the "how it works" steps, past journeys heading, group-yatra card.
    return list(d.items, 8) && text(d.headline, 100) && text(d.accent, 100) && text(d.body, 400)
      && text(d.stepsTitle, 100) && text(d.pastTitle, 100) && text(d.pastBody, 400)
      && text(d.ctaTitle, 120) && text(d.ctaBody, 400) && text(d.ctaLabel, 40);
  }
  return list(d.items, 30) && text(d.headline, 100) && text(d.accent, 100) && text(d.body, 400);
};

const WRITE = {
  site_content: async (ctx, { type, id, after }) => isSuperAdmin(ctx) && (type === 'delete' || validSiteContent(id, after)),
  weekly_programs: async (ctx, { type, after }) => isSuperAdmin(ctx) && (type === 'delete' || validWeeklyProgram(after)),

  events: async (ctx, { type, before, after }) => {
    if (type === 'create') {
      if (!isStaff(ctx)) return false;
      const audience = after.audience || 'all';
      if (!EVENT_AUDIENCES.includes(audience)) return false;
      // Only an admin publishes to everyone (those events reach the website).
      // A guide creates for their own members or for the residency, and the
      // event is always stamped with them as the owner.
      if (!isSuperAdmin(ctx)) {
        if (audience === 'all') return false;
        if (after.ownerId !== ctx.uid) return false;
        if (audience === 'residency' && !residencyIdsOf(ctx).includes(after.residencyId)) return false;
      }
      if (audience === 'residency' && !after.residencyId) return false;
      return true;
    }

    if (type === 'delete') {
      return isSuperAdmin(ctx) || (isStaff(ctx) && before.ownerId === ctx.uid);
    }

    // RSVP: any signed-in member may nudge the two counters by one, and
    // nothing else. Checked before the staff rules so staff can RSVP too.
    const changed = affectedKeys(before, after);
    if (hasOnly(changed, ['attendingCount', 'declinedCount'])) {
      if (!signedIn(ctx)) return false;
      for (const k of ['attendingCount', 'declinedCount']) {
        const a = num(after[k]) ?? 0;
        if (a < 0) return false;
        if (k in before && ![-1, 0, 1].includes(a - (num(before[k]) ?? 0))) return false;
      }
      return true;
    }

    if (!isStaff(ctx)) return false;
    if (isSuperAdmin(ctx)) return true;
    // A guide edits their own event, and can neither hand it to someone else
    // nor promote it to the public calendar.
    if (changed.includes('ownerId')) return false;
    if (changed.includes('audience')) {
      if (before.ownerId !== ctx.uid) return false;
      if (!EVENT_AUDIENCES.includes(after.audience || 'all') || (after.audience || 'all') === 'all') return false;
    }
    if (after.audience === 'residency' && !residencyIdsOf(ctx).includes(after.residencyId)) return false;
    return !before.ownerId || before.ownerId === ctx.uid;
  },

  notifications: async (ctx, { type, after }) => {
    if (type !== 'create') return isSuperAdmin(ctx);
    // A member asking for a hostel bed tells the team: that one notice (staff-only to read, no residency) is theirs to make.
    if (!isStaff(ctx)) return signedIn(ctx) && !!after && after.type === 'new_hostel_booking' && !after.residencyId && after.createdBy === ctx.uid;
    // Staff may only address a residency they belong to or run.
    return !after || !after.residencyId || isSuperAdmin(ctx) || residencyIdsOf(ctx).includes(after.residencyId);
  },

  users: async (ctx, { type, id, before, after }, env) => {
    if (!signedIn(ctx)) return false;
    if (type === 'delete') return isSuperAdmin(ctx);
    const isRoot = ctx.uid === ROOT_ADMIN_UID;
    if (type === 'create') {
      if (ctx.uid === id && !hasAny(keysOf(after), STAFF_MANAGED_FIELDS) && freshSadhanaSummary(after)
          && ((isRoot && after.role === 'admin') || (!isRoot && after.role === 'devotee'))) return true;
      if (isStaff(ctx) && !isSuperAdmin(ctx) && after.role === 'devotee') return !hasAny(keysOf(after), guideBlockedFields(ctx, after));
      return isSuperAdmin(ctx);
    }
    if (isSuperAdmin(ctx)) return true;
    if (ctx.uid === id && isRoot) return true;
    const changed = affectedKeys(before, after);
    if (changed.includes('role')) return false;
    if (hasAny(changed, ADMIN_ONLY_USER_FIELDS)) {
      // A guide may transfer one of their FOLK members (guided by them, or living in a residency they run) to any
      // residency. Never a role, never schedule rights.
      const onlyHome = changed.every((k) => k === 'residencyId') && isStaff(ctx) && (before.role || 'devotee') === 'devotee'
        && (before.guideId === ctx.uid || (!!before.residencyId && residencyIdsOf(ctx).includes(before.residencyId)));
      if (!onlyHome) return false;
    }
    if (ctx.uid === id && !hasAny(changed, STAFF_MANAGED_FIELDS)) {
      return !hasAny(changed, SADHANA_USER_FIELDS) || validSadhanaProfile(ctx, id, before, after, env);
    }
    if (!isStaff(ctx) || (before.role || 'devotee') !== 'devotee') return false;
    if (guideOwnsMember(ctx, before)) return true;
    // Taking on a member who has no guide yet: only the guide fields, and only to oneself.
    return !before.guideId && after.guideId === ctx.uid && changed.every((k) => ['guideId', 'guideName', 'guidePhone', 'updatedAt'].includes(k));
  },

  registrations: async (ctx, { type, before, after }) => {
    if (!signedIn(ctx)) return false;
    if (type === 'delete') return isSuperAdmin(ctx);
    if (type === 'create') return after.userId === ctx.uid;
    return isStaff(ctx) || (ctx.uid === before.userId && after.userId === before.userId && same(after.eventId, before.eventId));
  },

  // The client writes two shapes (see validSadhanaLog): the vow (create) and the
  // day's rounds (update). Anything the client formula cannot produce is refused.
  sadhana_logs: async (ctx, { type, id, before, after }, env) => {
    if (type === 'delete') return isSuperAdmin(ctx);
    if (!signedIn(ctx)) return false;
    return validSadhanaLog(ctx, id, type === 'create' ? null : before, after, env);
  },

  // Staff record attendance (QR check-in and the roll call) and may remove a
  // record again — un-ticking a name in the roll call deletes it, which is
  // how "absent" is stored: no record at all.
  attendance: async (ctx, { before, after }, env) => ownMemberWrite(ctx, (after || before || {}).userId, env),
  prasadam_logs: async (ctx, { type, before, after }, env) => (type === 'delete' ? isSuperAdmin(ctx) : ownMemberWrite(ctx, (after || before || {}).userId, env)),

  // Status changes go through the server's /updateAccommodationStatus.
  accommodation_requests: async (ctx, { type, after }) => {
    if (type === 'delete') return isSuperAdmin(ctx);
    if (type === 'create') return signedIn(ctx) && after.userId === ctx.uid;
    return false;
  },

  sevas: async (ctx, { type, id, before, after }, env) => {
    if (type === 'delete') return isSuperAdmin(ctx);
    if (type === 'create') return isStaff(ctx);
    if (isStaff(ctx)) return true;
    if (!signedIn(ctx)) return false;
    if (!hasOnly(affectedKeys(before, after), ['countRegistered'])) return false;
    const was = num(before.countRegistered);
    const now = num(after.countRegistered);
    if (was === null || now === null || now < 0) return false;
    const regPath = `seva_registrations/${ctx.uid}_${id}`;
    const heldBefore = ((await env.getBefore(regPath)) || {}).status === 'registered';
    const heldAfter = ((await env.getAfter(regPath)) || {}).status === 'registered';
    const joined = now === was + 1 && !heldBefore && heldAfter;
    const left = now === was - 1 && heldBefore && !heldAfter;
    if (!joined && !left) return false;
    return !('maxVolunteers' in before) || now <= num(before.maxVolunteers);
  },

  seva_registrations: async (ctx, { type, id, before, after }) => {
    if (!signedIn(ctx) || type === 'delete') return false;
    if (type === 'create') {
      return after.userId === ctx.uid && id === `${ctx.uid}_${after.sevaId}` && after.status === 'registered';
    }
    if (isStaff(ctx)) return true;
    return ctx.uid === before.userId && before.status !== 'completed'
      && after.userId === before.userId && same(after.sevaId, before.sevaId)
      && ['registered', 'cancelled'].includes(after.status);
  },

  // A hostel is a residency's own stay: an admin manages any, a devotee only those of the residencies they run.
  hostel_listings: async (ctx, { type, before, after }) => {
    if (isSuperAdmin(ctx)) return true;
    if (!isStaff(ctx)) return false;
    const mine = (d) => !!d && !!d.residencyId && residencyIdsOf(ctx).includes(d.residencyId);
    if (type === 'create') return mine(after);
    if (type === 'delete') return mine(before);
    return mine(before) && mine(after);
  },

  hostel_bookings: async (ctx, { type, before, after }) => {
    if (!signedIn(ctx)) return false;
    if (type === 'delete') return isSuperAdmin(ctx);
    // The request is stamped with the member's real guide, so a member cannot send it to someone else to approve.
    if (type === 'create') return after.userId === ctx.uid && after.status === 'pending' && (after.guideId || null) === (ctx.guideId || null);
    const changed = affectedKeys(before, after);
    if (hasOnly(changed, ['status', 'staffNotes', 'updatedAt']) && (isSuperAdmin(ctx) || (isStaff(ctx) && ((!!before.guideId && before.guideId === ctx.uid) || (!!before.residencyId && residencyIdsOf(ctx).includes(before.residencyId)))))) return true;
    return ctx.uid === before.userId && before.status === 'pending'
      && hasOnly(changed, ['status', 'updatedAt']) && after.status === 'cancelled';
  },

  followups: async (ctx, { type, before, after }) => {
    if (type === 'create') {
      return isStaff(ctx) && after.guideId === ctx.uid && typeof after.note === 'string' && after.note.length <= 1500;
    }
    return isSuperAdmin(ctx) || (isStaff(ctx) && before.guideId === ctx.uid);
  },

  // Courses are the team's own catalogue, not a member's record: the admin runs them.
  courses: async (ctx) => isSuperAdmin(ctx),

  enrollments: async (ctx, { type, id, after }) => {
    if (type === 'delete') return isSuperAdmin(ctx);
    if (type === 'update') return isSuperAdmin(ctx);
    return signedIn(ctx) && after.userId === ctx.uid && id === `${after.courseId}_${ctx.uid}`
      && after.status === 'enrolled' && after.sessionsAttended === 0;
  },

  contact_messages: async (ctx, { type, after }) => {
    if (type === 'delete') return isSuperAdmin(ctx);
    if (type === 'update') return isSuperAdmin(ctx);
    return signedIn(ctx) && after.userId === ctx.uid && after.status === 'new'
      && typeof after.message === 'string' && after.message.length <= 2000;
  },

  // seatsTaken is maintained by the database (migration 003); a write that
  // tries to set it to something else is refused. Absent = left alone.
  trips: async (ctx, { type, before, after }) => {
    if (!isStaff(ctx)) return false;
    if (type === 'delete' || !after || !('seatsTaken' in after)) return true;
    const current = type === 'create' ? 0 : (num(before && before.seatsTaken) ?? 0);
    return after.seatsTaken === current;
  },

  // Payment state is never writable from the browser: only a pointer to a
  // Razorpay order the server created for this very registration, or cash
  // recorded by staff.
  trip_registrations: async (ctx, { type, id, before, after }, env) => {
    if (!signedIn(ctx)) return false;
    if (type === 'delete') return isSuperAdmin(ctx);
    if (type === 'create') {
      return after.userId === ctx.uid && after.status === 'pending'
        && Number.isInteger(after.seats) && after.seats > 0 && after.seats <= 20
        && (after.cashCollected ?? false) === false
        && !hasAny(keysOf(after), ['cashAmount', 'cashCollectedAt', 'cashCollectedBy'])
        && (after.paymentOrderId ?? null) === null;
    }
    const changed = affectedKeys(before, after);
    if (hasOnly(changed, TRIP_STAFF_FIELDS) && (isSuperAdmin(ctx) || (isStaff(ctx) && !!before.guideId && before.guideId === ctx.uid))) return true;
    if (ctx.uid !== before.userId) return false;

    // Filling in who is travelling, after the seat is taken. A cancelled
    // booking is left alone, and there can never be more travellers than
    // seats paid for.
    if (hasOnly(changed, TRIP_OWNER_DETAIL_FIELDS)) {
      if (String(before.status || '').toLowerCase() === 'cancelled') return false;
      const list = after.travellers;
      if (list !== undefined && list !== null) {
        if (!Array.isArray(list)) return false;
        const seats = Number(before.seats) || 0;
        if (list.length > seats) return false;
        if (!list.every(validTraveller)) return false;
      }
      if (String(after.emergencyContact || '').length > 120) return false;
      if (String(after.pickup || '').length > 120) return false;
      if (String(after.travellerNotes || '').length > 500) return false;
      return true;
    }
    if (hasOnly(changed, ['paymentOrderId', 'updatedAt']) && typeof after.paymentOrderId === 'string') {
      const order = await env.getBefore(`payments/${after.paymentOrderId}`);
      if (order && order.userId === ctx.uid && (order.tripRegistrationId || '') === id) return true;
    }
    return before.status === 'pending' && after.status === 'cancelled' && hasOnly(changed, ['status', 'updatedAt']);
  },
  // payments, broadcasts, otp_codes, event_secrets, system, residencies, class_sessions, class_attendance: server only.
};

const canWrite = async (ctx, change, env) => {
  const rule = WRITE[change.collection];
  if (!rule) return false;
  return !!(await rule(ctx, change, env));
};

/** May this person (a /db ctx or a users document) see the data of that residency? Admins any; others the ones they belong to or run. */
const canViewResidency = (who, residencyId) => !!who && !!residencyId
  && (who.role === 'admin' || residencyIdsOf(who).includes(residencyId));
/**
 * May they change that residency's class schedule? An admin always. A FOLK guide for every residency an admin put in
 * their managedResidencyIds. A member only for their own home residency, and only if an admin switched it on.
 */
const canManageResidency = (who, residencyId) => !!who && !!residencyId
  && (who.role === 'admin'
    || (who.role === 'folks_head' && Array.isArray(who.managedResidencyIds) && who.managedResidencyIds.includes(residencyId))
    || (who.residencyManage === true && !!who.residencyId && who.residencyId === residencyId));

module.exports = { guideOwnsMember, MEMBER_SCOPE, residencyIdsOf, canViewResidency, canManageResidency, ADMIN_ONLY_USER_FIELDS, SADHANA_MAX_LOG_SCORE, canList, canRead, canWrite, affectedKeys, stageOf, canSeeEvent, validTraveller, ROOT_ADMIN_UID, EVENT_AUDIENCES, ID_TYPES, TRIP_OWNER_DETAIL_FIELDS, READ, WRITE };
