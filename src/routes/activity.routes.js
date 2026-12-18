'use strict';

const { Router } = require('express');
const { handleOnCall } = require('../middlewares/onCall');
const { limits } = require('../middlewares/rateLimit');
const c = require('../controllers/activity.controller');

const router = Router();
router.post('/recordActivity', limits.verifyPayment, handleOnCall(c.recordActivity));
router.post('/getMemberActivity', handleOnCall(c.getMemberActivity));
router.post('/getEditHistory', handleOnCall(c.getEditHistory));

module.exports = router;
