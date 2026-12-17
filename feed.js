// Reads the GitHub Actions data feed (written by scripts/zone-feed.js to the zone-feed branch).
// One fetch serves both the Zone Monitor and the keyless portal pages; failures keep the last copy.
"use strict";
const URL_ = process.env.ZONE_FEED_URL || "https://raw.githubusercontent.com/Abhinavsatyapu/QuantSignal/zone-feed/feed.json";
let last = null, lastAt = 0, inflight = null;

async function pull(maxAgeMs = 60e3) {
  if (process.env.ZONE_FEED === "off") return null;
  if (last && Date.now() - lastAt < maxAgeMs) return last;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const r = await fetch(URL_ + "?t=" + Date.now(), { signal: AbortSignal.timeout(20000), headers: { "Cache-Control": "no-cache" } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      if (j && j.writtenAt) { last = j; lastAt = Date.now(); }
      return last;
    } finally { inflight = null; }
  })();
  return inflight;
}
module.exports = { pull, url: URL_, last: () => last };
