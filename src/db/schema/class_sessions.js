'use strict';
const { t } = require('./dsl');

/**
 * One FOLK class occurrence of one residency on one local date. Created from the weekly rule the first time it
 * matters (idempotent: the id is deterministic) or by an admin / residency preacher (cancel, move, extra class).
 */
module.exports = {
  collection: 'class_sessions',
  table: 'class_sessions',
  idFormat: '<residencyId>_<YYYY-MM-DD>_<slot>  (slot = weekly_programs id for a rule class, "extra-HHMM" for a one-off)',
  columns: [
    t.text('residencyId'), t.text('programId'), t.text('slot'),
    t.date('date'),                       // the residency's LOCAL calendar date
    t.ts('startsAt'), t.ts('endsAt'),
    t.text('status', { enum: ['scheduled', 'cancelled', 'rescheduled'] }),
    t.text('origin', { enum: ['rule', 'admin'] }),
    t.text('title'), t.text('note'),
    t.text('createdBy'), t.ts('createdAt'), t.ts('updatedAt'),
  ],
  unique: [{ columns: ['residency_id', 'date', 'slot'] }],
  indexes: [{ columns: ['residency_id', 'date'] }],
};
