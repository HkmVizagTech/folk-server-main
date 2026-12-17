'use strict';

/**
 * Push notifications to members' phones through the Vaikuntham app's server. FOLK decides WHO (members in this
 * database who have a guide) and WHAT; the app server finds each phone's devices and sends. Never throws: a push
 * that cannot be sent is only logged, so saving an event or a class never fails because of it.
 */
const env = require('../config/env');
const log = require('../utils/logger').create('app-push');

const configured = () => !!(process.env.APP_SERVER_URL || env.integration.appServerUrl) && !!env.integration.appKey;

/** @returns {Promise<{ok: boolean, skipped?: boolean, matched?: number, devices?: number}>} */
const pushToPhones = async (phones, { title, message, section = 'events', data = {} }) => {
  const list = [...new Set((phones || []).filter(Boolean))];
  if (!list.length) return { ok: true, matched: 0, devices: 0 };
  if (!configured()) { log.warn('push skipped: the app server is not set up (APP_SERVER_URL / APP_INTEGRATION_KEY)'); return { ok: false, skipped: true }; }
  const base = String(process.env.APP_SERVER_URL || env.integration.appServerUrl).replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}/api/integration/folk/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-API-Key': env.integration.appKey },
      body: JSON.stringify({ phones: list, title, message, section, data }),
      signal: AbortSignal.timeout(15000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { log.warn(`push failed: ${res.status} ${JSON.stringify(body).slice(0, 160)}`); return { ok: false }; }
    return { ok: true, matched: body.matched || 0, devices: body.devices || 0 };
  } catch (e) {
    log.warn('push failed:', e.message);
    return { ok: false };
  }
};

module.exports = { pushToPhones, configured };
