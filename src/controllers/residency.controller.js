'use strict';

const { validateAuth } = require('../middlewares/auth');
const { asObject } = require('../utils/ids');
const residency = require('../services/residency.service');
const sessions = require('../services/classSession.service');

// Signed-in callers only. WHAT each may do is decided in the services from the caller's own profile (admin, or a
// member of that residency, or a member with the schedule right), never from anything the request claims.
const authed = (fn) => async (data, context) => fn(await validateAuth(context), asObject(data));

module.exports = {
  // Public (no login): the residencies listed on the website. Safe fields only.
  listPublicResidencies: () => residency.listPublicResidencies(),
  saveResidency: authed(residency.saveResidency),
  assignResidency: authed(residency.assignResidency),
  setResidencyGuides: authed(residency.setResidencyGuides),
  setGuideResidencies: authed(residency.setGuideResidencies),
  listGuides: authed((uid) => residency.listGuides(uid)),
  listMyResidencies: authed((uid) => residency.listMyResidencies(uid)),
  getLastClassSummary: authed((uid) => residency.getLastClassSummary(uid)),
  setAttendancePaused: authed((uid, data) => residency.setAttendancePaused(uid, data)),
  setJoinOpen: authed((uid, data) => residency.setJoinOpen(uid, data)),
  listResidencyOptions: authed((uid) => residency.listResidencyOptions(uid)),
  listResidencies: authed((uid) => residency.listResidencies(uid)),
  getResidencyOverview: authed((uid, d) => residency.getResidencyOverview(uid, { residencyId: d.residencyId })),
  getResidencyMembers: authed((uid, d) => residency.getResidencyMembers(uid, { residencyId: d.residencyId })),
  getMembersClassActivity: authed((uid, d) => residency.getMembersClassActivity(uid, { guideId: d.guideId })),
  getClassAttendance: authed(residency.getClassAttendance),
  getMemberProfile: authed((uid, d) => residency.getMemberProfile(uid, { memberId: d.memberId })),
  getEventAttendance: authed((uid, d) => residency.getEventAttendance(uid, { eventId: d.eventId })),
  markClassAttendanceManual: authed(residency.markClassAttendanceManual),
  removeClassAttendance: authed(residency.removeClassAttendance),
  ensureClassSession: authed(residency.ensureClassSession),
  saveClassRule: authed(residency.saveClassRule),
  deleteClassRule: authed(residency.deleteClassRule),
  rotateResidencySlug: authed(residency.rotateResidencySlug),
  // Pick the fields by name: the request must never supply its own clock.
  exportClassAttendance: authed((uid, d) => residency.exportClassAttendance(uid, { residencyId: d.residencyId, from: d.from, to: d.to })),
  cancelClass: authed(sessions.cancelClass),
  restoreClass: authed(sessions.restoreClass),
  moveClass: authed(sessions.moveClass),
  addExtraClass: authed((uid, d) => sessions.addExtraClass(uid, d)),
};
