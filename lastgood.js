// Disk cache of the last successful public-feed payloads.
// Render's filesystem is ephemeral, so this survives a process restart on the same instance
// and is lost on a new deploy. Postgres (DATABASE_URL) is used by store.js for zone/paper.
"use strict";
const fs = require("fs");
const path = require("path");

const dir = process.env.DATA_DIR || "/tmp/data";
const file = path.join(dir, "qs-lastgood.json");
let mem = null;
let timer = null;

function load() {
  if (mem) return mem;
  try { mem = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { mem = {}; }
  return mem;
}
function get(key) {
  const row = load()[key];
  return row && row.value != null ? row : null;
}
function write() {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(mem));
  } catch { /* ephemeral disk or a full /tmp: memory copy still serves this process */ }
}
function set(key, value) {
  const all = load();
  all[key] = { at: new Date().toISOString(), value };
  mem = all;
  clearTimeout(timer);
  timer = setTimeout(write, 400);
  if (timer.unref) timer.unref();
  return all[key];
}
module.exports = { get, set, file };
