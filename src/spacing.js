'use strict';
/**
 * Equal-spacing snap ("thước khoảng cách") for canvas dragging.
 * Pure geometry, no DOM: given the dragged rect and the other layers'
 * rects, find positions where the dragged layer's gaps become EQUAL:
 *
 *  - Between two layers: the gap on the left equals the gap on the
 *    right (the classic distribute-between-neighbours case).
 *  - Extending a pair: the dragged layer continues an existing
 *    adjacent pair, reusing that pair's gap.
 *
 * compute(dragged, others, opts) with opts {spreadW, spreadH, thresh}
 * (thresh in layer px). Returns {x, y} where each is null or
 * {shift, gaps}: gaps are the equal gap segments to draw as guides —
 * for x: [{x1, x2}] at the dragged layer's vertical centre; for y:
 * [{y1, y2}] at its horizontal centre. All in layer coordinates.
 */
(function (global) {
  function axis(pos, size, crossPos, crossSize, rects, spreadSize, TH) {
    const overlap = (r) => Math.min(crossPos + crossSize, r.cp + r.cs) - Math.max(crossPos, r.cp);
    const mid = pos + size / 2;
    let best = null;
    const consider = (target, gaps) => {
      const d = Math.abs(target - pos);
      if (d <= TH && (!best || d < best.d)) best = { d, shift: target - pos, gaps };
    };
    // Between two layers: equal gaps on both sides.
    for (const L of rects) {
      if (L.p + L.s > mid || overlap(L) <= 0) continue;
      for (const R of rects) {
        if (R === L || R.p < mid || overlap(R) <= 0) continue;
        const gap = (R.p - (L.p + L.s) - size) / 2;
        if (gap < -2) continue;
        const t = L.p + L.s + gap;
        consider(t, [[L.p + L.s, t], [t + size, R.p]]);
      }
    }
    // Extending a pair, dragged AFTER B: reuse the gap of B's nearest
    // predecessor pair (A, B).
    for (const B of rects) {
      if (B.p + B.s > pos + 2 || overlap(B) <= 0) continue;
      let A = null, gA = Infinity;
      for (const o of rects) {
        if (o !== B && o.p + o.s <= B.p && B.p - (o.p + o.s) < gA) { gA = B.p - (o.p + o.s); A = o; }
      }
      if (A && gA <= spreadSize * 0.25 && overlap(A) > 0) {
        const t = B.p + B.s + gA;
        consider(t, [[A.p + A.s, B.p], [B.p + B.s, t]]);
      }
    }
    // Extending a pair, dragged BEFORE B: reuse the gap of B's nearest
    // successor pair (B, C).
    for (const B of rects) {
      if (B.p < pos + size - 2 || overlap(B) <= 0) continue;
      let C = null, gC = Infinity;
      for (const o of rects) {
        if (o !== B && o.p >= B.p + B.s && o.p - (B.p + B.s) < gC) { gC = o.p - (B.p + B.s); C = o; }
      }
      if (C && gC <= spreadSize * 0.25 && overlap(C) > 0) {
        const t = B.p - gC - size;
        consider(t, [[t + size, B.p], [B.p + B.s, C.p]]);
      }
    }
    return best;
  }

  function compute(dragged, others, opts) {
    const TH = opts.thresh;
    const rx = others.map((o) => ({ p: o.x, s: o.width, cp: o.y, cs: o.height }));
    const ry = others.map((o) => ({ p: o.y, s: o.height, cp: o.x, cs: o.width }));
    const bx = axis(dragged.x, dragged.width, dragged.y, dragged.height, rx, opts.spreadW, TH);
    const by = axis(dragged.y, dragged.height, dragged.x, dragged.width, ry, opts.spreadH, TH);
    return {
      x: bx ? { shift: bx.shift, gaps: bx.gaps.map(([a, b]) => ({ x1: a, x2: b })) } : null,
      y: by ? { shift: by.shift, gaps: by.gaps.map(([a, b]) => ({ y1: a, y2: b })) } : null,
    };
  }

  const api = { compute };
  global.SpacingSnap = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
