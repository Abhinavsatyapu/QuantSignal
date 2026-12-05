'use strict';
// Minimal structured logger for the strategy engines (one JSON line per event).
const out = (level) => (msg, data) => console.log(JSON.stringify({ t: new Date().toISOString(), level, msg, ...(data || {}) }));
module.exports = { info: out('info'), warn: out('warn'), error: out('error') };
