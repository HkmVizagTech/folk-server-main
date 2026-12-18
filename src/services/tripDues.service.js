'use strict';

const { db } = require('../config/firebase');
const { HttpsError } = require('../utils/errors');
const { nextTripCharge } = require('./payment.service');
const { unitPrice, tierOf, tiersOf } = require('../utils/tripPrice');
const { residencyIdsOf } = require('../db/policies');
const audit = require('./audit.service');

/**
 * Money per yatra registration: what the fee is, what was received (verified online payments plus cash staff
 * recorded) and what is still due. Same arithmetic as the payment flow, so the numbers never disagree with
 * what a member is asked to pay.
 */
const ledgerOf = async (reg, trip) => {
  const seats = Number(reg.seats) || 1;
  const price = unitPrice(trip, reg);
  const tierLabel = (tierOf(trip, reg) || {}).label || '';
  const advance = Number(trip && trip.advanceAmount) || 0;
  const regId = reg.id;
  const paidSnap = await db.collection('payments').where('tripRegistrationId', '==', regId).get();
  const seen = new Set();
  let online = 0;
  paidSnap.forEach((d) => { const p = d.data(); if (p.status === 'completed' && p.verified === true && !seen.has(d.id)) { seen.add(d.id); online += Number(p.amount) || 0; } });
  if (reg.paymentOrderId && !seen.has(String(reg.paymentOrderId))) {
    const legacy = await db.collection('payments').doc(String(reg.paymentOrderId)).get();
    if (legacy.exists && legacy.data().status === 'completed' && legacy.data().verified === true && !legacy.data().tripRegistrationId) online += Number(legacy.data().amount) || 0;
  }
  const cash = reg.cashCollected === true ? (Number(reg.cashAmount) > 0 ? Number(reg.cashAmount) : price * seats) : 0;
  const paid = online + cash;
  const c = nextTripCharge({ price, advance, seats, paid });
  const reservation = advance > 0 ? Math.min(advance * seats, c.total) : c.total;
  const state = c.total > 0 && c.due <= 0 ? 'paid' : paid > 0 ? 'part' : 'unpaid';
  const minNext = c.due <= 0 ? 0 : paid >= reservation ? Math.min(c.due, reservation) : reservation - paid;
  return { seats, tier: tierLabel, tierId: (tierOf(trip, reg) || {}).id || '', unitPrice: price, total: c.total, reservation, paid, due: c.due, state, minNext, maxNext: c.due, onlineEnabled: !(trip && trip.onlinePaymentEnabled === false) };
};

const STAFF = ['admin', 'folks_head'];

/** The signed-in member's own yatra dues. */
const getMyTripDues = async (uid) => {
  if (!uid) throw new HttpsError('unauthenticated', 'Please login first');
  // Admins and devotees (guides) are the team, not paying members: nothing is owed by them.
  const meDoc = await db.collection('users').doc(uid).get();
  if (meDoc.exists && STAFF.includes(meDoc.data().role)) return { items: [], totalDue: 0 };
  const snap = await db.collection('trip_registrations').where('userId', '==', uid).get();
  const out = [];
  for (const d of snap.docs) {
    const reg = { id: d.id, ...d.data() };
    if (String(reg.status || '').toLowerCase() === 'cancelled') continue;
    const tripSnap = reg.tripId ? await db.collection('trips').doc(String(reg.tripId)).get() : null;
    const trip = tripSnap && tripSnap.exists ? tripSnap.data() : null;
    out.push({
      registrationId: reg.id, tripId: reg.tripId || '', tripSlug: reg.tripSlug || (trip && trip.slug) || '', title: reg.tripTitle || (trip && trip.title) || 'Yatra',
      status: reg.status || 'pending', startDate: trip && trip.startDate ? String(trip.startDate).slice(0, 10) : '', balanceDueDate: trip && trip.balanceDueDate ? String(trip.balanceDueDate).slice(0, 10) : '',
      ...(await ledgerOf(reg, trip)),
    });
  }
  out.sort((a, b) => String(a.startDate).localeCompare(String(b.startDate)));
  return { items: out, totalDue: out.reduce((n, x) => n + x.due, 0) };
};

/**
 * Everyone going on one yatra, with what each has paid and still owes. An admin sees every traveller. A devotee sees
 * only the FOLK members they guide (or members of a residency they run), so nobody sees another guide's people.
 */
