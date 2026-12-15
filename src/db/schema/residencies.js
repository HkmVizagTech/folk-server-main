'use strict';
const { t } = require('./dsl');

/**
 * A FOLK residency (a physical centre with its own weekly class). Its permanent QR encodes only `slug`;
 * what the QR does on a given day is decided from class_sessions / weekly_programs at scan time.
 */
module.exports = {
  collection: 'residencies',
  table: 'residencies',
  idFormat: '20-char auto id',
  columns: [
    t.text('name'), t.text('slug'), t.text('address'), t.text('mapUrl'),
    t.text('timezone'),          // IANA name, default Asia/Kolkata
    t.bool('active'),            // absent = active
    // Check-in window around the class start, in minutes (absent = 60 before / 120 after).
    t.int('checkinOpensMin', { min: 0, max: 720 }), t.int('checkinClosesMin', { min: 0, max: 720 }),
    t.jsonb('geo'),              // { lat, lng, radiusM } or null
    t.text('geoMode', { enum: ['off', 'flag', 'block'] }),
    t.bool('requireOtp'),
    t.textArray('slugAliases'),  // retired slugs after a break-glass rotation
    t.text('headId'), t.text('createdBy'), t.ts('createdAt'), t.ts('updatedAt'),
  ],
  unique: [{ columns: ['slug'] }],
};
