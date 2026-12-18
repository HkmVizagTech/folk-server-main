'use strict';

const { validateAuth } = require('../middlewares/auth');
const { asObject } = require('../utils/ids');
const dues = require('../services/tripDues.service');

module.exports = {
  getMyTripDues: async (data, context) => dues.getMyTripDues(await validateAuth(context)),
  setTripTier: async (data, context) => dues.setTripTier(await validateAuth(context), asObject(data)),
  getTripDues: async (data, context) => dues.getTripDues(await validateAuth(context), { tripId: asObject(data).tripId }),
};
