'use strict';

/**
 * Residency stays and monthly rent.
 *
 *   FOLK member (not in a residency) -> requestToJoin -> their guide / the residency's guide calls them
 *   guide or admin                   -> startStay: places the member in the residency with a rent plan
 *   every month                      -> one bill per resident (rent_bills), reminders before / on / after the due date
 *   guide or admin                   -> recordRentPayment (cash / UPI / bank), receipts, a table of who has paid
 *
 * Who may do what is decided here from the CALLER's own users row, never from the request:
 *   admin                              everything
 *   guide who runs the residency       its requests, stays, bills and payments
 *   the member's own guide             sees and approves that member's join request
 *   the member                         asks to join, sees their own rent and payments
 */
const { db, admin } = require('../config/firebase');
const { HttpsError } = require('../utils/errors');
const { canManageResidency } = require('../db/policies');

const FV = () => admin.firestore.FieldValue;
const ts = () => FV().serverTimestamp();
const text = (v, max) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');
const isAlreadyExists = (e) => e && (e.code === 6 || e.code === 'already-exists');

const STAFF = ['admin', 'folks_head'];
const MODES = ['cash', 'upi', 'bank', 'online'];
const REQUEST_OPEN = ['new', 'contacted'];
const REMIND_BEFORE_DAYS = 3;
const REMIND_EVERY_OVERDUE_DAYS = 3;

// ------------------------------------------------------------------ helpers
const istDay = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 10);
const monthOf = (day) => day.slice(0, 7);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const money = (v, what, { max = 1000000, min = 0 } = {}) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new HttpsError('invalid-argument', `Enter ${what} as a number`);
  return Math.round(n);
};
const toIso = (v) => { try { const d = v && typeof v.toDate === 'function' ? v.toDate() : v ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d.toISOString() : ''; } catch (e) { return ''; } };
const nameOf = (u) => text(u && (u.name || u.fullName || u.displayName), 80) || 'Member';
const lastMonthDay = (ym) => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
const dueDateOf = (ym, dueDay) => `${ym}-${String(Math.min(dueDay, lastMonthDay(ym))).padStart(2, '0')}`;
const nextMonth = (ym) => { const [y, m] = ym.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };

const loadUser = async (uid) => {
  if (!uid) throw new HttpsError('unauthenticated', 'Please login first');
  const s = await db.collection('users').doc(uid).get();
  return s.exists ? { id: uid, ...s.data() } : null;
};
const loadResidency = async (id) => {
  if (!id || typeof id !== 'string' || id.includes('/')) throw new HttpsError('invalid-argument', 'Choose a residency');
  const s = await db.collection('residencies').doc(id).get();
  if (!s.exists) throw new HttpsError('not-found', 'Residency not found');
  return { id, ...s.data() };
};

/** admin, or a guide who runs the residency (or a member an admin gave the right) */
const canRun = (who, residencyId) => !!who && canManageResidency(who, residencyId);

/** The state of a bill today: paid / upcoming / due / overdue, plus the reminder stage it is in. */
const billView = (b, today) => {
  const paid = (b.payments || []).reduce((n, p) => n + (Number(p.amount) || 0), 0);
  const balance = Math.max(0, (Number(b.amount) || 0) - paid);
  const toDue = daysBetween(today, b.dueDate);
  let status = 'due';
  if (balance <= 0) status = 'paid';
  else if (toDue < 0) status = 'overdue';
  else if (monthOf(b.dueDate) > monthOf(today) && toDue > REMIND_BEFORE_DAYS) status = 'upcoming';
  let stage = null;
  if (status !== 'paid') {
    if (toDue < 0) stage = `overdue-${Math.floor((-toDue - 1) / REMIND_EVERY_OVERDUE_DAYS)}`;
    else if (toDue === 0) stage = 'due-today';
    else if (toDue <= REMIND_BEFORE_DAYS) stage = 'soon';
  }
  return {
    id: b.id, stayId: b.stayId, userId: b.userId, residencyId: b.residencyId, month: b.month, amount: b.amount, dueDate: b.dueDate,
    paid, balance, status, daysToDue: toDue, stage, lastReminderAt: toIso(b.lastReminderAt),
    payments: (b.payments || []).map((p) => ({ amount: p.amount, mode: p.mode, date: p.date, note: p.note || '', by: p.byName || '' })),
  };
};

