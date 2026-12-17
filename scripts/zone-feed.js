// GitHub Actions data engine for the Zone Monitor and the keyless portal pages.
// Runs the same code the server runs (zone credit / breadth / gamma, portal pass), starting from the previous
// feed so the gexbr history, daily baseline and last-good readings carry over, then writes feed.json.
// Usage: node scripts/zone-feed.js <previous feed.json or ""> <output feed.json>
"use strict";
process.env.ZONE_FEED = "off";            // the job must not read the feed it is writing
delete process.env.DATABASE_URL;          // file store in /tmp only
const fs = require("fs");
const [prevPath, outPath] = process.argv.slice(2);
const zone = require("../zone");
const portal = require("../portal-live");
const terrain = require("../terrain");
const log = m => console.log(new Date().toISOString(), m);

(async () => {
  let prev = null;
  try { if (prevPath) prev = JSON.parse(fs.readFileSync(prevPath, "utf8")); } catch (e) { log("no previous feed: " + e.message); }
  if (prev && prev.zone) zone.importState(prev.zone, log);
  if (prev && prev.terrain) terrain.importState(prev.terrain);
  zone.setChainHook(c => terrain.observe(c));       // the Map / GAI books, same hook the server uses
  const st = zone.exportState();
  const run = async (k, fn) => {
    const t0 = Date.now();
    try { const v = await fn(log); st.cache[k] = v; st.cache.at[k] = Date.now(); log(`${k} ok in ${Math.round((Date.now() - t0) / 1000)} s`); }
    catch (e) { log(`${k} FAILED (previous copy kept): ${e.message}`); }
  };
  // gamma updates zone history + levels in place; importState above loaded the previous ones
  await Promise.all([run("credit", zone.credit), run("breadth", zone.breadth)]);
  await run("gamma", zone.gamma);
  const ex = zone.exportState();
  ex.cache = st.cache;
  let portalSnap = prev && prev.portal || null;
  try { const t0 = Date.now(); portalSnap = await portal.refresh(); log(`portal pass ok in ${Math.round((Date.now() - t0) / 1000)} s`); }
  catch (e) { log("portal pass FAILED (previous copy kept): " + e.message); }
  const out = { writtenAt: new Date().toISOString(), zone: ex, portal: portalSnap, terrain: terrain.exportState() };
  fs.writeFileSync(outPath, JSON.stringify(out));
  log(`wrote ${outPath} (${(fs.statSync(outPath).size / 1e6).toFixed(2)} MB): credit ${!!ex.cache.credit}, breadth ${!!ex.cache.breadth}, gamma ${!!ex.cache.gamma}, levels ${ex.levels && ex.levels.today ? Object.keys(ex.levels.today.names).length : 0}, history ${Object.keys(ex.history || {}).length} days, portal ${!!portalSnap}`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
