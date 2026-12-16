'use strict';

const { Router } = require('express');
const { handleOnCall } = require('../middlewares/onCall');
const { limits } = require('../middlewares/rateLimit');
const c = require('../controllers/contact.controller');

const router = Router();
// Public on purpose (visitors are not signed in): validated in the controller, limited per IP here.
router.post('/submitContactMessage', limits.contactForm, handleOnCall(c.submitContactMessage));

module.exports = router;
