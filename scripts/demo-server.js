'use strict';

/**
 * LOCAL DEMO ONLY. Starts a throwaway Postgres + the real API on http://127.0.0.1:8090 with a few sample people,
 * and accepts `Authorization: Bearer uid:<userId>` instead of a Firebase token, so the UI can be tried without
 * any Firebase / WhatsApp credentials. Everything is deleted when you press Ctrl+C.
 *   npm run demo
 * It refuses to run if NODE_ENV=production.
 */
if (process.env.NODE_ENV === 'production') { console.error('demo-server must never run in production'); process.exit(1); }
process.env.NODE_ENV = 'development';
const { createDatabase } = require('../test/helpers/db');
const { createPool } = require('../src/db/store/pool');

const PORT = Number(process.env.DEMO_PORT) || 8090;

(async () => {
  const dbh = await createDatabase();
  const pool = createPool(dbh.url, { max: 2 });
  await pool.query('CREATE TABLE "system" (id text PRIMARY KEY, data jsonb NOT NULL DEFAULT \'{}\', version bigint NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())');
  await pool.query('INSERT INTO "system" (id, data) VALUES (\'migration\', \'{"source":"firestore","completedAt":"2026-01-01T00:00:00.000Z","counts":{}}\')');
  process.env.DATABASE_URL = dbh.url;
  const admin = require('firebase-admin');
  Object.defineProperty(admin, 'auth', {
    configurable: true,
    value: () => ({ verifyIdToken: async (t) => { if (typeof t === 'string' && t.startsWith('uid:')) return { uid: t.slice(4) }; throw new Error('invalid token'); } }),
  });
  const { db } = require('../src/config/firebase');
  await require('../src/services/database.service').init();
  const put = (id, d) => db.collection('users').doc(id).set({ uid: id, ...d });
  await put('adm', { name: 'Admin', role: 'admin' });
  await put('guide1', { name: 'Prabhu Das', role: 'folks_head', phone: '9876500001' });
  await put('guide2', { name: 'Anand Das', role: 'folks_head', phone: '9876500002' });
  await put('boss', { name: 'Hari Preacher', role: 'devotee', phone: '9876500003' });
  await put('sita', { name: 'Sita Devi', role: 'devotee', phone: '9876511111', phoneNormalized: '919876511111', guideId: 'guide1' });
  await put('rama', { name: 'Rama Das', role: 'devotee', phone: '9876522222', phoneNormalized: '919876522222', guideId: 'guide1' });
  await put('gopal', { name: 'Gopal Krishna', role: 'devotee', phone: '9876533333', phoneNormalized: '919876533333' });
  require('../src/app').listen(PORT, '127.0.0.1', () => console.log(`\nDemo API ready on http://127.0.0.1:${PORT}  (Ctrl+C to stop; all data is thrown away)\n`));
  const stop = async () => { await dbh.drop().catch(() => {}); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
})().catch((e) => { console.error(e); process.exit(1); });
