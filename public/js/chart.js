// Candle chart on a canvas with engine moves marked under their candles.
import { decimal, usd } from './format.js';

const COLORS = { up: '#1f9d6a', down: '#e0483d', absorption: '#1f9d6a', distribution: '#e0483d', burn: '#c9822b', grid: 'rgba(22,24,28,.06)', label: '#868c96' };
const AXIS_W = 64;
const LANE_H = 16;

// With mcapPerSol set, prices are drawn as USD market cap; otherwise as SOL per token.
export function drawChart(canvas, { candles: raw = [], markers = [], interval = 60 } = {}, mcapPerSol = 0, quoteSymbol = 'SOL') {
  const scale = mcapPerSol || 1;
  const candles = raw.map((c) => ({ ...c, o: c.o * scale, h: c.h * scale, l: c.l * scale, c: c.c * scale }));
  const label = mcapPerSol ? usd : decimal;
  const unit = mcapPerSol ? 'MC' : quoteSymbol;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const dpr = devicePixelRatio || 1;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const g = canvas.getContext('2d');
  g.scale(dpr, dpr);
  g.clearRect(0, 0, w, h);
  if (!candles.length) return;

  const plotW = w - AXIS_W;
  const plotH = h - LANE_H - 12;
  const slots = Math.max(candles.length, Math.min(24, Math.floor(plotW / 12)));
  const cw = plotW / slots;
  const shown = candles.slice(-slots);
  const hi = Math.max(...shown.map((c) => c.h));
  const lo = Math.min(...shown.map((c) => c.l));
  const pad = (hi - lo) * 0.08 || hi * 0.02;
  const top = hi + pad;
  const bottom = lo - pad;
  const y = (v) => 6 + (1 - (v - bottom) / (top - bottom)) * plotH;

  g.font = '11px Inter, sans-serif';
  g.textBaseline = 'middle';
  for (let k = 0; k <= 4; k++) {
    const v = bottom + ((top - bottom) * k) / 4;
    g.strokeStyle = COLORS.grid;
    g.beginPath(); g.moveTo(0, y(v)); g.lineTo(plotW, y(v)); g.stroke();
    g.fillStyle = COLORS.label;
    g.fillText(label(v), plotW + 8, y(v));
  }
  g.fillText(unit, plotW + 8, h - LANE_H / 2);

  const index = new Map();
  shown.forEach((c, i) => {
    index.set(c.t, i);
    const x = i * cw + cw / 2;
    const color = c.c >= c.o ? COLORS.up : COLORS.down;
    g.strokeStyle = color; g.fillStyle = color;
    g.beginPath(); g.moveTo(x, y(c.h)); g.lineTo(x, y(c.l)); g.stroke();
    const t = y(Math.max(c.o, c.c));
    const b = y(Math.min(c.o, c.c));
    g.fillRect(x - cw * 0.32, t, cw * 0.64, Math.max(1.5, b - t));
  });

  // Several moves in one candle stack upward in the marker lane.
  const step = interval * 1000;
  const stacks = new Map();
  for (const m of markers) {
    const i = index.get(Math.floor(m.t / step) * step);
    if (i === undefined) continue;
    const n = stacks.get(i) || 0;
    stacks.set(i, n + 1);
    if (n > 2) continue;
    g.fillStyle = COLORS[m.kind] || COLORS.label;
    g.beginPath();
    g.arc(i * cw + cw / 2 + [0, -7, 7][n], h - LANE_H / 2, 3.5, 0, Math.PI * 2);
    g.fill();
  }
}
