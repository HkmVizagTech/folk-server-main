'use strict';

/**
 * Rent: makes sure every resident has this month's bill and sends each reminder once (3 days before the due date, on it,
 * then every 3 days while overdue) by WhatsApp template. The reminder also shows inside the app (getMyRent), so a missing
 * template only means no WhatsApp, never a missed reminder in the app.
 */
const { db, admin } = require('../config/firebase');
const env = require('../config/env');
const notifications = require('../services/notification.service');
const rent = require('../services/rent.service')._internal;
const log = require('../utils/logger').create('rent-job');

const SIX_HOURS = 6 * 3600 * 1000;

const run = async (now = new Date()) => {
  const today = rent.istDay(now);
  const stays = (await db.collection('stays').get()).docs.map((d) => ({ id: d.id, ...d.data() })).filter((s) => s.status === 'active');
  const template = process.env.GUPSHUP_TEMPLATE_RENT_REMINDER_ID || env.gupshup.rentReminderTemplateId;
  let sent = 0;
  for (const stay of stays) {
    await rent.ensureBills(stay, today);
    if (!template || !stay.phone) continue;
    for (const b of await rent.billsOfStay(stay.id)) {
      const v = rent.billView(b, today);
      if (!v.stage || (b.reminders || {})[v.stage]) continue;
      const ok = await notifications.sendTemplateMessage(stay.phone, template, [stay.name, String(v.balance), v.dueDate]);
      if (ok) {
        sent += 1;
        await db.collection('rent_bills').doc(b.id).update({ [`reminders.${v.stage}`]: today, lastReminderAt: admin.firestore.FieldValue.serverTimestamp() });
      }
    }
  }
  return { stays: stays.length, sent };
};

const start = () => {
  const tick = () => run().then((r) => log.info(`rent check: ${r.stays} stays, ${r.sent} reminders sent`)).catch((e) => log.error('rent check failed:', e.message));
  setTimeout(tick, 60 * 1000).unref();
  setInterval(tick, SIX_HOURS).unref();
};

module.exports = { run, start };
