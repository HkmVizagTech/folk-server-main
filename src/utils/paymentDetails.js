'use strict';

/**
 * What a Razorpay payment tells us about who paid and how, kept so staff can match a payment to a PhonePe / bank
 * statement line: the payer's UPI id, the bank reference (UTR / RRN) and the bank for net banking. Only fields that are
 * present are returned, so saving it never overwrites an earlier value with nothing.
 */
const text = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : null);

const paymentDetails = (entity) => {
  const e = entity || {};
  const acq = e.acquirer_data || {};
  const out = {
    vpa: text(e.vpa),
    utr: text(acq.upi_transaction_id) || text(acq.rrn) || text(acq.bank_transaction_id) || text(acq.authentication_reference_number),
    bank: text(e.bank),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v));
};

module.exports = { paymentDetails };
