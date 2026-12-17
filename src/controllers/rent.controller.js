'use strict';

const { validateAuth } = require('../middlewares/auth');
const { asObject } = require('../utils/ids');
const rent = require('../services/rent.service');

// Signed-in callers only. What each may do is decided in the service from the caller's own profile.
const authed = (fn) => async (data, context) => fn(await validateAuth(context), asObject(data));

module.exports = {
  requestToJoin: authed(rent.requestToJoin),
  cancelJoinRequest: authed(rent.cancelJoinRequest),
  listJoinRequests: authed(rent.listJoinRequests),
  updateJoinRequest: authed(rent.updateJoinRequest),
  startStay: authed(rent.startStay),
  updateStay: authed(rent.updateStay),
  endStay: authed(rent.endStay),
  getMyRent: authed(rent.getMyRent),
  getResidencyRent: authed(rent.getResidencyRent),
  recordRentPayment: authed(rent.recordRentPayment),
  removeLastRentPayment: authed(rent.removeLastRentPayment),
  markReminded: authed(rent.markReminded),
};
