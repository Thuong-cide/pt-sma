'use strict';
/**
 * PT SMA Auto Design.
 * Given an ordered list of photos (metadata only) and a pool of layout
 * templates (photo frames as fractions of the spread), produce a full set
 * of spreads: photos keep their input order (album storytelling follows
 * the job's file order), are grouped into spreads, and each group is
 * matched to the layout + photo-to-frame assignment that minimises
 * cropping — orientation match first, closest aspect ratio second
 * (the rule from spec 6.4/6.5).
 *
 * Pure function, no I/O: usable from the renderer and from CLI tests.
 */
(function (global) {
  function classify(w, h) {
    if (w > h * 1.05) return 'landscape';
    if (h > w * 1.05) return 'portrait';
    return 'square';
  }

  function frameCost(photo, frameW, frameH) {
    const arF = frameW / frameH;
    const arP = photo.width / photo.height;
    const visible = Math.min(arF / arP, arP / arF);
    const crop = 1 - visible;
    // Orientation is a HARD constraint for automatic placement: an
    // opposite-orientation pairing (landscape photo in a portrait
    // frame or vice versa) costs so much that any assignment without
    // one always wins — a portrait photo is only ever auto-placed
    // into a landscape frame when no orientation-compatible layout /
    // assignment exists at all. A square-ish frame or photo stays
    // near-neutral with a small penalty only, so near-square frames
    // remain usable for either orientation.
    const cf = classify(frameW, frameH);
    const cp = classify(photo.width, photo.height);
    const opposite = (cf === 'landscape' && cp === 'portrait') || (cf === 'portrait' && cp === 'landscape');
    let penalty = 0;
    if (opposite) penalty = 100;
    else if (cf !== cp) penalty = 0.2;
    return { cost: crop * 2 + penalty, cropPct: Math.round(crop * 100), mismatch: opposite };
  }

  function permutations(arr) {
    if (arr.length <= 1) return [arr];
    const out = [];
    for (let i = 0; i < arr.length; i++) {
      const rest = arr.slice(0, i).concat(arr.slice(i + 1));
      for (const p of permutations(rest)) out.push([arr[i], ...p]);
    }
    return out;
  }

  /** Best photo->frame assignment for one layout; returns {cost, assign, details}. */
  function bestAssignment(photos, frames, spreadW, spreadH) {
    const framePx = frames.map((f) => ({ w: f.wf * spreadW, h: f.hf * spreadH, f }));
    let best = null;
    for (const perm of permutations(photos.map((_, i) => i))) {
      let total = 0;
      const details = [];
      for (let fi = 0; fi < framePx.length; fi++) {
        const c = frameCost(photos[perm[fi]], framePx[fi].w, framePx[fi].h);
        total += c.cost;
        details.push(c);
      }
      if (!best || total < best.cost) best = { cost: total, assign: perm, details };
    }
    return best;
  }

  /**
   * Distance between two background signatures (see src/bgsig.js):
   * mostly zone colour distance, plus a texture term so a flat
   * backdrop and a textured one of a similar colour still differ.
   * Returns 0 when either signature is missing (unknown = same set).
   */
  function bgDistance(a, b) {
    if (!a || !b || !a.zones || !b.zones) return 0;
    const m = Math.min(a.zones.length, b.zones.length);
    if (!m) return 0;
    let sum = 0;
    for (let i = 0; i < m; i++) {
      const dr = a.zones[i][0] - b.zones[i][0];
      const dg = a.zones[i][1] - b.zones[i][1];
      const db = a.zones[i][2] - b.zones[i][2];
      sum += Math.sqrt(dr * dr + dg * dg + db * db) / 441.67;
    }
    return (sum / m) * 0.85 + Math.abs((a.tex || 0) - (b.tex || 0)) * 0.15;
  }

  /**
   * Split a chronologically ordered photo list into SETS (contiguous
   * runs shot against the same backdrop/location). A new set starts
   * when the background signature jumps, or when a long pause in
   * capture time (backdrop change, moving outdoors) coincides with a
   * moderate background change. The reference signature is a running
   * average so gradual lighting drift inside one set does not split
   * it. items: [{takenAt, bg}] -> [groupIndex per item]
   */
  function segmentByScene(items, opts = {}) {
    const colorThresh = opts.colorThresh != null ? opts.colorThresh : 0.16;
    const gapMinutes = opts.gapMinutes != null ? opts.gapMinutes : 15;
    const gapColorThresh = opts.gapColorThresh != null ? opts.gapColorThresh : 0.07;
    const groups = new Array(items.length).fill(0);
    if (!items.length) return groups;
    let g = 0;
    let avg = items[0].bg ? { zones: items[0].bg.zones.map((z) => [...z]), tex: items[0].bg.tex || 0 } : null;
    for (let i = 1; i < items.length; i++) {
      const it = items[i];
      const prev = items[i - 1];
      const d = bgDistance(it.bg, avg);
      const gap = (it.takenAt != null && prev.takenAt != null) ? (it.takenAt - prev.takenAt) / 60000 : 0;
      if (it.bg && avg && (d > colorThresh || (gap > gapMinutes && d > gapColorThresh))) {
        g++;
        avg = { zones: it.bg.zones.map((z) => [...z]), tex: it.bg.tex || 0 };
      } else if (it.bg && avg) {
        const w = 0.3; // recent photos weigh more: drift tolerance
        avg.zones = avg.zones.map((z, zi) => z.map((v, ci) => v * (1 - w) + it.bg.zones[zi][ci] * w));
        avg.tex = avg.tex * (1 - w) + (it.bg.tex || 0) * w;
      }
      groups[i] = g;
    }
    return groups;
  }

  /**
   * @param photos  [{width, height, ...}] in album order
   * @param layouts [{name, frames: [{xf, yf, wf, hf}]}]
   * @param opts    {spreadW, spreadH, spreadCount?, maxPerSpread?, groups?}
   * @returns {spreads: [{layoutName, items: [{photoIndex, x, y, width, height, cropPct, mismatch}]}], stats}
   */
  function autoDesign(photos, layouts, opts) {
    const spreadW = opts.spreadW, spreadH = opts.spreadH;
    const maxPer = opts.maxPerSpread || 4;
    const n = photos.length;
    if (!n) return { spreads: [], stats: { photoCount: 0, spreadCount: 0, avgCropPct: 0, heavyCropCount: 0, mismatchCount: 0 } };

    const byCount = new Map();
    for (const l of layouts) {
      const c = l.frames.length;
      if (c < 1 || c > maxPer) continue;
      if (!byCount.has(c)) byCount.set(c, []);
      byCount.get(c).push(l);
    }
    const available = [...byCount.keys()];
    if (!available.length) throw new Error('Không có layout nào phù hợp trong thư viện template.');

    // Set purity: when opts.groups labels every photo with a set id
    // (see segmentByScene), lay out each contiguous run separately so
    // no spread ever mixes two sets. An explicit spread count is
    // distributed across the runs proportionally (each run keeps at
    // least one spread, so the total can grow past the request when
    // there are more sets than requested spreads — purity wins).
    if (opts.groups && opts.groups.length === n) {
      const runs = [];
      let rs = 0;
      for (let i = 1; i <= n; i++) {
        if (i === n || opts.groups[i] !== opts.groups[rs]) { runs.push([rs, i]); rs = i; }
      }
      if (runs.length > 1) {
        let perRun = null;
        if (opts.spreadCount) {
          const S = Math.max(runs.length, Math.min(n, opts.spreadCount));
          const rawAlloc = runs.map(([a, b]) => ((b - a) / n) * S);
          perRun = rawAlloc.map((v) => Math.max(1, Math.floor(v)));
          let sum = perRun.reduce((s, v) => s + v, 0);
          const byRemainder = runs.map((_, i) => i)
            .sort((x, y) => (rawAlloc[y] - Math.floor(rawAlloc[y])) - (rawAlloc[x] - Math.floor(rawAlloc[x])));
          let k = 0;
          while (sum > S) { const gi = byRemainder[k++ % byRemainder.length]; if (perRun[gi] > 1) { perRun[gi]--; sum--; } }
          while (sum < S) { perRun[byRemainder[k++ % byRemainder.length]]++; sum++; }
        }
        const merged = [];
        let cropWeighted = 0, heavySum = 0, mismatchSum = 0;
        runs.forEach(([a, b], gi) => {
          const sub = autoDesign(photos.slice(a, b), layouts, {
            spreadW, spreadH, maxPerSpread: maxPer,
            spreadCount: perRun ? perRun[gi] : undefined,
          });
          for (const sp of sub.spreads) {
            for (const it of sp.items) it.photoIndex += a;
            merged.push(sp);
          }
          cropWeighted += sub.stats.avgCropPct * sub.stats.photoCount;
          heavySum += sub.stats.heavyCropCount;
          mismatchSum += sub.stats.mismatchCount;
        });
        return {
          spreads: merged,
          stats: {
            photoCount: n,
            spreadCount: merged.length,
            avgCropPct: n ? Math.round(cropWeighted / n) : 0,
            heavyCropCount: heavySum,
            mismatchCount: mismatchSum,
            groupCount: runs.length,
          },
        };
      }
    }

    // Grouping. With an explicit spread count: distribute as evenly as
    // possible. Otherwise: dynamic programming over contiguous groups —
    // photo order is preserved, but group boundaries are chosen to
    // minimise total crop cost (a small per-spread penalty avoids
    // fragmenting the album into too many spreads).
    const groupFit = (start, size) => {
      const group = photos.slice(start, start + size);
      let best = null;
      for (const layout of byCount.get(size) || []) {
        const fit = bestAssignment(group, layout.frames, spreadW, spreadH);
        const coverage = layout.frames.reduce((s, f) => s + f.wf * f.hf, 0);
        const score = fit.cost - coverage * 0.05;
        if (!best || score < best.score) best = { layout, fit, score };
      }
      return best;
    };
    let sizes;
    if (opts.spreadCount) {
      let S = Math.max(Math.ceil(n / maxPer), Math.min(n, opts.spreadCount));
      const sizesFor = (s) => {
        const base = Math.floor(n / s), rem = n % s;
        return Array.from({ length: s }, (_, i) => base + (i < rem ? 1 : 0));
      };
      sizes = sizesFor(S);
      let guard = 0;
      while (sizes.some((sz) => !byCount.has(sz)) && guard++ < 40) {
        S += sizes.some((sz) => sz > Math.max(...available)) ? 1 : -1;
        if (S < 1) { S = 1; break; }
        sizes = sizesFor(S);
      }
      if (sizes.some((sz) => !byCount.has(sz))) {
        sizes = [];
        let left = n;
        const maxAvail = Math.max(...available);
        while (left > 0) { const take = Math.min(maxAvail, left); sizes.push(take); left -= take; }
      }
    } else {
      const SPREAD_PENALTY = 0.15;
      const dp = new Array(n + 1).fill(Infinity);
      const pick = new Array(n + 1).fill(0);
      dp[n] = 0;
      for (let i = n - 1; i >= 0; i--) {
        for (let size = 1; size <= maxPer && i + size <= n; size++) {
          if (!byCount.has(size)) continue;
          const fit = groupFit(i, size);
          if (!fit) continue;
          const total = fit.score + SPREAD_PENALTY + dp[i + size];
          if (total < dp[i]) { dp[i] = total; pick[i] = size; }
        }
      }
      sizes = [];
      for (let i = 0; i < n;) { const sz = pick[i] || Math.min(maxPer, n - i); sizes.push(sz); i += sz; }
    }

    const spreads = [];
    let cursor = 0;
    let cropSum = 0, heavy = 0, mismatches = 0;
    for (const size of sizes) {
      const groupIdx = photos.slice(cursor, cursor + size).map((_, i) => cursor + i);
      const { layout: bestLayoutObj, fit: bestFit } = groupFit(cursor, size);
      const bestLayout = { layout: bestLayoutObj };
      cursor += size;
      const items = bestLayout.layout.frames.map((f, fi) => {
        const gi = bestFit.assign[fi];
        const d = bestFit.details[fi];
        cropSum += d.cropPct;
        if (d.cropPct > 35) heavy++;
        if (d.mismatch) mismatches++;
        return {
          photoIndex: groupIdx[gi],
          x: f.xf * spreadW, y: f.yf * spreadH,
          width: f.wf * spreadW, height: f.hf * spreadH,
          cropPct: d.cropPct, mismatch: d.mismatch,
        };
      });
      spreads.push({ layoutName: bestLayout.layout.name, ref: bestLayout.layout.ref || null, items });
    }

    return {
      spreads,
      stats: {
        photoCount: n,
        spreadCount: spreads.length,
        avgCropPct: Math.round(cropSum / n),
        heavyCropCount: heavy,
        mismatchCount: mismatches,
      },
    };
  }

  /**
   * Best assignment of photos to an existing set of frames (fractions of
   * the spread). Used to auto-fill a manually applied template.
   * @returns [{photoIndex, cropPct, mismatch}] indexed by frame.
   */
  function assignToFrames(photos, frames, spreadW, spreadH) {
    if (!photos.length || !frames.length) return [];
    if (photos.length === frames.length && frames.length <= 6) {
      const fit = bestAssignment(photos, frames, spreadW, spreadH);
      // Never auto-fill a frame with an opposite-orientation photo:
      // leave the frame empty instead (the caller reports unfilled
      // frames so the user can place a photo manually if they want).
      return fit.assign.map((pi, fi) => (fit.details[fi].mismatch
        ? null
        : { photoIndex: pi, cropPct: fit.details[fi].cropPct, mismatch: false }));
    }
    // Greedy: repeatedly take the globally cheapest (photo, frame)
    // pair, skipping opposite-orientation pairs entirely.
    const usedP = new Set(), usedF = new Set();
    const out = new Array(frames.length).fill(null);
    const pairs = [];
    for (let fi = 0; fi < frames.length; fi++) {
      for (let pi = 0; pi < photos.length; pi++) {
        const c = frameCost(photos[pi], frames[fi].wf * spreadW, frames[fi].hf * spreadH);
        if (c.mismatch) continue;
        pairs.push({ fi, pi, ...c });
      }
    }
    pairs.sort((a, b) => a.cost - b.cost);
    for (const p of pairs) {
      if (usedP.has(p.pi) || usedF.has(p.fi)) continue;
      usedP.add(p.pi); usedF.add(p.fi);
      out[p.fi] = { photoIndex: p.pi, cropPct: p.cropPct, mismatch: p.mismatch };
      if (usedF.size === frames.length) break;
    }
    return out;
  }

  /**
   * Random non-overlapping layout: recursive guillotine splits of the
   * spread (with margins and gutters), biased to cut the long side.
   * Returns `count` frames as fractions of the spread.
   */
  function randomLayoutFrames(count, rng) {
    const rand = rng || Math.random;
    if (count <= 0) return [];
    const M = 0.04, G = 0.018;
    let rects = [{ x: M, y: M, w: 1 - 2 * M, h: 1 - 2 * M }];
    let guard = 0;
    while (rects.length < count && guard++ < 200) {
      // split the largest rect that is still comfortably splittable
      let idx = -1;
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (r.w < 0.13 && r.h < 0.13) continue;
        if (idx < 0 || r.w * r.h > rects[idx].w * rects[idx].h) idx = i;
      }
      if (idx < 0) break;
      const r = rects.splice(idx, 1)[0];
      const vertical = r.w >= r.h ? rand() < 0.72 : rand() < 0.28;
      const t = 0.36 + rand() * 0.28;
      if (vertical && r.w >= 0.1) {
        const w1 = r.w * t;
        rects.push({ x: r.x, y: r.y, w: w1, h: r.h }, { x: r.x + w1, y: r.y, w: r.w - w1, h: r.h });
      } else {
        const h1 = r.h * t;
        rects.push({ x: r.x, y: r.y, w: r.w, h: h1 }, { x: r.x, y: r.y + h1, w: r.w, h: r.h - h1 });
      }
    }
    return rects.map((r) => ({
      xf: r.x + G / 2, yf: r.y + G / 2,
      wf: Math.max(0.03, r.w - G), hf: Math.max(0.03, r.h - G),
    }));
  }

  const api = { autoDesign, classify, frameCost, assignToFrames, randomLayoutFrames, segmentByScene, bgDistance };
  global.AutoDesign = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