const stayView = (s) => ({
  id: s.id, userId: s.userId, name: s.name, phone: s.phone || '', residencyId: s.residencyId, residencyName: s.residencyName || '',
  monthlyRent: s.monthlyRent, dueDay: s.dueDay, deposit: s.deposit || 0, depositPaid: s.depositPaid === true, startDate: s.startDate,
  endDate: s.endDate || '', status: s.status,
});

/** Create any missing bills for this stay, from its first month up to the current month. Safe to call any time. */
const ensureBills = async (stay, today) => {
  if (stay.status !== 'active') return;
  let ym = monthOf(stay.startDate);
  const last = monthOf(stay.endDate && stay.endDate < today ? stay.endDate : today);
  for (let i = 0; i < 240 && ym <= last; i += 1, ym = nextMonth(ym)) {
    const id = `${stay.id}_${ym}`;
    // The first bill of a stay that began after its due day is due on the day they joined, not already overdue.
    const due = dueDateOf(ym, stay.dueDay);
    try {
      await db.collection('rent_bills').doc(id).create({
        stayId: stay.id, userId: stay.userId, residencyId: stay.residencyId, name: stay.name, phone: stay.phone || '', month: ym,
        amount: stay.monthlyRent, dueDate: ym === monthOf(stay.startDate) && due < stay.startDate ? stay.startDate : due, payments: [], reminders: {}, createdAt: ts(),
      });
    } catch (e) { if (!isAlreadyExists(e)) throw e; }
  }
};

/** All of a member's stays (a member who moved has one per residency), newest first. */
const staysOf = async (userId) => (await db.collection('stays').where('userId', '==', userId).get()).docs
  .map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => String(b.startDate).localeCompare(String(a.startDate)));
const activeStayOf = async (userId) => (await staysOf(userId)).find((x) => x.status === 'active') || null;

const billsOfStay = async (stayId) => {
  const snap = await db.collection('rent_bills').where('stayId', '==', stayId).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => b.month.localeCompare(a.month));
};

// ------------------------------------------------------------ join request
/** A FOLK member asks to join a residency. Their guide and the residency's guides see it and call them. */
const requestToJoin = async (uid, data, { now = new Date() } = {}) => {
  const who = await loadUser(uid);
  if (!who) throw new HttpsError('permission-denied', 'Please finish your profile first');
  if (STAFF.includes(who.role)) throw new HttpsError('failed-precondition', 'Guides and admins do not need to request a stay');
  const residency = await loadResidency(data && data.residencyId);
  if (residency.kind === 'classroom') throw new HttpsError('failed-precondition', 'This is a FOLK class room: people do not stay here');
  if (residency.active === false || residency.joinOpen === false) throw new HttpsError('failed-precondition', 'This residency is full right now. Please look at another residency or ask your guide.');
  // A resident may ask to move to another residency ("switch"); asking for the one they live in makes no sense.
  const living = await activeStayOf(uid);
  if (living && living.residencyId === residency.id) throw new HttpsError('failed-precondition', 'You already live in this residency');
  const ref = db.collection('join_requests').doc(`${uid}_${residency.id}`);
  const old = await ref.get();
  if (old.exists && REQUEST_OPEN.includes(old.data().status)) return { ok: true, status: old.data().status, already: true, contactPhone: residency.contactPhone || '' };
  const doc = {
    userId: uid, name: nameOf(who), phone: text(who.phone, 20), residencyId: residency.id, residencyName: residency.name || '',
    guideId: who.guideId || '', guideName: text(who.guideName || who.spiritualGuideName, 80), guidePhone: text(who.guidePhone || who.spiritualGuidePhone, 20),
    note: text(data && data.note, 300), status: 'new', day: istDay(now), updatedAt: ts(),
    type: living ? 'switch' : 'join', fromResidencyId: living ? living.residencyId : '', fromResidencyName: living ? living.residencyName || '' : '',
  };
  if (old.exists) await ref.update(doc); else await ref.set({ ...doc, createdAt: ts() });
  // Tell the admin and the residency's guides (best effort: the request is already saved).
  await db.collection('notifications').add({
    type: 'new_join_request', joinResidencyId: residency.id,
    title: doc.type === 'switch' ? 'Request to move residency' : 'New request to join a residency',
    message: `${doc.name} asked to ${doc.type === 'switch' ? 'move to' : 'join'} ${residency.name || 'a residency'}.`,
    link: `residency:${residency.id}`, createdAt: ts(), createdBy: uid,
  }).catch(() => {});
  return { ok: true, status: 'new', contactPhone: residency.contactPhone || '' };
};

