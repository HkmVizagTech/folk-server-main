'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { paymentDetails } = require('../src/utils/paymentDetails');

test('keeps the UPI id and bank reference, drops what is missing', () => {
  assert.deepEqual(paymentDetails({ vpa: ' roop@ybl ', acquirer_data: { upi_transaction_id: '612345678901' } }), { vpa: 'roop@ybl', utr: '612345678901' });
  assert.deepEqual(paymentDetails({ method: 'card', acquirer_data: { rrn: null } }), {});
  assert.deepEqual(paymentDetails(null), {});
  assert.deepEqual(paymentDetails({ bank: 'HDFC' }), { bank: 'HDFC' });
});
