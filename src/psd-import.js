'use strict';
/**
 * Import a studio PSD album design as a PT SMA template.
 *
 * Convention (spec 6.5): a layer / group / smart object named PHOTO_<n>
 * (case-insensitive) is a photo slot — its sample pixels are discarded and
 * only its bounds (and alpha, as a mask) survive. Type layers are NEVER
 * converted to editable text (studio decision, 1.16.0): every visible
 * type layer is composited into the plates from Photoshop's own stored
 * pixels, so the letterforms stay pixel-exact as authored — the app no
 * longer risks rendering PSD text in a wrong substitute font. A type
 * layer without stored pixels cannot be reproduced and is skipped
 * (counted in textsDropped).
 * Everything else is artwork: maximal runs of consecutive non-slot layers are
 * composited into full-canvas transparent PNG "plates", preserving the
 * original stacking order (plates below / between / above the slots).
 *
 * Compositing rules (verified against the Python POC in
 * ~/workspace/psd_inspect/swap_demo.py):
 *  - hidden layers do not draw; layer opacity scales alpha;
 *  - a layer mask, when present and enabled, multiplies the layer alpha;
 *  - a layer with clipping=true only shows where the nearest non-clipping
 *    layer drawn below it has alpha (alphas multiply). The clipping base
 *    is tracked across the whole walk;
 *  - EXCEPTION: layers clipped into a PHOTO_ slot are part of that slot's
 *    sample-photo assembly (in real designs the sample photo itself is
 *    usually a clipping layer sitting on a matte) and are dropped with
 *    the sample pixels — otherwise the old photo would paint over the
 *    replacement photo inside the slot. This matches the behaviour of
 *    the verified POC the studio approved;
 *  - blend modes are not reproduced (normal / source-over only) and
 *    Photoshop layer-style effects (drop shadows etc.) are not part of
 *    the stored layer pixels ag-psd decodes, so plates omit them.
 *
 * Pixel work happens on raw RGBA buffers; sharp only encodes the PNGs.
 */
const fs = require('fs');
const path = require('path');
const { readPsd, initializeCanvas } = require('ag-psd');
const sharp = require('sharp');

// ag-psd decodes layer pixels into ImageData objects and needs a canvas
// factory even when only the raw bytes are wanted (useImageData). In Node
// there is no DOM canvas, so install a minimal stub whose 2d context can
// only mint empty ImageData — that is all the reader ever asks of it.
let canvasStubInstalled = false;
function ensureCanvasStub() {
  if (canvasStubInstalled) return;
  canvasStubInstalled = true;
  if (typeof document !== 'undefined') return; // browser / Electron renderer
  try {
    initializeCanvas((width, height) => ({
      width,
      height,
      getContext: () => ({
        createImageData: (w, h) => ({
          width: w,
          height: h,
          data: new Uint8ClampedArray(w * h * 4),
        }),
      }),
    }));
  } catch (_) {
    /* a real canvas factory is already registered — keep it */
  }
}

const SLOT_RE = /^photo_(\d+)$/i;
const TEXT_RE = /^chu_/i;

function layerBounds(layer) {
  const left = layer.left || 0;
  const top = layer.top || 0;
  const right = layer.right == null ? left : layer.right;
  const bottom = layer.bottom == null ? top : layer.bottom;
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}


/** Sample a layer mask's gray value at canvas position (x, y); 255 outside handling per PSD defaultColor. */
function maskValueAt(mask, x, y) {
  const d = mask.imageData;
  if (!d) return mask.defaultColor || 0;
  const mx = x - (mask.left || 0);
  const my = y - (mask.top || 0);
  if (mx < 0 || my < 0 || mx >= d.width || my >= d.height) return mask.defaultColor || 0;
  return d.data[(my * d.width + mx) * 4]; // grayscale replicated into RGBA
}

/**
 * Draw one layer's pixels into a raw RGBA target.
 * target: { data: Uint8ClampedArray, width, height } with a coordinate
 * origin at (originX, originY) in canvas space (0,0 for plates; the slot
 * bbox corner for group-slot compositing).
 * opts: { opacityMul, clipBase } — clipBase is a canvas-space alpha map
 * (Uint8Array, canvasW*canvasH) or null.
 * Returns the layer's effective alpha as a target-sized Uint8Array when
 * buildMap is true, else null.
 */