const cancelJoinRequest = async (uid, data) => {
  const ref = db.collection('join_requests').doc(`${uid}_${text(data && data.residencyId, 40)}`);
  const s = await ref.get();
  if (!s.exists || !REQUEST_OPEN.includes(s.data().status)) throw new HttpsError('not-found', 'No open request');
  await ref.update({ status: 'cancelled', updatedAt: ts() });
  return { ok: true };
};

const requestView = (r) => ({
  id: r.id, userId: r.userId, name: r.name, phone: r.phone || '', residencyId: r.residencyId, residencyName: r.residencyName || '',
  guideName: r.guideName || '', guidePhone: r.guidePhone || '', note: r.note || '', status: r.status,
  type: r.type || 'join', fromResidencyName: r.fromResidencyName || '', fromOwed: r.fromOwed || 0, createdAt: toIso(r.createdAt) || r.day || '',
});

/** Requests the caller may see: admin all; a guide the requests for residencies they run or from members they guide. */
const listJoinRequests = async (uid, data) => {
  const who = await loadUser(uid);
  if (!who || !STAFF.includes(who.role)) throw new HttpsError('permission-denied', 'Only a FOLK guide or an admin can see join requests');
  const want = data && typeof data.residencyId === 'string' ? data.residencyId : '';
  const snap = await db.collection('join_requests').get();
  const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
    .filter((r) => (!want || r.residencyId === want) && (who.role === 'admin' || r.guideId === uid || canRun(who, r.residencyId)));
  const open = rows.filter((r) => REQUEST_OPEN.includes(r.status));
  const rest = rows.filter((r) => !REQUEST_OPEN.includes(r.status)).sort((a, b) => toIso(b.updatedAt).localeCompare(toIso(a.updatedAt))).slice(0, 30);
  const items = [...open.sort((a, b) => toIso(a.createdAt).localeCompare(toIso(b.createdAt))), ...rest];
  const today = istDay(new Date());
  for (const r of items) {
    if (r.type === 'switch' && REQUEST_OPEN.includes(r.status)) {
      r.fromOwed = (await billsOfStay(`stay_${r.userId}_${r.fromResidencyId}`)).map((b) => billView(b, today)).filter((b) => b.status !== 'paid' && b.status !== 'upcoming').reduce((n, b) => n + b.balance, 0);
    }
  }
  return { items: items.map(requestView) };
};

/** Mark a request called ("contacted") or declined. Approving is done by startStay. */
const updateJoinRequest = async (uid, data) => {
  const who = await loadUser(uid);
  const ref = db.collection('join_requests').doc(text(data && data.id, 100));
  const s = await ref.get();
  if (!s.exists) throw new HttpsError('not-found', 'Request not found');
  const r = s.data();
  if (!who || !STAFF.includes(who.role) || !(who.role === 'admin' || r.guideId === uid || canRun(who, r.residencyId))) throw new HttpsError('permission-denied', 'This request is not yours');
  if (!['contacted', 'declined'].includes(data.status)) throw new HttpsError('invalid-argument', 'Choose contacted or declined');
  if (!REQUEST_OPEN.includes(r.status)) throw new HttpsError('failed-precondition', 'This request is already closed');
  await ref.update({ status: data.status, handledBy: uid, updatedAt: ts() });
  return { ok: true };
};

