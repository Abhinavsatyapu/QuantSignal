// IV repair for free option chains (Nasdaq / Yahoo have no greeks, or junk IVs on ITM and cheap contracts).
// Without it, ITM calls and ITM puts drop out of the gamma book, one side of a strike vanishes, and ratios such as the
// terrain score or GEX norm read a false ±1.00. Each strike/expiry takes the IV of its out-of-the-money side (solved from
// the bid/ask mid by bisection, r = 4%, no dividend); if that fails, the other side; if both fail, the nearest strikes'
// IVs on the same expiry (linear in strike). Both legs at a strike then use that IV.
"use strict";
const R = 0.04, YR = 365 * 864e5;
function nCdf(x) { const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989422804 * Math.exp(-x * x / 2), p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return x > 0 ? 1 - p : p; }
function bsPx(S, K, T, iv, cp) { const s = iv * Math.sqrt(T), d1 = (Math.log(S / K) + (R + iv * iv / 2) * T) / s, d2 = d1 - s, c = S * nCdf(d1) - K * Math.exp(-R * T) * nCdf(d2); return cp === "P" ? c - S + K * Math.exp(-R * T) : c; }
function solveIv(price, S, K, T, cp) {
  if (!(price >= 0.01 && T > 0 && S > 0 && K > 0)) return null;
  const intr = cp === "C" ? Math.max(0, S - K * Math.exp(-R * T)) : Math.max(0, K * Math.exp(-R * T) - S); if (price <= intr + 0.005) return null;
  let lo = 0.01, hi = 5; if (bsPx(S, K, T, hi, cp) < price || bsPx(S, K, T, lo, cp) > price) return null;
  for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (bsPx(S, K, T, m, cp) > price) hi = m; else lo = m; } return (lo + hi) / 2;
}
const sane = v => Number.isFinite(v) && v >= 0.03 && v <= 4;
// legs: [{cp, K, exp (ms), mid, iv}] → same legs with a usable iv where one can be found (expired legs untouched).
function repair(legs, S, now = Date.now()) {
  if (!(S > 0) || !Array.isArray(legs)) return legs;
  const pair = new Map();
  for (const l of legs) { if (!(l.exp > now) || !(l.K > 0)) continue; const k = l.exp + "|" + l.K, p = pair.get(k) || {}; p[l.cp] = l; pair.set(k, p); }
  const ivOf = new Map(), byExp = new Map();
  for (const [k, p] of pair) {
    const [exp, K] = k.split("|").map(Number), T = Math.max((exp - now) / YR, 1 / (365 * 24));
    const otm = K >= S ? p.C : p.P, itm = K >= S ? p.P : p.C;
    let iv = otm && sane(otm.iv) ? otm.iv : otm ? solveIv(otm.mid, S, K, T, otm.cp) : null;
    if (!sane(iv)) iv = itm ? solveIv(itm.mid, S, K, T, itm.cp) : null;
    if (!sane(iv) && itm && sane(itm.iv) && Math.abs(K / S - 1) < 0.05) iv = itm.iv;
    if (sane(iv)) { ivOf.set(k, iv); (byExp.get(exp) || byExp.set(exp, []).get(exp)).push([K, iv]); }
  }
  for (const a of byExp.values()) a.sort((x, y) => x[0] - y[0]);
  const interp = (exp, K) => { const a = byExp.get(exp); if (!a || !a.length) return null; if (K <= a[0][0]) return a[0][1]; if (K >= a.at(-1)[0]) return a.at(-1)[1];
    for (let i = 1; i < a.length; i++) if (K <= a[i][0]) { const [k0, v0] = a[i - 1], [k1, v1] = a[i]; return v0 + (v1 - v0) * (K - k0) / (k1 - k0); } return null; };
  return legs.map(l => { if (!(l.exp > now)) return l; const iv = ivOf.get(l.exp + "|" + l.K) ?? interp(l.exp, l.K); return iv ? { ...l, iv, g: null } : l; });
}
module.exports = { repair, solveIv };
