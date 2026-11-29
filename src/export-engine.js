'use strict';
/**
 * PT SMA export engine (M1).
 * Renders one spread of a .ptsma.json project to a JPEG buffer using sharp.
 * Semantics ported from the verified Python renderer used to export the
 * AAA album on 2026-11-14 (~/workspace/album_export/render.py):
 *  - photo: EXIF-orient, flip, cover-fit centred, then pan offsets + zoom,
 *    clipped to the frame box; layer opacity honoured.
 *  - text: lines with letter-spacing, alignment, fill opacity x layer
 *    opacity, uppercase flag, rotation about the layer's top-left (x, y).
 *    Text is drawn through an SVG overlay (system fonts; the requested
 *    family is named first, with cross-platform fallbacks).
 *  - element/typo layers from Snaply packs never reach this engine: the
 *    converter drops and reports them.
 */
const fs = require('fs');
const sharp = require('sharp');

function spreadSizePx(project) {
  const a = project.album;
  const w = Math.round((2 * a.pageWidth) / 2.54 * a.dpi);
  const h = Math.round(a.pageHeight / 2.54 * a.dpi);
  return { width: w, height: h };
}

function hexToRgb(hex) {
  const h = String(hex || '#ffffff').replace('#', '');
  return {
    r: parseInt(h.slice(0, 2), 16) || 0,
    g: parseInt(h.slice(2, 4), 16) || 0,
    b: parseInt(h.slice(4, 6), 16) || 0,
  };
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function fontStack(layer) {
  const fam = (layer.fontFamily || '').trim();
  const lower = fam.toLowerCase();
  const serif = /(garamond|cambria|georgia|times|serif|playfair)/.test(lower);
  if (serif) return `'${fam}', 'Playfair Display', 'EB Garamond', Georgia, 'Times New Roman', serif`;
  return `'${fam}', 'Be Vietnam Pro', 'Segoe UI', Arial, 'Helvetica Neue', sans-serif`;
}

function fontWeight(layer) {
  const w = layer.fontWeight;
  if (typeof w === 'number') return w;
  const s = String(w || '').toLowerCase();
  if (s === 'bold') return 700;
  if (/light|semilight|thin/.test(s) || /(light|semilight)/.test((layer.fontFamily || '').toLowerCase())) return 300;
  const n = parseInt(s, 10);
  return Number.isFinite(n) ? n : 400;
}

async function renderPhotoTile(layer, resolvePath, k) {
  const file = resolvePath(layer.assetId);
  if (!file || !fs.existsSync(file)) return null;
  const t = layer.imageTransform || {};
  const meta = await sharp(file).metadata();
  let iw = meta.width, ih = meta.height;
  if (meta.orientation && meta.orientation >= 5) { const tmp = iw; iw = ih; ih = tmp; }

  const fw = layer.width * k, fh = layer.height * k;
  const zoom = t.zoom || 1;
  const scale = Math.max(fw / iw, fh / ih) * zoom;
  const sw = Math.max(1, Math.round(iw * scale));
  const sh = Math.max(1, Math.round(ih * scale));

  let pipe = sharp(file).rotate(); // EXIF orientation
  if (t.flipX) pipe = pipe.flop();
  if (t.flipY) pipe = pipe.flip();
  pipe = pipe.resize(sw, sh, { fit: 'fill', kernel: 'lanczos3' });
  const resized = await pipe.png().toBuffer();

  // Base position of the cover-scaled photo inside the frame: centred
  // by default, or shifted so the photo's smart focus point
  // (layer.focusX / focusY, fractions of the photo — see src/focus.js)
  // lands at the frame centre, keeping faces in frame when a photo is
  // auto-filled into a frame of a different aspect. Clamped so the
  // photo always covers the frame; the user's pan offsets ride on top.
  let baseX = (fw - sw) / 2, baseY = (fh - sh) / 2;
  if (layer.focusX != null && sw > fw) {
    baseX = Math.min(0, Math.max(fw - sw, fw / 2 - layer.focusX * sw));
  }
  if (layer.focusY != null && sh > fh) {
    baseY = Math.min(0, Math.max(fh - sh, fh / 2 - layer.focusY * sh));
  }
  const bx = layer.x * k + baseX + (t.offsetX || 0) * k;
  const by = layer.y * k + baseY + (t.offsetY || 0) * k;
  const fx0 = Math.round(layer.x * k), fy0 = Math.round(layer.y * k);
  const fx1 = Math.round((layer.x + layer.width) * k), fy1 = Math.round((layer.y + layer.height) * k);
  const ix0 = Math.round(fx0 - bx), iy0 = Math.round(fy0 - by);
  const ix1 = Math.round(fx1 - bx), iy1 = Math.round(fy1 - by);
  const cx0 = Math.max(0, ix0), cy0 = Math.max(0, iy0);
  const cx1 = Math.min(sw, ix1), cy1 = Math.min(sh, iy1);
  if (cx1 <= cx0 || cy1 <= cy0) return null;

  // Optional Gaussian blur (design effect, layer.blur in layer units).
  // Blur an EXPANDED extract and cut the frame region back out of it,
  // so the frame edges stay clean instead of fading to transparency.
  const blurSigma = (layer.blur || 0) * k;
  let tile;
  if (blurSigma >= 0.5) {
    const pad = Math.ceil(blurSigma * 3);
    const ex0 = Math.max(0, cx0 - pad), ey0 = Math.max(0, cy0 - pad);
    const ex1 = Math.min(sw, cx1 + pad), ey1 = Math.min(sh, cy1 + pad);
    const bigBuf = await sharp(resized)
      .extract({ left: ex0, top: ey0, width: ex1 - ex0, height: ey1 - ey0 })
      .blur(blurSigma)
      .png().toBuffer();
    tile = sharp(bigBuf).extract({ left: cx0 - ex0, top: cy0 - ey0, width: cx1 - cx0, height: cy1 - cy0 });
  } else {
    tile = sharp(resized).extract({ left: cx0, top: cy0, width: cx1 - cx0, height: cy1 - cy0 });
  }
  const opacity = layer.opacity == null ? 1 : layer.opacity;
  let buf = await tile.png().toBuffer();
  if (opacity < 1) {
    // Scale the alpha channel. This must be a separate pipeline after
    // ensureAlpha has materialised: chaining ensureAlpha().linear()
    // in one pipeline throws "Band expansion using linear is
    // unsupported" on sharp 0.34 (the old one-step code never worked).
    const withAlpha = await sharp(buf).ensureAlpha().png().toBuffer();
    buf = await sharp(withAlpha).linear([1, 1, 1, opacity], [0, 0, 0, 0]).png().toBuffer();
  }
  // Optional shape mask (e.g. from a PSD PHOTO_ slot): white = keep, black = cut.
  // The mask spans the FRAME; the extracted tile is the frame's
  // sub-rect at offset (cx0-ix0, cy0-iy0) — resize the mask to frame
  // size and extract the same sub-rect. (Resizing the whole mask into
  // the tile squashes the shape whenever the photo overflows the frame.)
  if (layer.maskAssetId) {
    const maskFile = resolvePath(layer.maskAssetId);
    if (maskFile && fs.existsSync(maskFile)) {
      const tw = cx1 - cx0, th = cy1 - cy0;
      const FW = Math.max(1, fx1 - fx0), FH = Math.max(1, fy1 - fy0);
      // Matte underlay: the PSD shape's own fill colour belongs UNDER
      // the photo (in Photoshop the shape shows wherever the clipped
      // photo does not cover it). It used to be baked into the plate,
      // which broke as soon as the frame moved — now it travels with
      // the frame and shows only inside the mask.
      if (layer.matteColor) {
        const mc = hexToRgb(layer.matteColor);
        const matteBuf = await sharp({
          create: { width: tw, height: th, channels: 4, background: { r: mc.r, g: mc.g, b: mc.b, alpha: opacity } },
        }).png().toBuffer();
        buf = await sharp(matteBuf).composite([{ input: buf, blend: 'over' }]).png().toBuffer();
      }
      let maskPipe = sharp(maskFile).resize(FW, FH, { fit: 'fill' });
      const dx = cx0 - ix0, dy = cy0 - iy0;
      if (dx > 0 || dy > 0 || tw !== FW || th !== FH) {
        maskPipe = maskPipe.extract({ left: dx, top: dy, width: tw, height: th });
      }
      const maskBuf = await maskPipe.png().toBuffer();
      // Mask files are stored as grayscale (white = keep). dest-in uses
      // the input's ALPHA channel, and a grayscale PNG's alpha is 255
      // everywhere — so convert luminance into a real alpha channel
      // first, otherwise the mask silently does nothing.
      const mRaw = await sharp(maskBuf).raw().toBuffer({ resolveWithObject: true });
      const mCh = mRaw.info.channels;
      const mCount = mRaw.info.width * mRaw.info.height;
      const mRgba = Buffer.alloc(mCount * 4);
      for (let i = 0; i < mCount; i++) {
        const g = mRaw.data[i * mCh];
        const a = mCh === 4 ? mRaw.data[i * mCh + 3] : 255;
        mRgba[i * 4] = 255; mRgba[i * 4 + 1] = 255; mRgba[i * 4 + 2] = 255;
        mRgba[i * 4 + 3] = Math.round((g * a) / 255);
      }
      const mask = await sharp(mRgba, { raw: { width: mRaw.info.width, height: mRaw.info.height, channels: 4 } }).png().toBuffer();
      buf = await sharp(buf).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
    }
  }
  return {
    input: buf,
    left: fx0 + (cx0 - ix0),
    top: fy0 + (cy0 - iy0),
    width: cx1 - cx0,
    height: cy1 - cy0,
  };
}

/** Static image layer (template plate PNG): drawn exactly into its box. */
async function renderImageTile(layer, resolvePath, k) {
  const file = resolvePath(layer.assetId);
  if (!file || !fs.existsSync(file)) return null;
  const w = Math.max(1, Math.round(layer.width * k));
  const h = Math.max(1, Math.round(layer.height * k));
  let buf = await sharp(file).resize(w, h, { fit: 'fill' }).png().toBuffer();
  const opacity = layer.opacity == null ? 1 : layer.opacity;
  if (opacity < 1) {
    // Two-step alpha scaling — see renderPhotoTile for why.
    const withAlpha = await sharp(buf).ensureAlpha().png().toBuffer();
    buf = await sharp(withAlpha).linear([1, 1, 1, opacity], [0, 0, 0, 0]).png().toBuffer();
  }
  return {
    input: buf,
    left: Math.round(layer.x * k),
    top: Math.round(layer.y * k),
    width: w,
    height: h,
  };
}

function renderTextTile(layer, W, H, k) {
  let text = layer.text || '';
  if (layer.uppercase) text = text.toUpperCase();
  if (!text.trim()) return null;
  const size = (layer.fontSize || 32) * k;
  const tracking = (layer.letterSpacing || 0) * k;
  const lh = (layer.lineHeight || 1.2) * size;
  const alpha = Math.max(0, Math.min(1, (layer.fillOpacity == null ? 1 : layer.fillOpacity) * (layer.opacity == null ? 1 : layer.opacity)));
  const x = layer.x * k, y = layer.y * k, w = layer.width * k;
  const align = (layer.textAlign || 'left').trim();
  const anchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start';
  const tx = align === 'center' ? x + w / 2 : align === 'right' ? x + w : x;
  const lines = text.split('\n').map((line, i) => {
    const ly = y + i * lh + size * 0.8;
    return `<text x="${tx}" y="${ly}" text-anchor="${anchor}" letter-spacing="${tracking}">${xmlEscape(line)}</text>`;
  }).join('');
  const rot = layer.rotation || 0;
  const transform = rot ? ` transform="rotate(${rot} ${x} ${y})"` : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">` +
    `<g font-family="${xmlEscape(fontStack(layer))}" font-size="${size}" font-weight="${fontWeight(layer)}" ` +
    `font-style="${layer.fontStyle === 'italic' ? 'italic' : 'normal'}" fill="${layer.fillColor || '#000000'}" fill-opacity="${alpha}"${transform}>${lines}</g></svg>`;
  return { input: Buffer.from(svg), left: 0, top: 0, width: W, height: H };
}

function renderShapeTile(layer, W, H, k) {
  const x = layer.x * k, y = layer.y * k, w = layer.width * k, h = layer.height * k;
  const rot = layer.rotation || 0;
  const transform = rot ? ` transform="rotate(${rot} ${x} ${y})"` : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">` +
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${layer.fillColor || '#000000'}" ` +
    `opacity="${layer.opacity == null ? 1 : layer.opacity}"${transform}/></svg>`;
  return { input: Buffer.from(svg), left: 0, top: 0, width: W, height: H };
}

/** Clip a tile to the canvas (frames may extend past the spread edges). */
async function clampTile(tile, W, H) {
  const x0 = Math.max(0, tile.left), y0 = Math.max(0, tile.top);
  const x1 = Math.min(W, tile.left + tile.width), y1 = Math.min(H, tile.top + tile.height);
  if (x1 <= x0 || y1 <= y0) return null;
  if (x0 === tile.left && y0 === tile.top && x1 === tile.left + tile.width && y1 === tile.top + tile.height) {
    return { input: tile.input, left: tile.left, top: tile.top };
  }
  const cut = await sharp(tile.input)
    .extract({ left: x0 - tile.left, top: y0 - tile.top, width: x1 - x0, height: y1 - y0 })
    .png().toBuffer();
  return { input: cut, left: x0, top: y0 };
}

/**
 * @param project  parsed .ptsma.json
 * @param spread   one spread object from project.spreads
 * @param resolvePath  (assetId) => absolute file path | null
 * @param opts { outWidth } render at this pixel width (default: full size)
 * @returns { buffer, missing: string[] }
 */
async function renderSpread(project, spread, resolvePath, opts = {}) {
  const full = spreadSizePx(project);
  // Optional bleed: canvas grows by bleed on every side, layers shift inward.
  const bleedUnits = opts.bleedCm ? (opts.bleedCm / 2.54) * (project.album.dpi || 300) : 0;
  const fullW = full.width + 2 * bleedUnits;
  const fullH = full.height + 2 * bleedUnits;
  const W = opts.outWidth || Math.round(fullW);
  const k = W / fullW;
  const H = Math.round(fullH * k);

  const bg = hexToRgb(spread.backgroundColor || project.album.backgroundColor || '#ffffff');

  const missing = [];
  const tiles = [];
  for (const layer of spread.layers) {
    if (layer.visible === false) continue;
    const L = bleedUnits ? { ...layer, x: layer.x + bleedUnits, y: layer.y + bleedUnits } : layer;
    let tile = null;
    if (L.kind === 'photo') {
      tile = await renderPhotoTile(L, resolvePath, k);
      if (!tile) missing.push(L.assetId);
    } else if (L.kind === 'image') {
      tile = await renderImageTile(L, resolvePath, k);
      if (!tile) missing.push(L.assetId);
    } else if (L.kind === 'text') {
      tile = renderTextTile(L, W, H, k);
    } else if (L.kind === 'shape') {
      tile = renderShapeTile(L, W, H, k);
    }
    if (tile) {
      const clamped = await clampTile(tile, W, H);
      if (clamped) tiles.push(clamped);
    }
  }

  let pipeline = sharp({
    create: { width: W, height: H, channels: 4, background: { ...bg, alpha: 1 } },
  });
  if (tiles.length) pipeline = pipeline.composite(tiles);
  const buffer = await pipeline
    .flatten({ background: bg })
    .jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
    .withMetadata({ density: project.album.dpi || 300 })
    .toBuffer();
  return { buffer, missing, width: W, height: H };
}

module.exports = { renderSpread, spreadSizePx };