// -------------------------------------------------------------------- stays
/** Place a member in a residency with a rent plan. Admin, the residency's guide or the member's own guide. */
const startStay = async (uid, data, { now = new Date() } = {}) => {
  const who = await loadUser(uid);
  if (!who || !STAFF.includes(who.role)) throw new HttpsError('permission-denied', 'Only a FOLK guide or an admin can do this');
  const member = await loadUser(text(data && data.userId, 100));
  if (!member) throw new HttpsError('not-found', 'Member not found');
  if (STAFF.includes(member.role)) throw new HttpsError('failed-precondition', 'Guides and admins do not pay rent here');
  const residency = await loadResidency(data.residencyId);
  if (residency.kind === 'classroom') throw new HttpsError('failed-precondition', 'This is a FOLK class room: people do not stay here');
  if (!(who.role === 'admin' || canRun(who, residency.id) || member.guideId === uid)) throw new HttpsError('permission-denied', 'This member is not under your care');
  const today = istDay(now);
  const monthlyRent = money(data.monthlyRent, 'the monthly rent', { min: 1 });
  const dueDay = Number(data.dueDay === undefined || data.dueDay === '' ? 5 : data.dueDay);
  if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 28) throw new HttpsError('invalid-argument', 'The due day must be from 1 to 28');
  const startDate = /^\d{4}-\d{2}-\d{2}$/.test(data.startDate || '') ? data.startDate : today;
  if (startDate > today && monthOf(startDate) > monthOf(today)) throw new HttpsError('invalid-argument', 'The start date cannot be in a later month');
  const ref = db.collection('stays').doc(`stay_${member.id}_${residency.id}`);
  const active = await activeStayOf(member.id);
  const prior = await ref.get();
  let moved = null;
  if (active) {
    // Moving from another residency is allowed only when the member asked for it (a "switch" request) or an admin does it.
    const old = active;
    if (old.residencyId === residency.id) throw new HttpsError('failed-precondition', 'This member already lives in this residency. Change the rent plan instead.');
    const asked = await db.collection('join_requests').doc(`${member.id}_${residency.id}`).get();
    if (!(who.role === 'admin' || (asked.exists && asked.data().type === 'switch'))) throw new HttpsError('failed-precondition', 'This member lives in another residency. They need to ask to switch first.');
    const owed = (await billsOfStay(active.id)).map((b) => billView(b, today)).filter((b) => b.status !== 'paid' && b.status !== 'upcoming').reduce((n, b) => n + b.balance, 0);
    await db.collection('stays').doc(active.id).update({ status: 'ended', endDate: today, movedTo: residency.id, updatedAt: ts() });
    moved = { from: old.residencyName || '', owed };
  }
  const stay = {
    userId: member.id, name: nameOf(member), phone: text(member.phone, 20), residencyId: residency.id, residencyName: residency.name || '',
    guideId: member.guideId || '', monthlyRent, dueDay, deposit: data.deposit ? money(data.deposit, 'the deposit') : 0, depositPaid: data.depositPaid === true,
    startDate, endDate: '', status: 'active', updatedAt: ts(),
  };
  if (prior.exists) await ref.update(stay); else await ref.set({ ...stay, createdAt: ts() });
  await db.collection('users').doc(member.id).update({ residencyId: residency.id, stage: 'resident', ...(moved ? { residencyManage: FV().delete() } : {}), updatedAt: ts() });
  const reqRef = db.collection('join_requests').doc(`${member.id}_${residency.id}`);
  if ((await reqRef.get()).exists) await reqRef.update({ status: 'approved', handledBy: uid, updatedAt: ts() });
  const full = { id: ref.id, ...stay };
  await ensureBills(full, today);
  return { ok: true, stay: stayView(full), ...(moved ? { movedFrom: moved.from, leftOwing: moved.owed } : {}) };
};

const loadStayFor = async (uid, stayId) => {
  const who = await loadUser(uid);
  const s = await db.collection('stays').doc(text(stayId, 100)).get();
  if (!s.exists) throw new HttpsError('not-found', 'Stay not found');
  const stay = { id: s.id, ...s.data() };
  if (!who || !STAFF.includes(who.role) || !(who.role === 'admin' || canRun(who, stay.residencyId) || stay.guideId === uid)) throw new HttpsError('permission-denied', 'This stay is not yours');
  return { who, stay };
};

/** Change the rent plan: the amount (from the next bill on), due day, deposit received. */
const updateStay = async (uid, data) => {
  const { stay } = await loadStayFor(uid, data && data.stayId);
  const patch = { updatedAt: ts() };
  if (data.monthlyRent !== undefined) patch.monthlyRent = money(data.monthlyRent, 'the monthly rent', { min: 1 });
  if (data.dueDay !== undefined) {
    const d = Number(data.dueDay);
    if (!Number.isInteger(d) || d < 1 || d > 28) throw new HttpsError('invalid-argument', 'The due day must be from 1 to 28');
    patch.dueDay = d;
  }
  if (data.deposit !== undefined) patch.deposit = money(data.deposit, 'the deposit');
  if (data.depositPaid !== undefined) patch.depositPaid = data.depositPaid === true;
  await db.collection('stays').doc(stay.id).update(patch);
  return { ok: true };
};

