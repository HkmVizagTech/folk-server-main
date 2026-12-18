'use strict';

const { Router } = require('express');

const router = Router();

router.use(require('./system.routes'));
router.use(require('./data.routes'));
router.use(require('./events.routes'));
router.use(require('./checkin.routes'));
router.use(require('./residency.routes'));
router.use(require('./rent.routes'));
router.use(require('./memberEvents.routes'));
router.use(require('./sadhana.routes'));
router.use(require('./seva.routes'));
router.use(require('./payments.routes'));
router.use(require('./tripDues.routes'));
router.use(require('./activity.routes'));
router.use(require('./uploads.routes'));
router.use(require('./admin.routes'));
router.use(require('./otp.routes'));
router.use(require('./contact.routes'));
router.use(require('./broadcast.routes'));

module.exports = router;
