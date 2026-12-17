'use strict';

const { validateAuth } = require('../middlewares/auth');
const { asObject } = require('../utils/ids');
const events = require('../services/memberEvents.service');

// Signed-in: the person who made an event tells the right members' phones about it (once).
exports.notifyEvent = async (data, context) => events.notifyEvent(await validateAuth(context), asObject(data));
// The app's server asks what one member should see in its Events list (shared key, see checkin.routes).
exports.appMemberEvents = (data) => events.memberEvents(asObject(data));
