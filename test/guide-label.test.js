'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { guideLabel } = require('../src/utils/guideLabel');

test('a guide is shown with their code first, or by name when there is no code', () => {
  assert.equal(guideLabel({ name: 'Gopeshwara Dasa', guideCode: 'gpvd' }), 'GPVD · Gopeshwara Dasa');
  assert.equal(guideLabel({ name: '  Sai  ' }), 'Sai');
  assert.equal(guideLabel({ guideCode: 'MKGD' }), 'MKGD');
  assert.equal(guideLabel(null), '');
});
