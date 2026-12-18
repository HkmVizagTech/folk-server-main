'use strict';
const { t } = require('./dsl');

/** One edit of a watched document (yatra, residency, registration, class timetable): who, what, old and new value. Server only. */
module.exports = {
  collection: 'audit_log',
  table: 'audit_log',
  idFormat: '20-char auto id',
  columns: [
    t.text('actorId'), t.text('actorName'), t.text('actorRole'),
    t.text('docCollection'), t.text('kind'), t.text('docId'), t.text('title'),
    t.text('editType', { enum: ['create', 'update', 'delete'] }),
    t.jsonb('changes'),                   // [{field, old, new}]
    t.text('tripId'), t.text('residencyId'),
    t.ts('editedAt'),
  ],
  indexes: [{ columns: ['edited_at'] }, { columns: ['actor_id'] }],
};