/** The member leaves: no more bills, they go back to being a member without a residency. Old bills stay for the record. */
const endStay = async (uid, data, { now = new Date() } = {}) => {
  const { stay } = await loadStayFor(uid, data && data.stayId);
  if (stay.status !== 'active') throw new HttpsError('failed-precondition', 'This stay has already ended');
  await db.collection('stays').doc(stay.id).update({ status: 'ended', endDate: istDay(now), updatedAt: ts() });
  const u = await db.collection('users').doc(stay.userId).get();
  if (u.exists && u.data().residencyId === stay.residencyId) await db.collection('users').doc(stay.userId).update({ residencyId: FV().delete(), residencyManage: FV().delete(), stage: 'regular', updatedAt: ts() });
  return { ok: true };
};

// ---------------------------------------------------------------- the rent
/** What a member sees: their stay, what is due now, the history, and where they stand on a join request. */
const getMyRent = async (uid, data, { now = new Date() } = {}) => {
  const who = await loadUser(uid);
  if (!who) return { stay: null, bills: [], requests: [] };
  const today = istDay(now);
  const reqSnap = await db.collection('join_requests').where('userId', '==', uid).get();
  const requests = reqSnap.docs.map((d) => requestView({ id: d.id, ...d.data() })).filter((r) => REQUEST_OPEN.includes(r.status));
  const all = await staysOf(uid);
  const stay = all.find((x) => x.status === 'active') || all[0];
  if (!stay) return { stay: null, bills: [], requests, totalDue: 0 };
  await ensureBills(stay, today);
  const residency = await db.collection('residencies').doc(stay.residencyId).get();
  // Bills of every residency the member has lived in: what is still owed to an earlier one stays visible.
  const bills = [];
  for (const st of all) bills.push(...(await billsOfStay(st.id)).map((b) => ({ ...billView(b, today), residencyName: st.residencyName || '' })));
  bills.sort((a, b) => b.month.localeCompare(a.month));
  const open = bills.filter((b) => b.status !== 'paid');
  const next = open.slice().sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0] || null;
  const rd = residency.exists ? residency.data() : {};
  return {
    stay: stayView(stay), bills, next, totalDue: open.reduce((n, b) => n + b.balance, 0), requests,
    contact: { phone: text(rd.contactPhone, 20), guideName: text(who.guideName, 80), guidePhone: text(who.guidePhone, 20) },
  };
};

/** One residency's rent for a month: every resident with their bill, and the totals. For guides and the admin. */
const getResidencyRent = async (uid, data, { now = new Date() } = {}) => {
  const who = await loadUser(uid);
  const residencyId = text(data && data.residencyId, 40);
  if (!canRun(who, residencyId)) throw new HttpsError('permission-denied', 'You do not run this residency');
  const today = istDay(now);
  const month = /^\d{4}-\d{2}$/.test((data && data.month) || '') ? data.month : monthOf(today);
  const snap = await db.collection('stays').where('residencyId', '==', residencyId).get();
  const stays = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((s) => s.status === 'active');
  const rows = [];
  for (const stay of stays) {
    await ensureBills(stay, today);
    const bill = await db.collection('rent_bills').doc(`${stay.id}_${month}`).get();
    const all = (await billsOfStay(stay.id)).map((b) => billView(b, today));
    rows.push({
      stay: stayView(stay), bill: bill.exists ? billView({ id: bill.id, ...bill.data() }, today) : null,
      overdueMonths: all.filter((b) => b.status === 'overdue').length, owed: all.filter((b) => b.status !== 'paid' && b.status !== 'upcoming').reduce((n, b) => n + b.balance, 0),
    });
  }
  rows.sort((a, b) => (b.owed - a.owed) || a.stay.name.localeCompare(b.stay.name));
  const billed = rows.reduce((n, r) => n + (r.bill ? r.bill.amount : 0), 0);
  const collected = rows.reduce((n, r) => n + (r.bill ? r.bill.paid : 0), 0);
  // Members an admin placed here before rent existed: no rent plan yet, so no bill. The guide sets one with "Set rent".
  const placed = (await db.collection('users').where('residencyId', '==', residencyId).get()).docs
    .map((d) => ({ id: d.id, ...d.data() })).filter((u) => !STAFF.includes(u.role) && !stays.some((s) => s.userId === u.id));
  const unplanned = placed.map((u) => ({ id: u.id, name: nameOf(u), phone: text(u.phone, 20) })).sort((x, y) => x.name.localeCompare(y.name));
  // People who left (or moved away) still owing rent here: the bills stay with the residency they were made for.
  const ended = (await db.collection('stays').where('residencyId', '==', residencyId).get()).docs.map((d) => ({ id: d.id, ...d.data() })).filter((x) => x.status === 'ended');
  const formerOwing = [];
  for (const e of ended) {
    const owed = (await billsOfStay(e.id)).map((b) => billView(b, today)).filter((b) => b.status !== 'paid' && b.status !== 'upcoming').reduce((n, b) => n + b.balance, 0);
    if (owed > 0) formerOwing.push({ stayId: e.id, name: e.name, phone: e.phone || '', owed, endDate: e.endDate || '' });
  }
  const res = await loadResidency(residencyId);
  return { month, rows, unplanned, formerOwing, defaultRent: Number.isFinite(res.rentFrom) ? res.rentFrom : null, residencyName: res.name || '', totals: { residents: rows.length, billed, collected, pending: Math.max(0, billed - collected), overdue: rows.filter((r) => r.bill && r.bill.status === 'overdue').length } };
};