function drawLayer(target, originX, originY, canvasW, canvasH, layer, opts, buildMap) {
  const img = layer.imageData;
  if (!img || !img.data) return buildMap ? new Uint8Array(target.width * target.height) : null;
  const b = layerBounds(layer);
  if (b.width <= 0 || b.height <= 0) return buildMap ? new Uint8Array(target.width * target.height) : null;

  const mask = layer.mask && !layer.mask.disabled && layer.mask.imageData ? layer.mask : null;
  const opMul = opts.opacityMul == null ? 1 : opts.opacityMul;
  const clipBase = opts.clipBase || null;
  const map = buildMap ? new Uint8Array(target.width * target.height) : null;

  // Intersection of the layer bbox with the target, in canvas coords.
  const x0 = Math.max(b.left, originX);
  const y0 = Math.max(b.top, originY);
  const x1 = Math.min(b.right, originX + target.width);
  const y1 = Math.min(b.bottom, originY + target.height);
  if (x1 <= x0 || y1 <= y0) return map;

  const src = img.data;
  const srcW = img.width;
  const dst = target.data;
  const dstW = target.width;

  for (let y = y0; y < y1; y++) {
    const sy = y - b.top;
    if (sy >= img.height) break;
    let si = (sy * srcW + (x0 - b.left)) * 4;
    let di = ((y - originY) * dstW + (x0 - originX)) * 4;
    let mi = (y - originY) * dstW + (x0 - originX);
    let ci = y * canvasW + x0;
    for (let x = x0; x < x1; x++, si += 4, di += 4, mi++, ci++) {
      let sa = src[si + 3] * opMul;
      if (sa > 0 && mask) sa = (sa * maskValueAt(mask, x, y)) / 255;
      if (sa > 0 && clipBase) sa = (sa * clipBase[ci]) / 255;
      if (map) map[mi] = sa > 255 ? 255 : sa;
      if (sa <= 0) continue;
      const s = sa / 255;
      const da = dst[di + 3] / 255;
      const oa = s + da * (1 - s);
      if (oa <= 0) continue;
      const back = da * (1 - s);
      dst[di] = (src[si] * s + dst[di] * back) / oa;
      dst[di + 1] = (src[si + 1] * s + dst[di + 1] * back) / oa;
      dst[di + 2] = (src[si + 2] * s + dst[di + 2] * back) / oa;
      dst[di + 3] = oa * 255;
    }
  }
  return map;
}

function hasVisiblePixels(rgba) {
  const d = rgba.data;
  for (let i = 3; i < d.length; i += 4) if (d[i] > 0) return true;
  return false;
}

async function rawToPng(data, width, height, channels) {
  let pipe = sharp(Buffer.from(data.buffer, data.byteOffset, data.byteLength), {
    raw: { width, height, channels },
  });
  if (channels === 1) pipe = pipe.toColourspace('b-w'); // keep masks true 1-channel grayscale
  return pipe.png().toBuffer();
}

/** Alpha map (canvas-sized) of a single layer at full opacity semantics (opacity applied, mask applied, unclipped). */
function layerAlphaCanvas(canvasW, canvasH, layer) {
  const target = { data: new Uint8ClampedArray(canvasW * canvasH * 4), width: canvasW, height: canvasH };
  const opMul = layer.opacity == null ? 1 : layer.opacity;
  return drawLayer(target, 0, 0, canvasW, canvasH, layer, { opacityMul: opMul, clipBase: null }, true);
}

/** Extract the alpha channel of a target-sized RGBA buffer as a bbox-sized Uint8Array. */
function alphaRegion(target, originX, originY, bbox) {
  const out = new Uint8Array(bbox.width * bbox.height);
  for (let y = 0; y < bbox.height; y++) {
    const ty = bbox.top + y - originY;
    if (ty < 0 || ty >= target.height) continue;
    for (let x = 0; x < bbox.width; x++) {
      const tx = bbox.left + x - originX;
      if (tx < 0 || tx >= target.width) continue;
      out[y * bbox.width + x] = target.data[(ty * target.width + tx) * 4 + 3];
    }
  }
  return out;
}

function isFullyOpaque(alpha) {
  for (let i = 0; i < alpha.length; i++) if (alpha[i] !== 255) return false;
  return alpha.length > 0;
}

