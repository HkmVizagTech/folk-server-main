'use strict';
const { t } = require('./dsl');

/** One FOLK member marked present at one class session. "Absent" is the absence of a row. */
module.exports = {
  collection: 'class_attendance',
  table: 'class_attendance',
  idFormat: '<sessionId>_<userId>',
  columns: [
    t.text('sessionId'), t.text('residencyId'), t.text('userId'), t.text('name'),
    t.text('homeResidencyId'),
    t.bool('isVisitor'),                  // home residency differs from the session's residency
    t.text('method', { enum: ['residency-qr', 'staff-manual', 'staff-qr'] }),
    t.text('source'),                     // new-member | device-token | phone | login
    t.text('markedBy'),
    t.ts('markedAt'),
    t.text('deviceId'), t.text('ipHash'),
    t.int('distanceM', { min: 0 }),
    t.bool('flagged'),
  ],
  unique: [{ columns: ['session_id', 'user_id'] }],
  indexes: [
    { columns: ['residency_id', 'session_id'] },
    { columns: ['user_id'] },
  ],
};
