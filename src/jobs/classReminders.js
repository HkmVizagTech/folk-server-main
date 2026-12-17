'use strict';

/**
 * Weekly class reminders, to members who live in that residency or have scanned its class QR at least once, and
 * who are FOLK members with a guide: one the day before (24 hours ahead) and one an hour ahead. Each is sent once per
 * class and names the residency or class room. A cancelled class sends nothing.
 */
const { db, admin } = require('../config/firebase');
const push = require('../services/appPush.service');
const me = require('../services/memberEvents.service');
const { partsOf, addDays, safeTz } = require('../services/classSchedule');
const sessions = require('../services/classSession.service');
const { classesOn, classRules } = require('../services/classSchedule');
const log = require('../utils/logger').create('class-reminders');

const HOUR = 3600 * 1000;
const KINDS = [
  { id: 'day', before: 24 * HOUR, window: 6 * HOUR, title: (n) => `${n}: class tomorrow`, body: (t) => `Your FOLK class is tomorrow at ${t}. Please come.` },
  { id: 'hour', before: HOUR, window: HOUR, title: (n) => `${n}: class in 1 hour`, body: (t) => `Your FOLK class starts at ${t}. Please attend.` },
];

const clock = (d, tz) => new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz }).format(d);

const run = async (now = new Date()) => {
  const residencies = (await db.collection('residencies').get()).docs.map((d) => ({ id: d.id, ...d.data() })).filter((r) => r.active !== false && r.attendancePaused !== true);
  if (!residencies.length) return { checked: 0, sent: 0 };
  let members = null;
  let sent = 0;
  for (const r of residencies) {
    const tz = safeTz(r.timezone);
    const today = partsOf(now, tz).date;
    const [programs, rows] = await Promise.all([sessions.loadPrograms(r.id), sessions.loadSessions(r.id, today)]);
    const ctx = { rules: classRules(programs, r.id), sessions: rows, residencyId: r.id, tz };
    for (let i = 0; i <= 2; i += 1) {
      for (const c of classesOn(addDays(today, i), ctx)) {
        if (c.status !== 'scheduled' || !(c.startsAt > now)) continue;
        for (const k of KINDS) {
          const at = c.startsAt.getTime() - k.before;
          if (now.getTime() < at || now.getTime() >= at + k.window) continue;
          const key = `${r.id}_${c.date}_${c.slot}_${k.id}`;
          const ref = db.collection('class_reminders').doc(key);
          if ((await ref.get()).exists) continue;
          members = members || await me.loadMembers();
          const went = new Set((await db.collection('class_attendance').where('residencyId', '==', r.id).get()).docs.map((d) => d.data().userId));
          const phones = members.filter((m) => went.has(m.id) || m.residencyId === r.id).map((m) => me.phoneOf(m));
          const res = await push.pushToPhones(phones, { title: k.title(r.name), message: k.body(clock(c.startsAt, tz)), section: 'events' });
          if (res.ok && !res.skipped) {
            await ref.set({ residencyId: r.id, date: c.date, kind: k.id, recipients: phones.length, sentAt: admin.firestore.FieldValue.serverTimestamp() });
            sent += phones.length;
          }
        }
      }
    }
  }
  return { checked: residencies.length, sent };
};

const start = () => {
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    run().then((r) => { if (r.sent) log.info(`class reminders: ${r.sent} members`); }).catch((e) => log.error('class reminders failed:', e.message)).finally(() => { busy = false; });
  };
  setTimeout(tick, 30 * 1000).unref();
  setInterval(tick, 60 * 1000).unref();
};

module.exports = { run, start };
