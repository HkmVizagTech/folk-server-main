'use strict';

const { Router } = require('express');
const { handleOnCall } = require('../middlewares/onCall');
const { limits } = require('../middlewares/rateLimit');
const checkin = require('../controllers/checkin.controller');

const router = Router();

// All three are reachable by UNAUTHENTICATED callers (a first-time FOLK member has no account). If the caller does
// send a valid Bearer token, a signed-in member is recognised without typing a phone number.
router.post('/getCheckinContext', limits.checkinContext, handleOnCall(checkin.getCheckinContext));
router.post('/lookupAttendee', limits.checkinLookup, handleOnCall(checkin.lookupAttendee));
router.post('/sendCheckinOtp', limits.sendOtp, handleOnCall(checkin.sendCheckinOtp));
router.post('/verifyCheckinOtp', limits.verifyOtp, handleOnCall(checkin.verifyCheckinOtp));
router.post('/submitCheckin', limits.checkinSubmit, handleOnCall(checkin.submitCheckin));

module.exports = router;
