// Netlify Server entry: runs the unchanged Node server (server.js listens on process.env.PORT itself).
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
process.env.DATA_DIR = process.env.DATA_DIR || "/tmp/data";
require("../../server.js");
