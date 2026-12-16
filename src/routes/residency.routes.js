'use strict';

const { Router } = require('express');
const { handleOnCall } = require('../middlewares/onCall');
const { limits } = require('../middlewares/rateLimit');
const c = require('../controllers/residency.controller');

const router = Router();

router.post('/listPublicResidencies', limits.publicResidencies, handleOnCall(c.listPublicResidencies));
for (const name of Object.keys(c)) if (name !== 'listPublicResidencies') router.post(`/${name}`, handleOnCall(c[name]));

module.exports = router;
