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

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * The FOLK guide a typed name refers to ("Keshav Kripa Dasa", or the label "KKRD · Keshav Kripa Dasa"): one guide whose
 * name or code matches exactly (ignoring case and spacing). Null when nobody, or more than one, matches.
 * `guides` are profiles ({ id, ...data }).
 */
const matchGuideByName = (name, guides) => {
  const want = norm(name);
  if (!want) return null;
  const hits = guides.filter((g) => norm(g.name || g.fullName || g.displayName) === want || norm(guideLabel(g)) === want || (g.guideCode && norm(g.guideCode) === want));
  return hits.length === 1 ? hits[0] : null;
};

module.exports = { guideLabel, isGuide, loadGuideDocs, matchGuideByName };
