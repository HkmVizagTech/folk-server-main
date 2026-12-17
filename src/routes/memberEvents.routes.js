'use strict';

const { Router } = require('express');
const { handleOnCall } = require('../middlewares/onCall');
const c = require('../controllers/memberEvents.controller');

const router = Router();
router.post('/notifyEvent', handleOnCall(c.notifyEvent));

module.exports = router;