async function maskPngFromAlpha(alpha, width, height) {
  if (!alpha.length || isFullyOpaque(alpha)) return null;
  return rawToPng(alpha, width, height, 1);
}

/**
 * Import a PSD file as a PT SMA template.
 * @param {string} psdPath
 * @param {{ rename?: Object<string,string>, name?: string }} [opts]
 * @returns {Promise<{name, widthPx, heightPx, dpi, pageWidthCm, pageHeightCm, items, textsBaked, textsDropped}>}
 *   textsBaked: visible type layers composited into the plates from
 *   Photoshop's stored pixels; textsDropped: type layers skipped
 *   because the PSD stores no pixels for them.
 */
async function importPsd(psdPath, opts = {}) {
  ensureCanvasStub();
  const rename = opts.rename || {};
  const buf = fs.readFileSync(psdPath);
  const psd = readPsd(buf, {
    useImageData: true,
    skipCompositeImageData: true,
    skipThumbnail: true,
    skipLinkedFilesData: true,
  });

  const W = psd.width;
  const H = psd.height;
  const ri = (psd.imageResources && psd.imageResources.resolutionInfo) || null;
  let dpi = 300;
  if (ri && ri.horizontalResolution) {
    dpi = ri.horizontalResolutionUnit === 'PPCM'
      ? ri.horizontalResolution * 2.54
      : ri.horizontalResolution;
  }
  const canvasWidthCm = (W / dpi) * 2.54;
  const canvasHeightCm = (H / dpi) * 2.54;

  const items = [];
  let textsBaked = 0;
  let textsDropped = 0;
  // Current plate run accumulator (canvas-sized RGBA) and the clipping
  // base: alpha map of the nearest non-clipping layer drawn below (or of
  // the last slot), tracked across the whole walk like the POC.
  let run = null;
  let clipBase = null;
  let clipBaseFromSlot = false;
  let clipBaseLayer = null;
  const usedSlotIndices = new Set();

  const effName = (layer) => {
    const n = layer.name || '';
    return Object.prototype.hasOwnProperty.call(rename, n) ? rename[n] : n;
  };

  // Pre-scan (same traversal order as the walk): the leaf layers that
  // serve as the clipping base of a PHOTO_ slot. A base's pixels are
  // the frame's MATTE, not decoration — baking one into a plate leaves
  // a solid shape behind that only stays hidden while the photo
  // exactly covers it; resize or move the frame and the shape's fill
  // (e.g. solid black) shows around the photo. Bases are therefore
  // kept out of plates; their colour is stored as the slot's matte.
  const slotBaseLayers = new Set();
  const slotMattes = new Map();
  {
    const leaves = [];
    const collect = (ls) => {
      for (const l of ls || []) {
        if (Array.isArray(l.children)) collect(l.children);
        else leaves.push(l);
      }
    };
    collect(psd.children);
    for (let i = 0; i < leaves.length; i++) {
      const l = leaves[i];
      if (!l.clipping) continue;
      if (!SLOT_RE.test((effName(l) || '').trim())) continue;
      for (let j = i - 1; j >= 0; j--) {
        if (!leaves[j].clipping) { slotBaseLayers.add(leaves[j]); break; }
      }
    }
  }

  function flushRun() {
    if (!run) return;
    const acc = run;
    run = null;
    if (!hasVisiblePixels(acc)) return;
    items.push({ type: 'plate', _acc: acc });
  }

  function drawIntoRun(layer, inherited) {
    if (inherited.hidden || layer.hidden) return;
    // Layers clipped into a slot belong to the discarded sample photo.
    if (layer.clipping && clipBaseFromSlot) return;
    if (slotBaseLayers.has(layer)) {
      // Frame matte of a PHOTO_ slot: render to a scratch canvas only
      // (never into the plate), register as the clipping base, and
      // remember its average colour as the slot's matte colour.
      const opMul = (inherited.opacityMul == null ? 1 : inherited.opacityMul) *
        (layer.opacity == null ? 1 : layer.opacity);
      const scratch = { data: new Uint8ClampedArray(W * H * 4), width: W, height: H };
      const map = drawLayer(scratch, 0, 0, W, H, layer, { opacityMul: opMul, clipBase: null }, true);
      if (map) { clipBase = map; clipBaseFromSlot = false; clipBaseLayer = layer; }
      let r = 0, g = 0, b = 0, wsum = 0;
      const d = scratch.data;
      for (let i = 0; i < d.length; i += 4) {
        const a = d[i + 3];
        if (!a) continue;
        r += d[i] * a; g += d[i + 1] * a; b += d[i + 2] * a; wsum += a;
      }
      if (wsum > 0) {
        const hex = (v) => Math.round(v / wsum).toString(16).padStart(2, '0');
        slotMattes.set(layer, `#${hex(r)}${hex(g)}${hex(b)}`);
      }
      return;
    }
    if (!run) run = { data: new Uint8ClampedArray(W * H * 4), width: W, height: H };
    const opMul = (inherited.opacityMul == null ? 1 : inherited.opacityMul) *
      (layer.opacity == null ? 1 : layer.opacity);
    const clipped = !!layer.clipping;
    const map = drawLayer(run, 0, 0, W, H, layer, {
      opacityMul: opMul,
      clipBase: clipped ? clipBase : null,
    }, !clipped);
    if (!clipped && map) { clipBase = map; clipBaseFromSlot = false; clipBaseLayer = layer; }
  }

  function collectDescendants(group, out) {
    for (const child of group.children || []) {
      if (child.children) collectDescendants(child, out);
      else out.push(child);
    }
    return out;
  }

  async function emitGroupSlot(group, index, inherited) {
    flushRun();
    const leaves = collectDescendants(group, []);
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const leaf of leaves) {
      const b = layerBounds(leaf);
      if (b.width <= 0 || b.height <= 0) continue;
      left = Math.min(left, b.left); top = Math.min(top, b.top);
      right = Math.max(right, b.right); bottom = Math.max(bottom, b.bottom);
    }
    if (!Number.isFinite(left)) { left = 0; top = 0; right = 0; bottom = 0; }
    const bbox = { left, top, right, bottom, width: right - left, height: bottom - top };

    let maskPng = null;
    if (!inherited.hidden && !group.hidden && bbox.width > 0 && bbox.height > 0) {
      const local = { data: new Uint8ClampedArray(bbox.width * bbox.height * 4), width: bbox.width, height: bbox.height };
      let localBase = null;
      const drawLocal = (layer, inh) => {
        if (inh.hidden || layer.hidden) return;
        if (layer.children) { for (const c of layer.children) drawLocal(c, inh); return; }
        const opMul = (inh.opacityMul == null ? 1 : inh.opacityMul) *
          (layer.opacity == null ? 1 : layer.opacity);
        const clipped = !!layer.clipping;
        const m = drawLayer(local, bbox.left, bbox.top, W, H, layer, {
          opacityMul: opMul,
          clipBase: clipped ? localBase : null,
        }, !clipped);
        // Local base maps are bbox-sized; the clip lookup in drawLayer
        // indexes canvas coords, so local clipping bases only line up
        // when the group sits at the canvas origin. Guard: rebuild a
        // canvas-sized view of the local map for the next clipped layer.
        if (!clipped && m) {
          const full = new Uint8Array(W * H);
          for (let y = 0; y < bbox.height; y++) {
            for (let x = 0; x < bbox.width; x++) {
              full[(bbox.top + y) * W + (bbox.left + x)] = m[y * bbox.width + x];
            }
          }
          localBase = full;
        }
      };
      drawLocal(group, inherited);
      const alpha = alphaRegion(local, bbox.left, bbox.top, bbox);
      maskPng = await maskPngFromAlpha(alpha, bbox.width, bbox.height);
      // Seed the global clipping base with this slot's alpha on canvas.
      const full = new Uint8Array(W * H);
      for (let y = 0; y < bbox.height; y++) {
        for (let x = 0; x < bbox.width; x++) {
          full[(bbox.top + y) * W + (bbox.left + x)] = alpha[y * bbox.width + x];
        }
      }
      clipBase = full;
      clipBaseFromSlot = true;
      clipBaseLayer = null;
    }
    items.push({
      type: 'slot', index, x: bbox.left, y: bbox.top,
      width: bbox.width, height: bbox.height, maskPng,
    });
  }

  async function emitLayerSlot(layer, index, inherited) {
    flushRun();
    const b = layerBounds(layer);
    // A PHOTO_ layer with a clipping mask is clipped INTO the layer
    // below it (typically a Rectangle shape, often with rounded
    // corners from its vector mask). That base layer IS the frame:
    // use its bounds as the slot rect and its rendered alpha (vector
    // mask included) as the slot mask. The photo's own pixels/alpha
    // are irrelevant — they only carried the discarded sample.
    let frame = b;
    let baseMap = null;
    let matte = null;
    if (layer.clipping && clipBase && !clipBaseFromSlot && clipBaseLayer) {
      const bb = layerBounds(clipBaseLayer);
      if (bb.width > 0 && bb.height > 0) { frame = bb; baseMap = clipBase; matte = slotMattes.get(clipBaseLayer) || null; }
    }
    let maskPng = null;
    if (!inherited.hidden && !layer.hidden && frame.width > 0 && frame.height > 0) {
      const alphaMap = baseMap || layerAlphaCanvas(W, H, layer);
      clipBase = alphaMap; // slot seeds the clipping base
      clipBaseFromSlot = true;
      clipBaseLayer = null;
      const alpha = new Uint8Array(frame.width * frame.height);
      for (let y = 0; y < frame.height; y++) {
        const cy = frame.top + y;
        if (cy < 0 || cy >= H) continue;
        for (let x = 0; x < frame.width; x++) {
          const cx = frame.left + x;
          if (cx < 0 || cx >= W) continue;
          alpha[y * frame.width + x] = alphaMap[cy * W + cx];
        }
      }
      maskPng = await maskPngFromAlpha(alpha, frame.width, frame.height);
    }
    items.push({
      type: 'slot', index, x: frame.left, y: frame.top,
      width: Math.max(0, frame.width), height: Math.max(0, frame.height), maskPng, matte,
    });
  }

  async function walk(layers, inherited) {
    for (const layer of layers || []) {
      const name = effName(layer);
      const slotMatch = SLOT_RE.exec(name.trim());
      const isGroup = Array.isArray(layer.children);

      if (slotMatch) {
        // Duplicate PHOTO_n names happen in real studio files (two
        // PHOTO_1 layers): renumber duplicates to the next free index
        // so every slot keeps a unique name.
        let index = parseInt(slotMatch[1], 10);
        if (usedSlotIndices.has(index)) {
          index = 1;
          while (usedSlotIndices.has(index)) index++;
        }
        usedSlotIndices.add(index);
        if (isGroup) await emitGroupSlot(layer, index, inherited);
        else await emitLayerSlot(layer, index, inherited);
        continue;
      }

      if (!isGroup && layer.text && typeof layer.text.text === 'string') {
        // Type layers are never converted to editable text items
        // (studio decision, 1.16.0): every visible type layer is
        // composited into the plates from Photoshop's own stored
        // pixels, keeping the exact letterforms. A type layer without
        // stored pixels cannot be reproduced faithfully, so it is
        // skipped and counted for the import report.
        const content = layer.text.text.replace(/\r\n|\r/g, '\n');
        const hidden = inherited.hidden || layer.hidden;
        if (!hidden && (TEXT_RE.test(name.trim()) || content.trim())) {
          if (layer.imageData && layer.imageData.data) {
            textsBaked += 1;
            drawIntoRun(layer, inherited);
          } else {
            textsDropped += 1;
          }
        }
        continue;
      }

      if (isGroup) {
        await walk(layer.children, {
          hidden: inherited.hidden || !!layer.hidden,
          opacityMul: (inherited.opacityMul == null ? 1 : inherited.opacityMul) *
            (layer.opacity == null ? 1 : layer.opacity),
        });
        continue;
      }

      drawIntoRun(layer, inherited);
    }
  }

  await walk(psd.children, { hidden: false, opacityMul: 1 });
  flushRun();

  // Encode plate PNGs now that the walk is done.
  const outItems = [];
  for (const item of items) {
    if (item.type === 'plate') {
      const png = await rawToPng(item._acc.data, W, H, 4);
      outItems.push({ type: 'plate', png });
    } else {
      outItems.push(item);
    }
  }

  return {
    name: opts.name || path.basename(psdPath).replace(/\.psd$/i, ''),
    widthPx: W,
    heightPx: H,
    dpi,
    pageWidthCm: Math.round((canvasWidthCm / 2) * 1000) / 1000,
    pageHeightCm: Math.round(canvasHeightCm * 1000) / 1000,
    items: outItems,
    textsBaked,
    textsDropped,
  };
}

module.exports = { importPsd };