/** A guide or the admin records money received for a bill (cash, UPI, bank). The bill stays as a record. */
const recordRentPayment = async (uid, data, { now = new Date() } = {}) => {
  const who = await loadUser(uid);
  const ref = db.collection('rent_bills').doc(text(data && data.billId, 120));
  const s = await ref.get();
  if (!s.exists) throw new HttpsError('not-found', 'Bill not found');
  const bill = { id: s.id, ...s.data() };
  if (!canRun(who, bill.residencyId)) throw new HttpsError('permission-denied', 'You do not run this residency');
  const today = istDay(now);
  const before = billView(bill, today);
  const amount = money(data.amount, 'the amount', { min: 1 });
  if (amount > before.balance) throw new HttpsError('invalid-argument', `Only ₹${before.balance.toLocaleString('en-IN')} is left on this bill`);
  const mode = MODES.includes(data.mode) ? data.mode : 'cash';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(data.date || '') && data.date <= today ? data.date : today;
  const payments = [...(bill.payments || []), { amount, mode, date, note: text(data.note, 120), by: uid, byName: nameOf(who), at: now.toISOString() }];
  await ref.update({ payments, updatedAt: ts() });
  return { ok: true, bill: billView({ ...bill, payments }, today) };
};

/** Undo the last payment on a bill (a typing mistake). Admin or the residency's guide. */
const removeLastRentPayment = async (uid, data, { now = new Date() } = {}) => {
  const who = await loadUser(uid);
  const ref = db.collection('rent_bills').doc(text(data && data.billId, 120));
  const s = await ref.get();
  if (!s.exists) throw new HttpsError('not-found', 'Bill not found');
  const bill = { id: s.id, ...s.data() };
  if (!canRun(who, bill.residencyId)) throw new HttpsError('permission-denied', 'You do not run this residency');
  const payments = (bill.payments || []).slice(0, -1);
  await ref.update({ payments, updatedAt: ts() });
  return { ok: true, bill: billView({ ...bill, payments }, istDay(now)) };
};

/** The message a guide sends to remind a resident (the client opens it in WhatsApp), and a note that it was sent. */
const reminderText = (name, bill, residencyName) => {
  const amt = `₹${Number(bill.balance).toLocaleString('en-IN')}`;
  const when = bill.status === 'overdue' ? `was due on ${bill.dueDate}` : `is due on ${bill.dueDate}`;
  return `Hare Krishna ${name} 🙏 Your rent of ${amt} for ${residencyName || 'the FOLK residency'} ${when}. Please pay your guide and let them know. Thank you!`;
};

const markReminded = async (uid, data) => {
  const who = await loadUser(uid);
  const ref = db.collection('rent_bills').doc(text(data && data.billId, 120));
  const s = await ref.get();
  if (!s.exists) throw new HttpsError('not-found', 'Bill not found');
  if (!canRun(who, s.data().residencyId)) throw new HttpsError('permission-denied', 'You do not run this residency');
  await ref.update({ lastReminderAt: ts() });
  return { ok: true };
};

module.exports = {
  requestToJoin, cancelJoinRequest, listJoinRequests, updateJoinRequest, startStay, updateStay, endStay, getMyRent, getResidencyRent,
  recordRentPayment, removeLastRentPayment, markReminded,
  _internal: { ensureBills, billView, billsOfStay, istDay, reminderText, REMIND_BEFORE_DAYS, dueDateOf, nextMonth },
};
