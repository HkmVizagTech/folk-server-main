'use strict';

const { admin, db } = require('../config/firebase');
const { normalizePhone, isValidIndianPhone } = require('../utils/phone');

const TOPICS = ['General question', 'Joining FOLK', 'Programs and events', 'Residency / hostel stay', 'Yatras', 'Seva / volunteering', 'Donations', 'Something else'];
const clean = (v, max) => String(v === undefined || v === null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);

/**
 * POST /submitContactMessage  (public: nobody has to sign in to ask a question)
 * Saved to contact_messages with status "new" so the team sees it under Reports & messages.
 * A hidden `website` field catches bots; a per-IP limit is applied on the route.
 */
exports.submitContactMessage = async (data) => {
  const d = data && typeof data === 'object' ? data : {};
  // Bots fill every field. Pretend it worked, store nothing.
  if (clean(d.website, 200)) return { sent: true };

  const name = clean(d.name, 80);
  const message = clean(d.message, 2000);
  const email = clean(d.email, 120);
  const phone = normalizePhone(d.phone);
  if (name.length < 2) throw new Error('Please tell us your name.');
  if (!isValidIndianPhone(phone)) throw new Error('Please enter a valid 10-digit mobile number so we can call or WhatsApp you back.');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new Error('That email address does not look right.');
  if (message.length < 5) throw new Error('Please write your question or message.');
  const topic = TOPICS.includes(d.topic) ? d.topic : TOPICS[0];

  const ref = await db.collection('contact_messages').add({
    userId: null, name, phone: `+${phone}`, email, topic, message, status: 'new', source: 'website',
    createdAt: admin.firestore.FieldValue.serverTimestamp(), updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  // Best effort: a failed announcement must not turn a saved message into an error.
  await db.collection('notifications').add({
    type: 'new_contact_message', title: 'New message from the website', message: `${name} (${topic}): ${message.slice(0, 120)}`,
    link: '/reports', createdAt: admin.firestore.FieldValue.serverTimestamp(), createdBy: 'website',
  }).catch(() => {});
  return { sent: true, id: ref.id };
};
