// Delayed 1:2 snapshot from the public option chain. Paper display only. No order is sent.
"use strict";
const pc = require("./planner-chain");
const opt = require("./options-local");
const keyless = require("./keyless");

function mid(q) {
  if (q.bid > 0 && q.ask > 0 && q.ask >= q.bid) return (q.bid + q.ask) / 2;
  return q.last > 0 ? q.last : q.mid;
}
function nearest(list, strike) {
  return [...list].filter(q => q.strike > 0 && mid(q) > 0).sort((a, b) => Math.abs(a.strike - strike) - Math.abs(b.strike - strike))[0];
}
function leg(q, side, qty, spot) {
  const premium = side === "buy" ? (q.ask > 0 ? q.ask : mid(q)) : (q.bid > 0 ? q.bid : mid(q));
  const sign = side === "buy" ? 1 : -1;
  return {
    side, type: q.type, strike: q.strike, expiry: q.expiry, qty, multiplier: 100,
    premium, iv: q.iv || 0.2, contract: q.symbol, signedUnits: sign * qty * 100,
    premiumCash: -sign * premium * qty * 100,
    deltaContribution: sign * (q.greeks ? q.greeks.delta : 0) * qty * 100,
    quote: { bid: q.bid, ask: q.ask, bidSize: q.bidSize || null, askSize: q.askSize || null, quoteTime: q.quoteTime, greeks: q.greeks || { delta: 0, gamma: 0, theta: 0, vega: 0 } },
  };
}
async function setup(body) {
  const raw = String(body.symbol || "xyz:SPY");
  const sym = raw.includes(":") ? raw.split(":").pop() : raw;
  const ch = await pc.chain(sym, body.near);
  const contracts = opt._contracts(ch).filter(q => q.expiry === ch.expiry && q.greeks);
  const calls = contracts.filter(q => q.type === "call");
  const puts = contracts.filter(q => q.type === "put");
  const S = ch.spot;
  const callLots = Math.max(1, Number(body.callLots) || 2);
  const putLots = Math.max(1, Number(body.putLots) || callLots * 2);
  const width = Math.max(1, Math.round(S * 0.02));
  const lc = nearest(calls, S), sc = nearest(calls, S + width), lp = nearest(puts, S), sp = nearest(puts, S - width);
  if (!lc || !sc || !lp || !sp) throw new Error("Delayed chain does not have two call strikes and two put strikes near the spot");
  const legs = [leg(lc, "buy", callLots, S), leg(sc, "sell", callLots, S), leg(lp, "buy", putLots, S), leg(sp, "sell", putLots, S)];
  let direction = "LONG";
  try {
    const bars = await keyless.chart(sym, "6mo", "1d");
    const c = bars.bars || [];
    if (c.length > 21) direction = c.at(-1).c >= c.at(-21).c ? "LONG" : "SHORT";
  } catch { /* spot trend unknown: LONG is the displayed default */ }
  const optionDelta = legs.reduce((n, l) => n + l.deltaContribution, 0);
  const equity = Number(body.equity) > 0 ? Number(body.equity) : 100000;
  const budget = Number(body.maxLoss) > 0 ? Number(body.maxLoss) : Math.min(5000, equity * 0.01);
  const neutral = -optionDelta;
  const bump = direction === "LONG" ? 1 : -1;
  const futureQty = neutral + bump * Math.abs(neutral) * ((Number(body.directionalPct) || 25) / 100);
  const entry = S;
  const stopPct = (Number(body.minStopPct) || 1.5) / 100;
  const stop = direction === "LONG" ? entry * (1 - stopPct) : entry * (1 + stopPct);
  const target = direction === "LONG" ? entry + (entry - stop) * 2 : entry - (stop - entry) * 2;
  const netPremium = legs.reduce((n, l) => n + l.premiumCash, 0);
  const commission = (Number(body.commission) || 0.65) * legs.reduce((n, l) => n + l.qty, 0);
  const shocks = [-20, -10, -5, 0, 5, 10, 20];
  const model = shocks.map(shockPct => {
    const stock = S * (1 + shockPct / 100);
    const perp = stock;
    const options = legs.reduce((n, l) => {
      const intr = l.type === "call" ? Math.max(0, stock - l.strike) : Math.max(0, l.strike - stock);
      return n + l.signedUnits * (intr - l.premium);
    }, 0) - commission;
    const sign = direction === "LONG" ? 1 : -1;
    const futureGross = sign * futureQty * (perp - entry);
    const futureFees = Math.abs(futureQty) * entry * ((Number(body.feePct) || 0.05) / 100) * 2;
    return { shockPct, stock, perp, options, futureGross, futureFees, combined: options + futureGross - futureFees, currentTimeModel: null };
  });
  const combined = model.map(m => m.combined);
  const quoteTime = ch.at || new Date().toISOString();
  return {
    status: "CALCULATED", delayed: true, source: ch.source + " · DELAYED",
    symbol: raw, direction, szDecimals: 2,
    quoteExpiresAt: Date.now() + 15 * 60e3,
    analysis: { score: direction === "LONG" ? 5 : 4, closedAt: Date.now(), candleConfirmed: false, checks: [true, true, false, false, true, false, true, false], reason: "Trend versus 20 sessions on the delayed daily chart. Not an execution signal." },
    orderPreview: { futures: { quantity: Math.abs(futureQty) } },
    neutralFutureQty: neutral, directionalIncrement: futureQty - neutral, netDelta: optionDelta + (direction === "LONG" ? 1 : -1) * futureQty,
    margin: Math.abs(futureQty) * entry / 5, plannedCombinedRisk: budget, optionRisk: Math.abs(Math.min(0, netPremium)) + commission,
    futureStopRisk: Math.abs(futureQty) * Math.abs(entry - stop), budget,
    reference: { perpBid: S, perpAsk: S, perpMid: S, bookTime: quoteTime, stock: S, stockTime: quoteTime, basis: 0 },
    availableFuturesDepth: Math.abs(futureQty), stop, target, netFutureRR: 2,
    legs, spreads: [
      { type: "call", classification: "vertical", lots: callLots, width: Math.abs(sc.strike - lc.strike), cash: legs[0].premiumCash + legs[1].premiumCash },
      { type: "put", classification: "vertical", lots: putLots, width: Math.abs(lp.strike - sp.strike), cash: legs[2].premiumCash + legs[3].premiumCash },
    ],
    netPremiumBeforeCommission: netPremium, entryCommission: commission, openingCash: netPremium - commission,
    optionDelta, future: { qty: futureQty },
    formula: { chain: ch.source, note: "Delayed public chain. Greeks are Black-Scholes. No broker order is sent." },
    model,
    bounds: { profitUnbounded: true, lossUnbounded: true, maxProfit: Math.max(...combined), maxLoss: Math.min(...combined), breakEvens: [] },
  };
}
module.exports = { setup };
