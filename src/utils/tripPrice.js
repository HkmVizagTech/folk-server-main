'use strict';

/**
 * A yatra can price travellers by category (for example Student and Working professional). `trip.priceTiers` is a list
 * of { id, label, price }; a registration records its `tier`. With no tiers the single `trip.price` applies.
 */
const tiersOf = (trip) => (Array.isArray(trip && trip.priceTiers) ? trip.priceTiers : [])
  .filter((t) => t && t.id && Number.isFinite(Number(t.price)) && Number(t.price) >= 0)
  .map((t) => ({ id: String(t.id), label: String(t.label || t.id), price: Number(t.price) }));

/** The category a registration pays under (the first one when none was chosen), or null for a single-price yatra. */
const tierOf = (trip, reg) => {
  const list = tiersOf(trip);
  if (!list.length) return null;
  return list.find((t) => t.id === (reg && reg.tier)) || list[0];
};

/** Price per person for this registration. */
const unitPrice = (trip, reg) => {
  const t = tierOf(trip, reg);
  return t ? t.price : Number(trip && trip.price) || 0;
};

module.exports = { tiersOf, tierOf, unitPrice };
