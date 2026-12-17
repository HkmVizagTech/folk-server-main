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

  // Sample yatras so the Yatras pages show something real: two coming up, three already done with photo galleries.
  const MEDIA = 'https://pub-0442eb2a1ea84738818c7445dae5c208.r2.dev/site/photos';
  const ph = (n) => `${MEDIA}/${n}.jpg`;
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const trip = (id, d) => db.collection('trips').doc(id).set({ registrationOpen: true, onlinePaymentEnabled: false, cashPaymentEnabled: true, ...d });
  await trip('t-vrindavan', { slug: 'vrindavan-braj-parikrama', title: 'Vrindavan & Braj Parikrama', subtitle: 'Five days in the land of Krishna', location: 'Vrindavan, Uttar Pradesh', status: 'upcoming', startDate: day(32), endDate: day(37), durationLabel: '5 days', price: 14500, originalPrice: 16000, advanceAmount: 3000, capacity: 40, seatsTaken: 0, coverImage: ph('program-yatras'), gallery: [ph('about-main'), ph('program-sessions')], description: 'Walk the holy places of Braj with the FOLK crew: Banke Bihari, Radha Raman, Govardhan and Radha Kund, with daily kirtan and prasadam.', highlights: ['Govardhan Parikrama', 'Evening arati at Krishna-Balaram Mandir', 'Radha Kund bath', 'Kirtan every evening'], inclusions: ['Train tickets (sleeper)', 'Stay and prasadam', 'Local transport', 'A FOLK guide throughout'], exclusions: ['Personal expenses'], itinerary: [{ day: 1, title: 'Depart Visakhapatnam', details: 'Meet at the station, kirtan on the train, reach Mathura the next evening.' }, { day: 2, title: 'Vrindavan darshan', details: 'Banke Bihari, Radha Raman and Seva Kunj.' }, { day: 3, title: 'Govardhan Parikrama', details: 'The 21 km walk, with stops for prasadam and kirtan.' }], departFrom: 'Visakhapatnam', locations: [{ name: 'Mathura', description: 'The birthplace of Krishna.', image: ph('program-sessions') }, { name: 'Vrindavan', description: 'The temple town of Krishna.', image: ph('about-main') }, { name: 'Govardhan', description: 'The sacred hill.', image: ph('program-yatras') }, { name: 'Radha Kund', description: 'The holiest of kunds.', image: ph('program-seva') }], meetingPoint: 'Visakhapatnam railway station', contactPhone: '+91 89777 61187' });
  await trip('t-puri', { slug: 'jagannath-puri-ratha-yatra', title: 'Jagannath Puri', subtitle: 'A weekend at the shore of the Lord', location: 'Puri, Odisha', status: 'upcoming', startDate: day(75), endDate: day(77), durationLabel: '3 days', price: 6500, advanceAmount: 1500, capacity: 30, seatsTaken: 0, coverImage: ph('program-youth'), gallery: [], description: 'A short pilgrimage to Puri by road with the crew: darshan, the beach at sunrise and kirtan on Grand Road.', highlights: ['Jagannath darshan', 'Sunrise on the beach'], inclusions: ['Bus both ways', 'Stay and prasadam'], exclusions: [], itinerary: [], departFrom: 'Visakhapatnam', locations: [{ name: 'Jagannath Temple', description: '', image: ph('program-youth') }, { name: 'Gundicha Temple', description: '', image: '' }, { name: 'Puri Beach', description: '', image: '' }], meetingPoint: 'Hare Krishna Vaikuntham, Gambhiram' });
  await trip('t-tirupati', { slug: 'tirupati-balaji-yatra', title: 'Tirupati Balaji Yatra', subtitle: 'Darshan at the seven hills', location: 'Tirupati, Andhra Pradesh', status: 'completed', startDate: day(-60), endDate: day(-58), durationLabel: '3 days', price: 5200, capacity: 40, seatsTaken: 38, coverImage: ph('program-sessions'), gallery: [ph('program-sessions'), ph('program-workshops'), ph('program-youth'), ph('program-seva'), ph('about-main'), ph('hero-main')], description: 'Thirty-eight of us climbed to the hills and sang all the way up.', highlights: ['Sri Venkateswara darshan', 'Walk up the Alipiri steps'], inclusions: [], exclusions: [], itinerary: [], locations: [{ name: 'Tirumala', description: 'The seven hills.', image: ph('program-sessions') }] });
  await trip('t-govardhan', { slug: 'govardhan-puja-day-trip', title: 'Govardhan Puja Celebration', subtitle: 'A day of kirtan and annakut', location: 'Simhachalam, Visakhapatnam', status: 'completed', startDate: day(-35), endDate: day(-35), durationLabel: '1 day', price: 0, capacity: 60, seatsTaken: 54, coverImage: ph('about-main'), gallery: [ph('about-main'), ph('program-seva'), ph('about-main'), ph('stay-main')], description: 'Annakut, kirtan and a hill-top feast with fifty-four of us.', highlights: [], inclusions: [], exclusions: [], itinerary: [], locations: [] });
  // Earlier runs of the Vrindavan yatra: they link to the 2027 edition by title, so its page shows the history.
  await trip('t-vrindavan-2026', { slug: 'vrindavan-braj-parikrama-2026', title: 'Vrindavan & Braj Parikrama 2026', subtitle: 'Five days in the land of Krishna', location: 'Vrindavan, Uttar Pradesh', status: 'completed', startDate: day(-335), endDate: day(-330), durationLabel: '5 days', price: 13500, capacity: 40, seatsTaken: 36, coverImage: ph('about-main'), gallery: [ph('program-yatras'), ph('program-sessions'), ph('program-seva'), ph('hero-main')], description: 'Thirty-six of us walked Govardhan together.', highlights: [], inclusions: [], exclusions: [], itinerary: [], departFrom: 'Visakhapatnam', locations: [{ name: 'Vrindavan', description: '', image: ph('about-main') }, { name: 'Govardhan', description: '', image: ph('program-yatras') }] });
  await trip('t-vrindavan-2025', { slug: 'vrindavan-braj-parikrama-2025', title: 'Vrindavan & Braj Parikrama 2025', subtitle: 'Our first Braj yatra', location: 'Vrindavan, Uttar Pradesh', status: 'completed', startDate: day(-700), endDate: day(-695), durationLabel: '5 days', price: 12000, capacity: 30, seatsTaken: 29, coverImage: ph('program-yatras'), gallery: [ph('program-workshops'), ph('program-youth'), ph('about-main')], description: 'Where it began.', highlights: [], inclusions: [], exclusions: [], itinerary: [], departFrom: 'Visakhapatnam', locations: [{ name: 'Vrindavan', description: '', image: '' }] });
  await trip('t-araku', { slug: 'araku-valley-youth-camp', title: 'Araku Valley Youth Camp', subtitle: 'Two days away from screens', location: 'Araku Valley', status: 'completed', startDate: day(-120), endDate: day(-119), durationLabel: '2 days', price: 2800, capacity: 35, seatsTaken: 35, coverImage: ph('program-workshops'), gallery: [ph('program-workshops'), ph('program-youth'), ph('hero-main')], description: 'Workshops on the mind in the hills, plus bonfire kirtan.', highlights: [], inclusions: [], exclusions: [], itinerary: [], locations: [] });
  // The class reminders run here too, so the whole flow can be tried locally.
  require('../src/jobs/classReminders').start();
  require('../src/app').listen(PORT, '127.0.0.1', () => console.log(`\nDemo API ready on http://127.0.0.1:${PORT}  (Ctrl+C to stop; all data is thrown away)\n`));
  const stop = async () => { await dbh.drop().catch(() => {}); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
})().catch((e) => { console.error(e); process.exit(1); });
