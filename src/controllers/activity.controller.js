'use strict';

const { validateAuth } = require('../middlewares/auth');
const { asObject } = require('../utils/ids');
const activity = require('../services/activity.service');
const audit = require('../services/audit.service');

module.exports = {
  recordActivity: async (data, context) => activity.recordActivity(await validateAuth(context), { newSession: asObject(data).newSession === true }),
  getMemberActivity: async (data, context) => activity.getMemberActivity(await validateAuth(context)),
  getEditHistory: async (data, context) => {
    const d = asObject(data);
    const str = (v) => (typeof v === 'string' ? v.slice(0, 200) : '');
    return audit.getEditHistory(await validateAuth(context), { actorId: str(d.actorId), collection: str(d.collection), tripId: str(d.tripId), residencyId: str(d.residencyId), excludeAdmins: d.excludeAdmins === true });
  },
};
