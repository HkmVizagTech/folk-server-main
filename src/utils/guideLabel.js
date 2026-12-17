'use strict';

/** How a FOLK guide is shown everywhere: "GPVD · Gopeshwara Dasa" (the code first), or just the name when they have no code. */
const guideLabel = (u) => {
  const name = String((u && (u.name || u.fullName || u.displayName)) || '').trim().replace(/\s+/g, ' ');
  const code = String((u && u.guideCode) || '').trim().toUpperCase();
  return code && name ? `${code} · ${name}` : (name || code);
};

module.exports = { guideLabel };
