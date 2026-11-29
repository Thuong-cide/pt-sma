'use strict';
/**
 * Smart focus point for cover-cropping: the point of a photo that
 * should stay in frame when the photo is cropped into a frame of a
 * different aspect (auto-fill, Auto Design, cover slots).
 *
 * Detection uses libvips' "attention" smartcrop (the strategy sharp
 * exposes for exactly this): it scores regions by skin tones,
 * saturation and detail, which in practice centres on faces/people.
 * Two attention crops of a small copy recover the focus coordinates:
 * a vertical strip (25% of the width, full height) locates fx, a
 * horizontal strip locates fy. Both crops are pure sub-rectangles of
 * the small copy (cover scale = 1), so the strip is found again by an
 * exact byte search of one of its rows.
 *
 * Returns { fx, fy } as fractions in (0, 1), or null when detection
 * is not possible (tiny or unreadable image) — callers then keep the
 * classic centre crop.
 */
const sharp = require('sharp');

function findStripOffsetX(src, W, H, ch, strip, stripW) {
  const rowBytes = W * ch;
  const needleLen = stripW * ch;
  for (const frac of [0.5, 0.25, 0.75, 0.1, 0.9]) {
    const row = Math.min(H - 1, Math.floor(H * frac));
    const needle = strip.subarray(row * needleLen, row * needleLen + needleLen);
    const rowStart = row * rowBytes;
    let from = rowStart;
    for (let tries = 0; tries < 4; tries++) {
      const idx = src.indexOf(needle, from);
      if (idx < 0 || idx >= rowStart + rowBytes) break;
      if ((idx - rowStart) % ch === 0) return (idx - rowStart) / ch;
      from = idx + 1;
    }
  }
  return null;
}

function findStripOffsetY(src, W, H, ch, strip, stripH) {
  const rowBytes = W * ch;
  for (const frac of [0, 0.5, 0.25, 0.75]) {
    const row = Math.min(stripH - 1, Math.floor(stripH * frac));
    const needle = strip.subarray(row * rowBytes, row * rowBytes + rowBytes);
    let from = 0;
    for (let tries = 0; tries < 6; tries++) {
      const idx = src.indexOf(needle, from);
      if (idx < 0) break;
      if (idx % rowBytes === 0) return idx / rowBytes;
      from = idx + 1;
    }
  }
  return null;
}

async function detectFocus(file) {
  try {
    const smallPng = await sharp(file).rotate()
      .resize(480, 480, { fit: 'inside' })
      .png().toBuffer();
    const { data, info } = await sharp(smallPng).removeAlpha()
      .raw().toBuffer({ resolveWithObject: true });
    const W = info.width, H = info.height, ch = info.channels;
    if (W < 40 || H < 40) return null;
    const stripW = Math.max(8, Math.min(W, Math.round(W * 0.25)));
    const stripH = Math.max(8, Math.min(H, Math.round(H * 0.25)));
    const vStrip = await sharp(smallPng)
      .resize(stripW, H, { fit: 'cover', position: sharp.strategy.attention })
      .removeAlpha().raw().toBuffer();
    const hStrip = await sharp(smallPng)
      .resize(W, stripH, { fit: 'cover', position: sharp.strategy.attention })
      .removeAlpha().raw().toBuffer();
    const ox = findStripOffsetX(data, W, H, ch, vStrip, stripW);
    const oy = findStripOffsetY(data, W, H, ch, hStrip, stripH);
    if (ox == null && oy == null) return null;
    return {
      fx: ox == null ? 0.5 : Math.min(0.97, Math.max(0.03, (ox + stripW / 2) / W)),
      fy: oy == null ? 0.5 : Math.min(0.97, Math.max(0.03, (oy + stripH / 2) / H)),
    };
  } catch {
    return null;
  }
}

module.exports = { detectFocus };
