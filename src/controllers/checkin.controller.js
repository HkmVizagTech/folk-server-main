'use strict';

const service = require('../services/classAttendance.service');

// Public (no login needed): a FOLK member scanning a residency's class QR. See services/classAttendance.service.js.
exports.getCheckinContext = (data, context) => service.getCheckinContext(data, context);
exports.lookupAttendee = (data, context) => service.lookupAttendee(data, context);
exports.submitCheckin = (data, context) => service.submitCheckin(data, context);
exports.submitAppCheckin = (data, context) => service.submitAppCheckin(data, context);
exports.sendCheckinOtp = (data, context) => service.sendCheckinOtp(data, context);
exports.verifyCheckinOtp = (data, context) => service.verifyCheckinOtp(data, context);

const appEvents = require('../services/appEvents.service');
exports.syncAppEvent = (data, context) => appEvents.syncAppEvent(data, context);
exports.appEventAttendance = (data, context) => appEvents.appEventAttendance(data, context);