const getTripDues = async (uid, { tripId }) => {
  if (!uid) throw new HttpsError('unauthenticated', 'Please login first');
  const meSnap = await db.collection('users').doc(uid).get();
  const me = meSnap.exists ? { id: uid, ...meSnap.data() } : null;
  if (!me || (me.role !== 'admin' && me.role !== 'folks_head')) throw new HttpsError('permission-denied', 'Only an admin or a devotee can see this');
  if (typeof tripId !== 'string' || !tripId || tripId.includes('/')) throw new HttpsError('invalid-argument', 'Choose a yatra');
  const tripSnap = await db.collection('trips').doc(tripId).get();
  if (!tripSnap.exists) throw new HttpsError('not-found', 'Yatra not found');
  const trip = tripSnap.data();

  const regs = (await db.collection('trip_registrations').where('tripId', '==', tripId).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
  const mine = residencyIdsOf(me);
  const rows = [];
  let hidden = 0;
  for (const reg of regs) {
    if (String(reg.status || '').toLowerCase() === 'cancelled') continue;
    const u = reg.userId ? await db.collection('users').doc(reg.userId).get() : null;
    const member = u && u.exists ? u.data() : {};
    if (STAFF.includes(member.role)) continue; // the team (admin, devotees) owes nothing
    if (me.role !== 'admin') {
      const ok = member.guideId === uid || (member.residencyId && mine.includes(member.residencyId));
      if (!ok) { hidden += 1; continue; }
    }
    rows.push({
      registrationId: reg.id, userId: reg.userId || '', name: reg.userName || member.name || 'Member', phone: reg.userPhone || member.phone || '',
      guideName: member.guideName || '', status: reg.status || 'pending', ...(await ledgerOf(reg, trip)),
    });
  }
  rows.sort((a, b) => b.due - a.due || a.name.localeCompare(b.name));
  const sum = (f) => rows.reduce((n, r) => n + f(r), 0);
  return {
    trip: { id: tripId, title: trip.title || '', priceTiers: tiersOf(trip), price: Number(trip.price) || 0, advanceAmount: Number(trip.advanceAmount) || 0, balanceDueDate: trip.balanceDueDate ? String(trip.balanceDueDate).slice(0, 10) : '', capacity: Number(trip.capacity) || 0 },
    scope: me.role === 'admin' ? 'all' : 'mine',
    summary: {
      registrations: rows.length, seats: sum((r) => r.seats), paidInFull: rows.filter((r) => r.state === 'paid').length,
      partPaid: rows.filter((r) => r.state === 'part').length, notPaid: rows.filter((r) => r.state === 'unpaid').length,
      totalFee: sum((r) => r.total), collected: sum((r) => r.paid), outstanding: sum((r) => r.due),
    },
    rows,
    ...(me.role !== 'admin' ? { hiddenOthers: hidden } : {}),
  };
};

/** Admin only: move a registration to another price category. The new total follows from the trip's own price list. */
const setTripTier = async (uid, { registrationId, tier }) => {
  if (!uid) throw new HttpsError('unauthenticated', 'Please login first');
  const me = await db.collection('users').doc(uid).get();
  if (!me.exists || me.data().role !== 'admin') throw new HttpsError('permission-denied', 'Only an admin can change the category');
  if (typeof registrationId !== 'string' || !registrationId || registrationId.includes('/')) throw new HttpsError('invalid-argument', 'Choose a registration');
  const ref = db.collection('trip_registrations').doc(registrationId);
  const reg = await ref.get();
  if (!reg.exists) throw new HttpsError('not-found', 'Registration not found');
  const trip = await db.collection('trips').doc(String(reg.data().tripId)).get();
  const chosen = trip.exists ? tiersOf(trip.data()).find((t) => t.id === tier) : null;
  if (!chosen) throw new HttpsError('invalid-argument', 'That category is not on this yatra');
  const seats = Number(reg.data().seats) || 1;
  await audit.auditedUpdate(uid, 'trip_registrations', registrationId, { tier: chosen.id, amountDue: chosen.price * seats, updatedAt: new Date().toISOString() });
  return { ok: true, tier: chosen.label, total: chosen.price * seats };
};

module.exports = { getMyTripDues, getTripDues, ledgerOf, setTripTier };
