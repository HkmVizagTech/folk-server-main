'use strict';

const { db } = require('../config/firebase');
const { HttpsError } = require('../utils/errors');

/** Collections whose edits the admin wants to see, with the label used on the history page. */
const WATCHED = {
  trips: { label: 'Yatra', titleOf: (d) => d.title || d.name || 'Yatra' },
  residencies: { label: 'Residency', titleOf: (d) => d.name || 'Residency' },
  trip_registrations: { label: 'Yatra registration', titleOf: (d) => d.userName || d.name || d.fullName || 'Registration' },
  weekly_programs: { label: 'Class timetable', titleOf: (d) => d.title || 'Class' },
};

/** Counters and timestamps that change on their own: not an edit by a person. */
const NOISE = new Set(['updatedAt', 'createdAt', 'seatsTaken', 'seatsBooked', 'lastSeenAt', 'slugAliases']);

const plainOf = (v) => {
  if (v === undefined) return null;
  if (v === null || typeof v !== 'object') return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? v : String(v);
  if (Array.isArray(v)) return v.map(plainOf);
  if (v.constructor && v.constructor !== Object && typeof v.toString === 'function' && v.toString !== Object.prototype.toString) return String(v);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plainOf(x)]));
};
const same = (a, b) => JSON.stringify(plainOf(a)) === JSON.stringify(plainOf(b));
const clip = (v) => { const s = JSON.stringify(plainOf(v)); return s && s.length > 2000 ? `${s.slice(0, 2000)}…` : plainOf(v); };

/** Field by field: [{field, old, new}] for everything that really changed. */
const diffDocs = (before, after) => {
  const b = before || {}; const a = after || {};
  const keys = new Set([...Object.keys(b), ...Object.keys(a)]);
  const out = [];
  for (const k of [...keys].sort()) {
    if (NOISE.has(k)) continue;
    if (!same(b[k], a[k])) out.push({ field: k, old: b[k] === undefined ? null : clip(b[k]), new: a[k] === undefined ? null : clip(a[k]) });
  }
  return out;
};

/** The audit_log document for one change, or null when nothing a person would care about changed. */
const entryFor = ({ actor, collection, docId, before, after }) => {
  const w = WATCHED[collection];
  if (!w) return null;
  const type = !before ? 'create' : !after ? 'delete' : 'update';
  const changes = type === 'update' ? diffDocs(before, after) : [];
  if (type === 'update' && !changes.length) return null;
  const doc = after || before || {};
  return {
    actorId: actor.uid || '', actorName: actor.name || '', actorRole: actor.role || '',
    docCollection: collection, kind: w.label, docId, title: String(w.titleOf(doc)).slice(0, 120), editType: type, changes,
    tripId: collection === 'trip_registrations' ? String(doc.tripId || '') : collection === 'trips' ? docId : '',
    residencyId: collection === 'residencies' ? docId : String(doc.residencyId || ''),
    editedAt: new Date().toISOString(),
  };
};

const actorOf = async (uid) => {
  const s = await db.collection('users').doc(uid).get();
  const u = s.exists ? s.data() : {};
  return { uid, name: u.name || u.fullName || u.displayName || '', role: u.role || '' };
};

/** For server code that edits a document directly: update it and keep the old and new values. */
const auditedUpdate = async (uid, collection, docId, patch) => {
  const ref = db.collection(collection).doc(docId);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : null;
  await ref.update(patch);
  if (!before || !WATCHED[collection]) return;
  const after = (await ref.get()).data();
  const entry = entryFor({ actor: await actorOf(uid), collection, docId, before, after });
  if (entry) await db.collection('audit_log').doc().create(entry);
};

/** Admin: the edit history, newest first. Filters: who (actorId / role), tripId, residencyId, collection. */
const getEditHistory = async (uid, f = {}) => {
  if (!uid) throw new HttpsError('unauthenticated', 'Please login first');
  const me = await db.collection('users').doc(uid).get();
  if (!me.exists || me.data().role !== 'admin') throw new HttpsError('permission-denied', 'Only an admin can see this');
  const snap = await db.collection('audit_log').get();
  let rows = snap.docs.map((d) => ({ id: d.id, ...d.data(), at: String(d.data().editedAt || '') }));
  if (f.actorId) rows = rows.filter((r) => r.actorId === f.actorId);
  if (f.collection) rows = rows.filter((r) => r.docCollection === f.collection);
  if (f.tripId) rows = rows.filter((r) => r.tripId === f.tripId);
  if (f.residencyId) rows = rows.filter((r) => r.residencyId === f.residencyId);
  if (f.excludeAdmins) rows = rows.filter((r) => r.actorRole !== 'admin');
  rows.sort((a, b) => b.at.localeCompare(a.at));
  const actors = new Map();
  for (const r of rows) if (r.actorId && !actors.has(r.actorId)) actors.set(r.actorId, { id: r.actorId, name: r.actorName || 'Unknown', role: r.actorRole });
  return { rows: rows.slice(0, 300), actors: [...actors.values()], total: rows.length };
};

module.exports = { WATCHED, diffDocs, entryFor, actorOf, auditedUpdate, getEditHistory };
