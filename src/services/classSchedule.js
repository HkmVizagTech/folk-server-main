'use strict';

/**
 * Which FOLK class, if any, does a scan of a residency's QR belong to right now?
 *
 * Pure functions, no database: the caller hands in the residency, its weekly class rules (weekly_programs rows with
 * kind 'class') and the class_sessions rows it already has, plus the current instant. Everything is evaluated in the
 * residency's own timezone, so the server's clock zone and the scanner's phone clock never matter.
 *
 * Precedence for one local date: a class_sessions row beats the weekly rule that would otherwise generate that
 * class (it can cancel it, mark it moved, or carry a note), and a row with no rule is a one-off extra class.
 */

const DEFAULT_TZ = 'Asia/Kolkata';
const DEFAULT_OPENS_MIN = 60;   // check-in opens this long before the class starts
// Check-in closes when the class ENDS, if an end time was given; with no end time it stays open until 1:00 AM the next
// morning. A residency can still fix its own closing time (minutes after the start).
const LOOKAHEAD_DAYS = 60;
const MIN = 60 * 1000;
const DAY_MS = 24 * 60 * MIN;

const STATES = Object.freeze({
  NOT_FOUND: 'NOT_FOUND',
  PAUSED: 'PAUSED',
  REPLACED: 'REPLACED',
  NO_CLASS_TODAY: 'NO_CLASS_TODAY',
  CANCELLED: 'CANCELLED',
  NOT_OPEN_YET: 'NOT_OPEN_YET',
  CLOSED: 'CLOSED',
  OPEN: 'OPEN',
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const formatters = new Map();
const fmt = (tz) => {
  if (!formatters.has(tz)) {
    formatters.set(tz, new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }));
  }
  return formatters.get(tz);
};

/** A valid IANA timezone, else the default. */
const safeTz = (tz) => {
  try { fmt(tz || DEFAULT_TZ); return tz || DEFAULT_TZ; } catch { return DEFAULT_TZ; }
};

/** Wall-clock parts of an instant in a timezone. `weekday` is JS getDay() style: Sunday = 0. */
const partsOf = (instant, tz) => {
  const p = {};
  for (const { type, value } of fmt(tz).formatToParts(instant)) p[type] = value;
  const date = `${p.year}-${p.month}-${p.day}`;
  return { date, weekday: new Date(`${date}T00:00:00Z`).getUTCDay(), minutes: Number(p.hour) * 60 + Number(p.minute) };
};

/** The date `n` days after a YYYY-MM-DD date (pure calendar arithmetic, no zone involved). */
const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

const weekdayOf = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();

/** The instant a local date + "HH:MM" happens in a timezone (works across DST: one refinement pass is enough). */
const zonedInstant = (date, hhmm, tz) => {
  const [h, m] = hhmm.split(':').map(Number);
  const wall = Date.parse(`${date}T00:00:00Z`) + (h * 60 + m) * MIN; // the wall clock read as if it were UTC
  let guess = wall;
  for (let i = 0; i < 2; i += 1) {
    const g = partsOf(new Date(guess), tz);
    const shown = Date.parse(`${g.date}T00:00:00Z`) + g.minutes * MIN;
    guess += wall - shown;
  }
  return new Date(guess);
};

/** Weekly class rules for one residency: active `kind: 'class'` programmes with a valid day and time. */
const classRules = (programs, residencyId) => (programs || []).filter((p) => p
  && p.kind === 'class' && p.residencyId === residencyId && p.active !== false
  && Number.isInteger(p.day) && p.day >= 0 && p.day <= 6 && typeof p.time === 'string' && TIME_RE.test(p.time));

const instantOf = (v) => {
  if (v instanceof Date) return v;
  if (v && typeof v.toDate === 'function') return v.toDate();
  if (typeof v === 'string' || typeof v === 'number') { const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d; }
  return null;
};

/**
 * Every class on one local date, whatever its status: the rule classes (unless a session row replaces them) plus
 * the session rows. `history: true` is for looking back: rows keep what was true when the class happened, even if the weekly rule
 * has since been moved or deleted. Each entry: { id, slot, programId, date, startsAt, endsAt, status, origin, title, note, persisted }.
 */
const classesOn = (date, { rules, sessions, residencyId, tz, history = false }) => {
  const out = [];
  const rows = (sessions || []).filter((s) => s && s.residencyId === residencyId && s.date === date);
  const seen = new Set();
  const weekday = weekdayOf(date);
  for (const s of rows) {
    let startsAt = instantOf(s.startsAt);
    let endsAt = instantOf(s.endsAt);
    if (s.programId && !history) {
      // A row born from a weekly rule follows that rule: if the rule was deleted or moved to another weekday the row is
      // stale (the QR must not keep taking attendance on the old day); if only the time changed, use the new time.
      const rule = rules.find((r) => r.id === s.programId);
      if (!rule || rule.day !== weekday) continue;
      startsAt = zonedInstant(date, rule.time, tz);
      endsAt = rule.endTime && TIME_RE.test(rule.endTime) ? zonedInstant(date, rule.endTime, tz) : null;
    }
    if (!startsAt) continue; // a row without a start can never be scanned against
    seen.add(s.slot);
    out.push({
      id: s.id || `${residencyId}_${date}_${s.slot}`, slot: s.slot, programId: s.programId || null, date, startsAt,
      endsAt, status: s.status || 'scheduled', origin: s.origin || 'admin',
      title: s.title || '', note: s.note || '', persisted: true,
    });
  }
  for (const r of rules) {
    if (r.day !== weekday || seen.has(r.id)) continue;
    out.push({
      id: `${residencyId}_${date}_${r.id}`, slot: r.id, programId: r.id, date,
      startsAt: zonedInstant(date, r.time, tz),
      endsAt: r.endTime && TIME_RE.test(r.endTime) ? zonedInstant(date, r.endTime, tz) : null,
      status: 'scheduled', origin: 'rule', title: r.title || '', note: '', persisted: false,
    });
  }
  return out.sort((a, b) => a.startsAt - b.startsAt);
};

