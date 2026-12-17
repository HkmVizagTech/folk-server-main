'use strict';

const { Router } = require('express');
const { handleOnCall } = require('../middlewares/onCall');
const { limits } = require('../middlewares/rateLimit');
const checkin = require('../controllers/checkin.controller');

const crypto = require('crypto');
const env = require('../config/env');

const router = Router();

// Only the Vaikuntham app's server may call this: it vouches for the person with the shared integration key.
const requireAppKey = (req, res, next) => {
  const want = env.integration.appKey;
  if (!want) return res.status(503).json({ error: { message: 'App check-in is not set up', status: 503 } });
  const got = String(req.get('x-api-key') || '');
  const a = Buffer.from(got); const b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: { message: 'Not allowed', status: 401 } });
  return next();
};

// All three are reachable by UNAUTHENTICATED callers (a first-time FOLK member has no account). If the caller does
// send a valid Bearer token, a signed-in member is recognised without typing a phone number.
router.post('/getCheckinContext', limits.checkinContext, handleOnCall(checkin.getCheckinContext));
router.post('/lookupAttendee', limits.checkinLookup, handleOnCall(checkin.lookupAttendee));
router.post('/sendCheckinOtp', limits.sendOtp, handleOnCall(checkin.sendCheckinOtp));
router.post('/verifyCheckinOtp', limits.verifyOtp, handleOnCall(checkin.verifyCheckinOtp));
router.post('/appCheckin', limits.checkinSubmit, requireAppKey, handleOnCall(checkin.submitAppCheckin));
router.post('/appSyncEvent', limits.checkinSubmit, requireAppKey, handleOnCall(checkin.syncAppEvent));
router.post('/appMemberEvents', limits.checkinSubmit, requireAppKey, handleOnCall(require('../controllers/memberEvents.controller').appMemberEvents));
router.post('/appEventAttendance', limits.checkinSubmit, requireAppKey, handleOnCall(checkin.appEventAttendance));
router.post('/submitCheckin', limits.checkinSubmit, handleOnCall(checkin.submitCheckin));

module.exports = router;
