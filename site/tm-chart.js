/* Candlestick chart (canvas, no libraries): candles, volume, EMAs, accumulation zones, buy levels, stop/targets, signals, crosshair. Pan: drag. Zoom: wheel / pinch. */
(function () {
  const C = { bg: "#050505", grid: "#161616", axis: "#8f8c85", up: "#1fc97f", dn: "#ff4d52", amber: "#ffa028", cy: "#45b8ff", ink: "#e9e6df" };
  function mount(el) {
    const cv = document.createElement("canvas"), ctx = cv.getContext("2d"); el.appendChild(cv);
    const S = { data: null, count: 120, off: 0, mx: null, my: null, w: 0, h: 0, dpr: 1, drag: null, pinch: null, layers: { ema: true, zones: true, levels: true, signals: true, vol: true } };
    const AX = 58, XB = 20;
    function resize() { const r = el.getBoundingClientRect(); S.dpr = Math.min(2.5, window.devicePixelRatio || 1); S.w = r.width; S.h = r.height; cv.width = Math.round(S.w * S.dpr); cv.height = Math.round(S.h * S.dpr); draw(); }
    new ResizeObserver(resize).observe(el);
    const fmtT = (t, tf) => { const d = new Date(t); return tf === "1D" || tf === "1W" ? d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "2-digit", timeZone: "UTC" }) : new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d); };
    const axT = (t, tf) => { const d = new Date(t); return tf === "1D" || tf === "1W" ? d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) : new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d); };
    const px = v => v == null ? "—" : Math.abs(v) >= 1000 ? v.toFixed(1) : v.toFixed(2);
    function set(data, keepView) {
      const first = !S.data || S.data.symbol !== data.symbol || S.data.tf !== data.tf; S.data = data;
      if (first || !keepView) { S.count = data.tf === "1D" ? 130 : data.tf === "1W" ? 104 : data.tf === "1H" ? 120 : 150; S.off = 0; }
      draw();
    }
    function draw() {
      const d = S.data, g = ctx; g.setTransform(S.dpr, 0, 0, S.dpr, 0, 0); g.fillStyle = C.bg; g.fillRect(0, 0, S.w, S.h);
      if (!d || !d.bars || !d.bars.length) { g.fillStyle = C.axis; g.font = "12px IBM Plex Mono, monospace"; g.fillText(d ? "No bars" : "Loading chart…", 14, 24); return; }
      const bars = d.bars, N = bars.length, a = d.analysis || {};
      S.count = Math.max(20, Math.min(S.count, N)); S.off = Math.max(0, Math.min(S.off, N - S.count));
      const end = N - S.off, start = end - S.count, vis = bars.slice(start, end);
      const plotW = S.w - AX, volH = S.layers.vol ? Math.round((S.h - XB) * 0.17) : 0, mainH = S.h - XB - volH - 6, bw = plotW / S.count;
      let hi = Math.max(...vis.map(b => b.h)), lo = Math.min(...vis.map(b => b.l));
      const rng0 = hi - lo || 1, lvls = [];
      const near = p => p != null && p > lo - rng0 * 0.12 && p < hi + rng0 * 0.12;
      if (S.layers.levels) { (a.buyLevels || []).forEach(b => { if (near(b.price)) lvls.push(["buy", b.price, "BUY" + b.n, b]); }); (a.resistance || []).forEach(r => { if (near(r.price)) lvls.push(["res", r.price, "RES", r]); });
        const sys = a.system; if (sys && (sys.direction === "LONG" || sys.direction === "SHORT")) [["stop", sys.stop, "SYS STOP"], ["tp", sys.tp1, "TP1"], ["tp", sys.tp2, "TP2"]].forEach(x => { if (x[1] && near(x[1])) lvls.push([x[0], x[1], x[2]]); }); }
      lvls.forEach(l => { hi = Math.max(hi, l[1]); lo = Math.min(lo, l[1]); });
      const pad = (hi - lo) * 0.06; hi += pad; lo -= pad; const Y = p => 6 + (hi - p) / (hi - lo) * (mainH - 6), X = i => (i - start) * bw + bw / 2;
      // grid + axis
      g.font = "10.5px IBM Plex Mono, monospace"; g.textBaseline = "middle"; g.lineWidth = 1;
      const steps = 6; for (let i = 0; i <= steps; i++) { const p = lo + (hi - lo) * i / steps, y = Y(p); g.strokeStyle = C.grid; g.beginPath(); g.moveTo(0, y + .5); g.lineTo(plotW, y + .5); g.stroke(); g.fillStyle = C.axis; g.textAlign = "left"; g.fillText(px(p), plotW + 5, y); }
      const every = Math.max(1, Math.round(S.count / 6)); g.textAlign = "center"; g.textBaseline = "top";
      for (let i = start; i < end; i += every) { const x = X(i); g.strokeStyle = C.grid; g.beginPath(); g.moveTo(x + .5, 0); g.lineTo(x + .5, mainH + volH + 6); g.stroke(); g.fillStyle = C.axis; g.fillText(axT(bars[i].t, d.tf), Math.min(Math.max(x, 26), plotW - 26), S.h - XB + 4); }
      g.textBaseline = "middle";
      // accumulation zones
      if (S.layers.zones) (a.zones || []).forEach((z, k) => { if (d.tf !== "1D") return; const x1 = Math.max(0, X(z.from) - bw / 2), x2 = (z.to >= N - 6 ? plotW : X(z.to) + bw / 2); if (x2 < 0 || x1 > plotW) return;
        const y1 = Y(z.hi), y2 = Y(z.lo); g.fillStyle = k === 0 ? "rgba(69,184,255,.16)" : "rgba(69,184,255,.09)"; g.fillRect(x1, y1, x2 - x1, y2 - y1); g.strokeStyle = "rgba(69,184,255,.55)"; g.setLineDash([3, 3]); g.strokeRect(x1 + .5, y1 + .5, x2 - x1, y2 - y1); g.setLineDash([]);
        if (x2 - x1 > 54) { g.fillStyle = C.cy; g.textAlign = "left"; g.font = "600 9.5px IBM Plex Mono, monospace"; g.fillText("ACCUMULATE " + Math.round(z.upVol * 100) + "%↑vol", Math.max(x1, 0) + 4, y1 + 9); g.font = "10.5px IBM Plex Mono, monospace"; } });
      // volume
      if (volH) { const vmax = Math.max(...vis.map(b => b.v || 0)) || 1; vis.forEach((b, k) => { const x = X(start + k), h = (b.v || 0) / vmax * (volH - 4); g.fillStyle = b.c >= b.o ? "rgba(31,201,127,.45)" : "rgba(255,77,82,.45)"; g.fillRect(x - bw * 0.35, mainH + 6 + volH - h, Math.max(1, bw * 0.7), h); }); g.fillStyle = C.axis; g.textAlign = "left"; g.textBaseline = "top"; g.fillText("VOL", 4, mainH + 9); g.textBaseline = "middle"; }
      // emas
      if (S.layers.ema && a.ema20 && d.tf === "1D") [[a.ema20, "#ffcf4d"], [a.ema50, "#45b8ff"], [a.ema200, "#b48cff"]].forEach(([arr, col]) => { if (!arr) return; g.strokeStyle = col; g.lineWidth = 1.2; g.beginPath(); let on = false; for (let i = start; i < end; i++) { const v = arr[i]; if (v == null) { on = false; continue; } const x = X(i), y = Y(v); if (!on) { g.moveTo(x, y); on = true; } else g.lineTo(x, y); } g.stroke(); g.lineWidth = 1; });
      // candles
      vis.forEach((b, k) => { const x = X(start + k), up = b.c >= b.o, col = up ? C.up : C.dn; g.strokeStyle = col; g.fillStyle = col; g.beginPath(); g.moveTo(Math.round(x) + .5, Y(b.h)); g.lineTo(Math.round(x) + .5, Y(b.l)); g.stroke(); const y1 = Y(Math.max(b.o, b.c)), y2 = Y(Math.min(b.o, b.c)), w = Math.max(1, bw * 0.68); g.fillRect(x - w / 2, y1, w, Math.max(1, y2 - y1)); });
      // levels
      lvls.forEach(l => { const y = Y(l[1]), col = l[0] === "buy" ? C.up : l[0] === "res" ? C.dn : l[0] === "stop" ? "#ff8c42" : C.amber; g.strokeStyle = col; g.setLineDash(l[0] === "buy" ? [6, 3] : [2, 4]); g.globalAlpha = .85; g.beginPath(); g.moveTo(0, y + .5); g.lineTo(plotW, y + .5); g.stroke(); g.setLineDash([]); g.globalAlpha = 1;
        const label = l[2] + " " + px(l[1]); const tw = g.measureText(label).width + 8; g.fillStyle = col; g.fillRect(plotW - tw, y - 7, tw, 14); g.fillStyle = "#000"; g.textAlign = "left"; g.font = "600 9.5px IBM Plex Mono, monospace"; g.fillText(label, plotW - tw + 4, y); g.font = "10.5px IBM Plex Mono, monospace"; });
      // signals
      if (S.layers.signals && d.tf === "1D") (a.signals || []).forEach(sg => { if (sg.i < start || sg.i >= end) return; const b = bars[sg.i], x = X(sg.i); g.font = "700 9px IBM Plex Mono, monospace"; g.textAlign = "center";
        if (sg.side === "buy") { const y = Y(b.l) + 12; g.fillStyle = sg.t === "BRK" ? C.amber : C.up; g.beginPath(); g.moveTo(x, y - 8); g.lineTo(x - 5, y + 1); g.lineTo(x + 5, y + 1); g.closePath(); g.fill(); g.fillText(sg.t, x, y + 10); }
        else { const y = Y(b.h) - 12; g.fillStyle = C.dn; g.beginPath(); g.moveTo(x, y + 8); g.lineTo(x - 5, y - 1); g.lineTo(x + 5, y - 1); g.closePath(); g.fill(); g.fillText(sg.t, x, y - 9); } g.font = "10.5px IBM Plex Mono, monospace"; });
      // last price line
      const lastP = (d.quote && d.quote.last) || bars[N - 1].c, ly = Y(lastP); if (ly > 0 && ly < mainH) { g.strokeStyle = C.amber; g.setLineDash([1, 3]); g.beginPath(); g.moveTo(0, ly + .5); g.lineTo(plotW, ly + .5); g.stroke(); g.setLineDash([]); g.fillStyle = C.amber; g.fillRect(plotW, ly - 8, AX, 16); g.fillStyle = "#000"; g.textAlign = "left"; g.font = "700 11px IBM Plex Mono, monospace"; g.fillText(px(lastP), plotW + 5, ly); g.font = "10.5px IBM Plex Mono, monospace"; }
      // crosshair + readout
      let hov = null;
      if (S.mx != null && S.mx < plotW && S.my < S.h - XB) { const i = Math.max(start, Math.min(end - 1, start + Math.floor(S.mx / bw))); hov = bars[i]; const x = X(i);
        g.strokeStyle = "rgba(255,160,40,.6)"; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(x + .5, 0); g.lineTo(x + .5, S.h - XB); g.moveTo(0, S.my + .5); g.lineTo(plotW, S.my + .5); g.stroke(); g.setLineDash([]);
        if (S.my < mainH) { const p = hi - (S.my - 6) / (mainH - 6) * (hi - lo); g.fillStyle = "#222"; g.fillRect(plotW, S.my - 8, AX, 16); g.fillStyle = C.ink; g.textAlign = "left"; g.fillText(px(p), plotW + 5, S.my); } }
      const rb = hov || bars[N - 1]; g.textAlign = "left"; g.textBaseline = "top"; g.font = "11px IBM Plex Mono, monospace";
      const chg = rb.c - rb.o, txt = [fmtT(rb.t, d.tf), "O " + px(rb.o), "H " + px(rb.h), "L " + px(rb.l), "C " + px(rb.c), "V " + (!rb.v ? "—" : rb.v >= 1e6 ? (rb.v / 1e6).toFixed(2) + "M" : rb.v >= 1e3 ? (rb.v / 1e3).toFixed(0) + "K" : rb.v)]; let x0 = 8;
      g.fillStyle = "rgba(5,5,5,.78)"; g.fillRect(4, 3, 430, 17); txt.forEach((t, k) => { g.fillStyle = k === 0 ? C.amber : k === 4 ? (chg >= 0 ? C.up : C.dn) : C.ink; g.fillText(t, x0, 6); x0 += g.measureText(t).width + 12; }); g.textBaseline = "middle";
    }
    // interaction
    const pos = e => { const r = cv.getBoundingClientRect(); const t = e.touches ? e.touches[0] : e; return [t.clientX - r.left, t.clientY - r.top]; };
    cv.addEventListener("mousemove", e => { const [x, y] = pos(e); S.mx = x; S.my = y; if (S.drag) { const bw = (S.w - AX) / S.count; S.off = Math.max(0, S.drag.off + Math.round((x - S.drag.x) / bw)); } draw(); });
    cv.addEventListener("mouseleave", () => { S.mx = null; S.drag = null; draw(); });
    cv.addEventListener("mousedown", e => { const [x] = pos(e); S.drag = { x, off: S.off }; });
    window.addEventListener("mouseup", () => { S.drag = null; });
    cv.addEventListener("wheel", e => { e.preventDefault(); const f = e.deltaY > 0 ? 1.15 : 0.87; S.count = Math.round(Math.max(20, Math.min(S.data ? S.data.bars.length : 500, S.count * f))); draw(); }, { passive: false });
    cv.addEventListener("touchstart", e => { if (e.touches.length === 2) { S.pinch = { d: Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY), c: S.count }; } else { const [x, y] = pos(e); S.drag = { x, y, off: S.off, moved: false }; S.mx = x; S.my = y; } }, { passive: true });
    cv.addEventListener("touchmove", e => { if (e.touches.length === 2 && S.pinch) { e.preventDefault(); const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY); S.count = Math.round(Math.max(20, Math.min(S.data.bars.length, S.pinch.c * S.pinch.d / d))); draw(); }
      else if (S.drag) { const [x, y] = pos(e); const bw = (S.w - AX) / S.count; if (Math.abs(x - S.drag.x) > 6) { S.drag.moved = true; e.preventDefault(); } if (S.drag.moved) S.off = Math.max(0, S.drag.off + Math.round((x - S.drag.x) / bw)); S.mx = x; S.my = y; draw(); } }, { passive: false });
    cv.addEventListener("touchend", () => { S.drag = null; S.pinch = null; });
    return { set, layers: S.layers, redraw: draw, resetView() { S.off = 0; S.count = 130; draw(); } };
  }
  window.TMChart = { mount };
})();