const windowOf = (cls, residency) => {
  const opens = Number.isInteger(residency.checkinOpensMin) ? residency.checkinOpensMin : DEFAULT_OPENS_MIN;
  const opensAt = new Date(cls.startsAt.getTime() - opens * MIN);
  if (Number.isInteger(residency.checkinClosesMin)) return { opensAt, closesAt: new Date(cls.startsAt.getTime() + residency.checkinClosesMin * MIN) };
  if (cls.endsAt) return { opensAt, closesAt: cls.endsAt };
  return { opensAt, closesAt: zonedInstant(addDays(cls.date, 1), '01:00', safeTz(residency.timezone)) };
};

const brief = (cls, residency) => ({
  id: cls.id, slot: cls.slot, programId: cls.programId, date: cls.date, title: cls.title, note: cls.note,
  status: cls.status, origin: cls.origin, startsAt: cls.startsAt.toISOString(),
  endsAt: cls.endsAt ? cls.endsAt.toISOString() : null,
  ...(() => { const w = windowOf(cls, residency); return { opensAt: w.opensAt.toISOString(), closesAt: w.closesAt.toISOString() }; })(),
});

/** The next scheduled class that has not started yet (today included), within the lookahead. */
const nextClassAfter = (now, ctx) => {
  const { tz } = ctx;
  const today = partsOf(now, tz).date;
  for (let i = 0; i <= LOOKAHEAD_DAYS; i += 1) {
    const c = classesOn(addDays(today, i), ctx).find((x) => x.status === 'scheduled' && x.startsAt > now);
    if (c) return c;
  }
  return null;
};

/**
 * Decide what a scan means. Returns
 *   { state, residency: {id,name}, session?, nextClass?, note?, opensAt?, closesAt? }
 * where `session` carries `persisted: false` when the class comes from the weekly rule and has no row yet (the
 * caller creates it before it records anyone against it).
 *
 * Yesterday's classes are considered too, so a class that starts at 23:30 still accepts a scan at 00:10.
 */
const resolveCheckin = ({ residency, programs, sessions, now = new Date() }) => {
  if (!residency) return { state: STATES.NOT_FOUND };
  const tz = safeTz(residency.timezone);
  const base = { residency: { id: residency.id, name: residency.name || '' } };
  if (residency.active === false || residency.attendancePaused === true) return { ...base, state: STATES.PAUSED };

  const ctx = { rules: classRules(programs, residency.id), sessions, residencyId: residency.id, tz };
  const today = partsOf(now, tz).date;
  const candidates = [...classesOn(addDays(today, -1), ctx), ...classesOn(today, ctx)];
  const wrap = (cls) => ({ ...brief(cls, residency), persisted: cls.persisted });
  const next = () => { const n = nextClassAfter(now, ctx); return n ? brief(n, residency) : null; };

  const scheduled = candidates.filter((c) => c.status === 'scheduled');
  const open = scheduled.find((c) => { const w = windowOf(c, residency); return now >= w.opensAt && now <= w.closesAt; });
  if (open) {
    const w = windowOf(open, residency);
    return { ...base, state: STATES.OPEN, session: wrap(open), opensAt: w.opensAt.toISOString(), closesAt: w.closesAt.toISOString() };
  }

  const upcoming = scheduled.filter((c) => c.date === today && now < windowOf(c, residency).opensAt)[0];
  if (upcoming) {
    return { ...base, state: STATES.NOT_OPEN_YET, session: wrap(upcoming), opensAt: windowOf(upcoming, residency).opensAt.toISOString(), nextClass: brief(upcoming, residency) };
  }

  const finished = scheduled.filter((c) => c.date === today && now > windowOf(c, residency).closesAt).pop();
  if (finished) {
    return { ...base, state: STATES.CLOSED, session: wrap(finished), closesAt: windowOf(finished, residency).closesAt.toISOString(), nextClass: next() };
  }

  // Nothing is running today. A cancelled / moved class today explains why; otherwise it is simply no class day.
  const cancelled = candidates.find((c) => c.date === today && c.status !== 'scheduled');
  if (cancelled) return { ...base, state: STATES.CANCELLED, note: cancelled.note, title: cancelled.title, nextClass: next() };
  return { ...base, state: STATES.NO_CLASS_TODAY, nextClass: next() };
};

module.exports = {
  STATES, DEFAULT_TZ, DEFAULT_OPENS_MIN, DATE_RE, TIME_RE,
  resolveCheckin, classesOn, classRules, nextClassAfter, windowOf, partsOf, zonedInstant, addDays, weekdayOf, safeTz,
};
