'use strict';

const { validateAuth } = require('../middlewares/auth');
const { asObject } = require('../utils/ids');
const dues = require('../services/tripDues.service');

module.exports = {
  getMyTripDues: async (data, context) => dues.getMyTripDues(await validateAuth(context)),
  getTripDues: async (data, context) => dues.getTripDues(await validateAuth(context), { tripId: asObject(data).tripId }),
};
