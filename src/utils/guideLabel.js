'use strict';

/** How a FOLK guide is shown everywhere: "GPVD · Gopeshwara Dasa" (the code first), or just the name when they have no code. */
const guideLabel = (u) => {
  const name = String((u && (u.name || u.fullName || u.displayName)) || '').trim().replace(/\s+/g, ' ');
  const code = String((u && u.guideCode) || '').trim().toUpperCase();
  return code && name ? `${code} · ${name}` : (name || code);
};

/**
 * Is this profile a FOLK guide? A devotee (role folks_head), or an admin who also has a guide code, such as the site
 * owner who is also the guide of a residency. An admin without a code is just an admin.
 */
const isGuide = (u) => !!u && (u.role === 'folks_head' || (u.role === 'admin' && !!String(u.guideCode || '').trim()));

/** Every guide profile: [{ id, ...data }]. Admins are filtered in memory (few of them), guides by the index. */
const loadGuideDocs = async (db) => {
  const [a, b] = await Promise.all([db.collection('users').where('role', '==', 'folks_head').get(), db.collection('users').where('role', '==', 'admin').get()]);
  return [...a.docs, ...b.docs.filter((d) => isGuide(d.data()))];
};

module.exports = { guideLabel, isGuide, loadGuideDocs };
