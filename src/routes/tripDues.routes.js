'use strict';

const { Router } = require('express');
const { handleOnCall } = require('../middlewares/onCall');
const c = require('../controllers/tripDues.controller');

const router = Router();
for (const name of Object.keys(c)) router.post(`/${name}`, handleOnCall(c[name]));

module.exports = router;
