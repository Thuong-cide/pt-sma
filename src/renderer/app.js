'use strict';
/* PT SMA — M2 editor: open/create projects, edit spreads on a Konva canvas,
   photo panel with orientation detection, templates, PSD templates, save,
   undo/redo, export via the main-process engine. */
const $ = (id) => document.getElementById(id);
const wrap = $('stage-wrap');
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(36).slice(2, 9));
const clone = (o) => JSON.parse(JSON.stringify(o));

const stage = new Konva.Stage({ container: 'stage', width: wrap.clientWidth, height: wrap.clientHeight });
// The rendered spread bitmap lives on its OWN layer (bgLayer): it is
// one large image, and repainting it on every pointer move was the
// main cause of drag stutter. During drags only the small interactive,
// ghost and guide layers repaint; bgLayer is redrawn only when a
// fresh render lands.
const bgLayer = new Konva.Layer({ listening: false });
stage.add(bgLayer);
const canvasLayer = new Konva.Layer();
stage.add(canvasLayer);
// The drag-follow photo (ghost) also gets its own layer, so following
// the pointer repaints one photo-sized canvas and nothing else.
const ghostLayer = new Konva.Layer({ listening: false });
stage.add(ghostLayer);
// Snap-guide lines live on their own layer: drawCanvas() rebuilds
// canvasLayer's children on every render, but guides are drawn and
// cleared mid-drag when no re-render happens.
const guideLayer = new Konva.Layer({ listening: false });
stage.add(guideLayer);
// A FRESH transformer per drawCanvas: the old code reused one global
// transformer, but drawCanvas() calls canvasLayer.destroyChildren(),
// which destroyed it on the first redraw — its anchors and rotate
// handle never rendered again (only the hit rect's own amber stroke
// stayed visible). Creating it inside drawCanvas, above the hit
// rects, keeps it alive.
function makeTransformer() {
  return new Konva.Transformer({
    rotateEnabled: true, keepRatio: false, ignoreStroke: true,
    enabledAnchors: ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'middle-left', 'middle-right', 'top-center', 'bottom-center'],
    boundBoxFunc: (oldBox, newBox) => (newBox.width < 12 || newBox.height < 12 ? oldBox : newBox),
    anchorSize: 11,
    anchorStroke: '#ffffff',
    anchorStrokeWidth: 2,
    anchorFill: '#f0b429',
    anchorCornerRadius: 3,
    borderStroke: '#f0b429',
    borderStrokeWidth: 2,
    rotateAnchorOffset: 42,
    rotateAnchorCursor: 'grab',
  });
}

let project = null;
let cur = 0;               // current spread index
let selectedId = null;
let selIds = [];           // full selection set (selectedId = primary/last)
let skipped = [];
let photos = [];           // scanned photo entries from main
let photosDir = null;
let templates = [];
let coverSizeFilter = null;
let undoStack = [];
let redoStack = [];
let view = { imgW: 0, imgH: 0, offX: 0, offY: 0, natW: 0, natH: 0 };
let userZoom = 1;
let lastImg = null;         // cached spread bitmap: zoom/pan redraw locally from it
let lastRenderWidth = 1500; // bitmap width of the last render (crisp-up target)
let panX = 0, panY = 0;     // pan offset (screen px) on top of the centred fit
let suppressClick = false;  // swallow the click that ends a pan/marquee drag
let renderSeq = 0;

const spreadFull = () => ({
  width: Math.round((2 * project.album.pageWidth) / 2.54 * project.album.dpi),
  height: Math.round(project.album.pageHeight / 2.54 * project.album.dpi),
});
const spread = () => project.spreads[cur];
const layerById = (id) => spread().layers.find((l) => l.id === id);
const pxToCm = (px) => (px / project.album.dpi) * 2.54;
const cmToPx = (cm) => (cm / 2.54) * project.album.dpi;
const frameToScreen = () => view.imgW / spreadFull().width;

function setStatus(t) { $('status').textContent = t; }
function classify(w, h) { return w > h * 1.05 ? 'landscape' : h > w * 1.05 ? 'portrait' : 'square'; }
function orientationLabel(o) { return o === 'landscape' ? 'Ngang' : o === 'portrait' ? 'Dọc' : 'Vuông'; }
function cropInfo(layer, iw, ih) {
  const arF = layer.width / layer.height, arI = iw / ih;
  const visible = Math.min(arF / arI, arI / arF);
  return { mismatch: classify(iw, ih) !== classify(layer.width, layer.height), cropPct: Math.round((1 - visible) * 100) };
}
function assetOf(layer) { return (project.assets || []).find((a) => a.id === layer.assetId); }
function ensureAsset(photo) {
  let a = (project.assets || []).find((x) => x.sourcePath === photo.file);
  if (!a) {
    a = { id: uid(), fileName: photo.name, sourcePath: photo.file, width: photo.width, height: photo.height };
    project.assets.push(a);
  }
  return a;
}

// ---------------- history ----------------
function pushHistory() {
  undoStack.push(JSON.stringify(project));
  if (undoStack.length > 60) undoStack.shift();
  redoStack = [];
  updateUndoButtons();
}
function updateUndoButtons() {
  $('btn-undo').disabled = !undoStack.length;
  $('btn-redo').disabled = !redoStack.length;
}
function restoreProject(json) {
  project = JSON.parse(json);
  if (cur >= project.spreads.length) cur = project.spreads.length - 1;
  if (selectedId && !layerById(selectedId)) selectedId = null;
  window.ptsma.setProject(project);
  renderSpreadList(); renderLayerList(); renderProps(); requestRender();
}
$('btn-undo').onclick = () => {
  if (!undoStack.length) return;
  redoStack.push(JSON.stringify(project));
  restoreProject(undoStack.pop());
  updateUndoButtons();
};
$('btn-redo').onclick = () => {
  if (!redoStack.length) return;
  undoStack.push(JSON.stringify(project));
  restoreProject(redoStack.pop());
  updateUndoButtons();
};

// ---------------- project lifecycle ----------------
async function loadProjectData(data, label) {
  clearLivePhotos();
  if (!data) return;
  project = data.project;
  skipped = data.skipped || [];
  cur = 0; selectedId = null;
  undoStack = []; redoStack = []; updateUndoButtons();
  renderSpreadList(); renderLayerList(); renderProps(); renderNotes([]);
  await requestRender(true);
  setStatus(`${label}: ${project.name} — ${project.spreads.length} spread, khổ ${project.album.pageWidth}×${project.album.pageHeight} cm, ${project.album.dpi} dpi`);
}
$('btn-open').onclick = async () => loadProjectData(await window.ptsma.openProject(), 'Đã mở');
$('btn-save').onclick = async () => {
  if (!project) return;
  const p = await window.ptsma.saveProject(project, false);
  setStatus(p ? `Đã lưu: ${p}` : 'Đã huỷ lưu.');
};
$('btn-saveas').onclick = async () => {
  if (!project) return;
  const p = await window.ptsma.saveProject(project, true);
  setStatus(p ? `Đã lưu: ${p}` : 'Đã huỷ lưu.');
};
$('btn-new').onclick = () => $('modal-new').classList.add('open');
$('new-cancel').onclick = () => $('modal-new').classList.remove('open');
$('new-preset').onchange = () => { $('new-custom').style.display = $('new-preset').value === 'custom' ? 'flex' : 'none'; };
$('new-ok').onclick = async () => {
  const preset = $('new-preset').value;
  let w = 30, h = 30;
  if (preset === '25x35') { w = 25; h = 35; }
  else if (preset === '30x20') { w = 30; h = 20; }
  else if (preset === 'custom') { w = parseFloat($('new-w').value) || 30; h = parseFloat($('new-h').value) || 30; }
  $('modal-new').classList.remove('open');
  const data = await window.ptsma.newProject({ name: $('new-name').value || 'Album mới', pageWidth: w, pageHeight: h, dpi: 300 });
  loadProjectData(data, 'Project mới');
};

// ---------------- spreads ----------------
// Spread thumbnails: small renders fetched from the main process and
// cached by a content signature, so the list shows pictures, not names.
const thumbCache = new Map(); // spreadId -> {sig, url}
let thumbChain = Promise.resolve();
let thumbGen = 0;
function spreadSig(s) {
  const j = JSON.stringify(s);
  let h = 0;
  for (let i = 0; i < j.length; i++) h = (h * 31 + j.charCodeAt(i)) | 0;
  return j.length + ':' + h;
}
function queueThumbs() {
  if (!project) return;
  const gen = ++thumbGen;
  const proj = project;
  thumbChain = thumbChain.then(async () => {
    await window.ptsma.setProject(proj);
    for (let i = 0; i < proj.spreads.length; i++) {
      if (gen !== thumbGen || project !== proj) return;
      const s = proj.spreads[i];
      const sig = spreadSig(s);
      const c = thumbCache.get(s.id);
      if (c && c.sig === sig) continue;
      const res = await window.ptsma.renderSpread(i, 320);
      if (!res) continue;
      thumbCache.set(s.id, { sig, url: res.dataUrl });
      const img = document.querySelector(`img.spread-thumb[data-sid="${s.id}"]`);
      if (img) img.src = res.dataUrl;
    }
  }).catch(() => {});
}
const BLANK_PX = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
function renderSpreadList() {
  const el = $('spread-list');
  el.innerHTML = '';
  if (!project) { el.innerHTML = '<div class="empty">Mở một project để bắt đầu.</div>'; return; }
  const ratio = (2 * project.album.pageWidth) / project.album.pageHeight;
  project.spreads.forEach((s, i) => {
    const d = document.createElement('div');
    d.className = 'spread-item' + (i === cur ? ' active' : '');
    const img = document.createElement('img');
    img.className = 'spread-thumb';
    img.dataset.sid = s.id;
    img.style.aspectRatio = String(ratio);
    img.alt = '';
    const cached = thumbCache.get(s.id);
    img.src = cached && cached.sig === spreadSig(s) ? cached.url : BLANK_PX;
    const meta = document.createElement('div');
    meta.className = 'spread-meta';
    const nm = document.createElement('span');
    nm.textContent = s.name || `Spread ${i + 1}`;
    nm.ondblclick = (e) => {
      e.stopPropagation();
      const name = prompt('Tên spread:', s.name || '');
      if (name) { pushHistory(); s.name = name; renderSpreadList(); }
    };
    const cnt = document.createElement('small');
    cnt.textContent = `${s.layers.length} layer`;
    meta.append(nm, cnt);
    d.append(img, meta);
    d.onclick = () => { cur = i; selectedId = null; renderSpreadList(); renderLayerList(); renderProps(); requestRender(); };
    el.appendChild(d);
  });
  const active = el.querySelector('.spread-item.active');
  if (active) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  queueThumbs();
}
function afterSpreadStructureChange() {
  project.spreads.forEach((s, i) => { s.index = i; });
  renderSpreadList(); renderLayerList(); renderProps(); requestRender();
}
$('btn-spread-add').onclick = () => {
  if (!project) return;
  pushHistory();
  project.spreads.splice(cur + 1, 0, { id: uid(), index: cur + 1, name: `Spread ${cur + 2}`, backgroundColor: project.album.backgroundColor || '#ffffff', layers: [] });
  cur += 1; selectedId = null;
  afterSpreadStructureChange();
};
$('btn-spread-dup').onclick = () => {
  if (!project) return;
  pushHistory();
  const copy = clone(spread());
  copy.id = uid();
  copy.name = (copy.name || `Spread ${cur + 1}`) + ' (bản sao)';
  copy.layers.forEach((l) => { l.id = uid(); });
  project.spreads.splice(cur + 1, 0, copy);
  cur += 1; selectedId = null;
  afterSpreadStructureChange();
};
$('btn-spread-del').onclick = () => {
  if (!project || project.spreads.length <= 1) return;
  if (!confirm('Xoá spread hiện tại?')) return;
  pushHistory();
  project.spreads.splice(cur, 1);
  cur = Math.max(0, cur - 1); selectedId = null;
  afterSpreadStructureChange();
};

// Pick the layer a click/drag at the current pointer position should
// act on. A template plate (kind 'image') never wins over a photo, text
// or shape under the same point — plates are decoration/background, the
// content layers are what the user means to grab. Among content layers
// the topmost wins. Plates stay selectable where nothing else is hit.
function pickLayerAtPointer(fallbackLayer) {
  const p = stage.getPointerPosition();
  if (!p || !project) return fallbackLayer;
  const f = frameToScreen();
  const px = (p.x - view.offX) / f, py = (p.y - view.offY) / f;
  const hits = spread().layers.filter((o) => o.visible !== false
    && px >= o.x && px <= o.x + o.width && py >= o.y && py <= o.y + o.height);
  if (!hits.length) return fallbackLayer;
  const top = hits[hits.length - 1];
  if (top.kind !== 'image') return top;
  const under = hits.filter((o) => o.kind !== 'image');
  return under.length ? under[under.length - 1] : top;
}

// ---------------- photo previews + live overlays ----------------
// The spread preview is rendered by the main process; re-rendering on
// every mouse move is what made interactions feel laggy. While a
// photo frame is dragged or resized we instead show a live overlay
// (see "live photo overlays" below): the photo's own downscaled
// bitmap, cover-cropped into its frame's current geometry, following
// the pointer on its own Konva layer at full frame rate, and held in
// place until the exact render lands. (Cropping/zooming the photo
// itself is done in the right-hand panel editor, not on the canvas.)
const previewCache = new Map(); // sourcePath -> {img, width, height}
async function loadAssetPreview(asset) {
  if (!asset || previewCache.has(asset.sourcePath)) return previewCache.get(asset.sourcePath);
  const res = await window.ptsma.assetPreview(asset.sourcePath);
  if (!res) return null;
  const img = new Image();
  await new Promise((r) => { img.onload = r; img.onerror = r; img.src = res.dataUrl; });
  const entry = { img, width: res.width, height: res.height };
  previewCache.set(asset.sourcePath, entry);
  return entry;
}
// Displayed (cover) size of a photo inside its frame, in layer px —
// mirrors the export engine's math.
function coverDisplay(layer, iw, ih) {
  const t = layer.imageTransform || {};
  const s = Math.max(layer.width / iw, layer.height / ih) * (t.zoom || 1);
  return { w: iw * s, h: ih * s };
}
// Photo top-left relative to the frame's top-left BEFORE user pan
// offsets: centred, unless the layer's smart focus point shifts it so
// the focus lands at the frame centre. Mirrors the export engine's
// math exactly (renderPhotoTile) so preview, ghost and export agree.
function coverBaseOffset(layer, dispW, dispH) {
  let ox = (layer.width - dispW) / 2, oy = (layer.height - dispH) / 2;
  if (layer.focusX != null && dispW > layer.width) {
    ox = Math.min(0, Math.max(layer.width - dispW, layer.width / 2 - layer.focusX * dispW));
  }
  if (layer.focusY != null && dispH > layer.height) {
    oy = Math.min(0, Math.max(layer.height - dispH, layer.height / 2 - layer.focusY * dispH));
  }
  return { x: ox, y: oy };
}
// ---------------- live photo overlays ----------------
// The canvas bitmap is ONE flattened render of the whole spread, so
// it cannot follow a move/resize gesture. While a photo frame is
// being dragged or resized, the photo therefore gets a LIVE overlay
// on ghostLayer: its own preview bitmap, cover-cropped to the
// frame's current geometry (same math as the export engine) and
// clipped to the frame, transformed directly on the GPU — the way
// SmartAlbums/Snaply keep every photo a live element. When the
// gesture ends the overlay HOLDS its final geometry until the fresh
// spread render lands (requestRender calls clearLivePhotos), so the
// photo never vanishes or jumps while that render is in flight.
const livePhotos = new Map(); // layerId -> {outer, clipG, img, pv}
const liveWanted = new Set();  // layerIds whose preview is still loading
let liveHoldTimer = null;

function paintLive(entry, L, override) {
  const g = override ? { ...L, ...override } : L;
  const f = frameToScreen();
  const disp = coverDisplay(g, entry.pv.width, entry.pv.height);
  const t = L.imageTransform || {};
  const base = coverBaseOffset(g, disp.w, disp.h);
  entry.outer.position({ x: view.offX + g.x * f, y: view.offY + g.y * f });
  entry.outer.rotation(g.rotation || 0);
  entry.clipG.clip({ x: 0, y: 0, width: Math.max(0, g.width * f), height: Math.max(0, g.height * f) });
  entry.img.position({
    x: (base.x + disp.w / 2 + (t.offsetX || 0)) * f,
    y: (base.y + disp.h / 2 + (t.offsetY || 0)) * f,
  });
  entry.img.size({ width: disp.w * f, height: disp.h * f });
  entry.img.offset({ x: disp.w * f / 2, y: disp.h * f / 2 });
}
function showLive(L) {
  if (!L || L.kind !== 'photo' || !L.assetId || !project) return null;
  liveWanted.add(L.id);
  const existing = livePhotos.get(L.id);
  if (existing) { paintLive(existing, L); ghostLayer.batchDraw(); return existing; }
  const a = assetOf(L);
  if (!a) return null;
  const pv = previewCache.get(a.sourcePath);
  if (!pv) {
    loadAssetPreview(a).then(() => {
      if (liveWanted.has(L.id) && !livePhotos.has(L.id)) {
        const L2 = layerById(L.id);
        if (L2) showLive(L2);
      }
    });
    return null;
  }
  const t = L.imageTransform || {};
  const outer = new Konva.Group({ listening: false });
  const clipG = new Konva.Group({ listening: false });
  const img = new Konva.Image({
    image: pv.img, listening: false,
    scaleX: t.flipX ? -1 : 1, scaleY: t.flipY ? -1 : 1,
    opacity: L.opacity == null ? 1 : L.opacity,
  });
  clipG.add(img);
  outer.add(clipG);
  ghostLayer.add(outer);
  const entry = { outer, clipG, img, pv };
  livePhotos.set(L.id, entry);
  paintLive(entry, L);
  ghostLayer.batchDraw();
  return entry;
}
function refreshLive(L, override) {
  const entry = livePhotos.get(L.id);
  if (entry) { paintLive(entry, L, override); ghostLayer.batchDraw(); }
  else if (liveWanted.has(L.id)) showLive(L);
}
// Live geometry of a hit node mid-gesture (drag / transformer), in
// layer px — the layer model itself is only written at gesture end.
function nodeLiveGeom(node, L) {
  const f = frameToScreen();
  return {
    x: (node.x() - view.offX) / f, y: (node.y() - view.offY) / f,
    width: L.width * node.scaleX(), height: L.height * node.scaleY(),
    rotation: node.rotation(),
  };
}
function holdLive() {
  clearTimeout(liveHoldTimer);
  liveHoldTimer = setTimeout(() => clearLivePhotos(), 3000);
}
function clearLivePhotos() {
  clearTimeout(liveHoldTimer);
  liveHoldTimer = null;
  liveWanted.clear();
  for (const e of livePhotos.values()) e.outer.destroy();
  livePhotos.clear();
  if (typeof ghostLayer !== 'undefined') ghostLayer.draw();
}

// ---------------- rendering ----------------
async function requestRender(immediate, widthOverride) {
  if (!project) return;
  const seq = ++renderSeq;
  if (!immediate) await new Promise((r) => setTimeout(r, 120));
  if (seq !== renderSeq) return;
  await window.ptsma.setProject(project);
  const res = await window.ptsma.renderSpread(cur, widthOverride || lastRenderWidth);
  if (!res || seq !== renderSeq) return;
  if (widthOverride) lastRenderWidth = widthOverride;
  const img = new Image();
  img.onload = () => {
    if (seq !== renderSeq) return;
    view.natW = img.width; view.natH = img.height;
    lastImg = img;
    layoutView();
    drawCanvas(img);
    clearLivePhotos(); // the fresh bitmap replaces any held live overlays
    renderNotes(res.missing);
  };
  img.src = res.dataUrl;
}
function layoutView() {
  const availW = wrap.clientWidth - 28, availH = wrap.clientHeight - 28;
  const fit = Math.min(availW / view.natW, availH / view.natH);
  const s = fit * userZoom;
  view.imgW = view.natW * s; view.imgH = view.natH * s;
  clampPan();
  view.offX = (wrap.clientWidth - view.imgW) / 2 + panX;
  view.offY = (wrap.clientHeight - view.imgH) / 2 + panY;
  const zl = $('zoom-level');
  if (zl) zl.textContent = Math.round(userZoom * 100) + '%';
}
function clampPan() {
  if (userZoom <= 1.001) { panX = 0; panY = 0; return; }
  const mx = Math.max(0, (view.imgW - wrap.clientWidth) / 2 + 120);
  const my = Math.max(0, (view.imgH - wrap.clientHeight) / 2 + 120);
  panX = Math.min(mx, Math.max(-mx, panX));
  panY = Math.min(my, Math.max(-my, panY));
}
// Zoom/pan redraw: reposition everything from the cached bitmap — no
// IPC render, so the canvas follows the wheel/hand instantly
// (SmartAlbums-style). A sharper bitmap is fetched in the background
// once the gesture settles (scheduleCrisp).
let rafPending = false;
function redrawLocal() {
  if (!lastImg || !project || rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => { rafPending = false; if (lastImg) drawCanvas(lastImg); });
}
let crispTimer = null;
function scheduleCrisp() {
  clearTimeout(crispTimer);
  crispTimer = setTimeout(() => {
    const want = Math.round(Math.min(3600, Math.max(1500, 1500 * userZoom)));
    if (Math.abs(want - lastRenderWidth) > 200) requestRender(true, want);
  }, 600);
}
function setZoom(z, cx, cy) {
  if (!lastImg || !view.natW) return;
  const nz = Math.min(6, Math.max(0.3, z));
  const f0 = frameToScreen();
  const anchored = cx != null && cy != null;
  const lx = anchored ? (cx - view.offX) / f0 : 0;
  const ly = anchored ? (cy - view.offY) / f0 : 0;
  userZoom = nz;
  layoutView();
  if (anchored) {
    const f1 = frameToScreen();
    panX += cx - (view.offX + lx * f1);
    panY += cy - (view.offY + ly * f1);
    layoutView();
  }
  redrawLocal();
  scheduleCrisp();
}
// Big corner buttons on the canvas for the selected layer: drag a
// corner to resize the frame directly (the opposite corner stays
// fixed). Works with rotated layers too — the math runs in the layer's
// own rotated axes. The Konva transformer anchors were too easy to
// miss under the hit rects, so these sit on the very top layer.
function layerCornersCanvas(L) {
  const f = frameToScreen();
  const ox = view.offX + L.x * f, oy = view.offY + L.y * f;
  const w = L.width * f, h = L.height * f;
  const th = ((L.rotation || 0) * Math.PI) / 180;
  const c = Math.cos(th), s = Math.sin(th);
  return [[0, 0], [w, 0], [w, h], [0, h]].map(([lx, ly]) => ({
    x: ox + lx * c - ly * s,
    y: oy + lx * s + ly * c,
  }));
}
function buildCornerHandles(L) {
  const group = new Konva.Group({ name: 'corner-overlay', listening: true });
  const SIZE = 10;
  const handles = layerCornersCanvas(L).map((p, i) => {
    const hd = new Konva.Rect({
      x: p.x - SIZE / 2, y: p.y - SIZE / 2, width: SIZE, height: SIZE,
      fill: '#f0b429', stroke: '#ffffff', strokeWidth: 1.5, cornerRadius: 2,
      shadowColor: 'rgba(0,0,0,.55)', shadowBlur: 4, shadowOffsetY: 1,
      name: 'corner-handle',
      // Small visual (10px) but a generous 22px invisible grab area so
      // the corners stay easy to catch with the mouse.
      hitFunc: (ctx, shape) => {
        ctx.beginPath();
        ctx.rect(-6, -6, SIZE + 12, SIZE + 12);
        ctx.closePath();
        ctx.fillStrokeShape(shape);
      },
    });
    hd.on('mouseenter', () => { stage.content.style.cursor = i % 2 === 0 ? 'nwse-resize' : 'nesw-resize'; });
    hd.on('mouseleave', () => { stage.content.style.cursor = ''; });
    hd.on('mousedown touchstart', (e) => {
      e.cancelBubble = true;
      pushHistory();
      if (L.kind === 'photo') showLive(L);
      const start = { x: L.x, y: L.y, w: L.width, h: L.height, rot: L.rotation || 0 };
      const th = (start.rot * Math.PI) / 180, c = Math.cos(th), s = Math.sin(th);
      const move = () => {
        const p = stage.getPointerPosition();
        if (!p) return;
        const f = frameToScreen();
        const dxs = p.x - (view.offX + start.x * f), dys = p.y - (view.offY + start.y * f);
        const plx = (dxs * c + dys * s) / f, ply = (-dxs * s + dys * c) / f;
        let w = start.w, h = start.h, shx = 0, shy = 0;
        if (i === 2) { w = plx; h = ply; }
        else if (i === 0) { w = start.w - plx; h = start.h - ply; }
        else if (i === 1) { w = plx; h = start.h - ply; }
        else { w = start.w - plx; h = ply; }
        w = Math.max(20, w); h = Math.max(20, h);
        if (i === 0) { shx = start.w - w; shy = start.h - h; }
        else if (i === 1) { shy = start.h - h; }
        else if (i === 3) { shx = start.w - w; }
        L.width = w; L.height = h;
        L.x = start.x + (shx * c - shy * s);
        L.y = start.y + (shx * s + shy * c);
        const pts = layerCornersCanvas(L);
        handles.forEach((hh, j) => { hh.x(pts[j].x - SIZE / 2); hh.y(pts[j].y - SIZE / 2); });
        canvasLayer.draw();
        if (L.kind === 'photo') refreshLive(L);
      };
      const up = () => {
        stage.off('mousemove', move); stage.off('touchmove', move);
        stage.off('mouseup', up); stage.off('touchend', up);
        holdLive();
        requestRender(true); renderProps();
      };
      stage.on('mousemove', move); stage.on('touchmove', move);
      stage.on('mouseup', up); stage.on('touchend', up);
    });
    group.add(hd);
    return hd;
  });
  canvasLayer.add(group);
}

// Multi-selection group resize: a dashed bbox around every selected
// layer with 8 handles. Corner handles scale both axes (each axis
// independently), edge handles one axis; the opposite side stays
// anchored. Hit rects follow live; the render refreshes on release.
// Locked layers stay selected but are left out of the resize set.
// Rotated layers take part with their frame geometry (position +
// size scale with the group; their rotation angle is preserved) —
// album spreads routinely contain rotated PSD text, and excluding
// them made the handles vanish on the most natural marquee test.
let groupOverlay = null;
function selectedGroupMembers() {
  return selIds.map((id) => layerById(id)).filter((L) => L && L.visible !== false && !L.locked);
}
function groupBBox(members) {
  const x = Math.min(...members.map((L) => L.x));
  const y = Math.min(...members.map((L) => L.y));
  const x2 = Math.max(...members.map((L) => L.x + L.width));
  const y2 = Math.max(...members.map((L) => L.y + L.height));
  return { x, y, w: x2 - x, h: y2 - y };
}
function positionGroupOverlay() {
  if (!groupOverlay) return;
  const members = selectedGroupMembers();
  if (members.length < 2) return;
  const B = groupBBox(members);
  const f = frameToScreen();
  groupOverlay.frame.position({ x: view.offX + B.x * f, y: view.offY + B.y * f });
  groupOverlay.frame.size({ width: B.w * f, height: B.h * f });
  for (const h of groupOverlay.handles) {
    h.node.position({ x: view.offX + (B.x + h.fx * B.w) * f - 5, y: view.offY + (B.y + h.fy * B.h) * f - 5 });
  }
}
function buildGroupHandles() {
  const members = selectedGroupMembers();
  if (members.length < 2) return;
  const group = new Konva.Group({ name: 'group-overlay', listening: true });
  const frame = new Konva.Rect({ stroke: '#f0b429', strokeWidth: 1.5, dash: [7, 5], listening: false, name: 'group-frame' });
  group.add(frame);
  const SIZE = 10;
  const defs = [
    { fx: 0, fy: 0, cur: 'nwse-resize' }, { fx: 0.5, fy: 0, cur: 'ns-resize' }, { fx: 1, fy: 0, cur: 'nesw-resize' },
    { fx: 1, fy: 0.5, cur: 'ew-resize' }, { fx: 1, fy: 1, cur: 'nwse-resize' }, { fx: 0.5, fy: 1, cur: 'ns-resize' },
    { fx: 0, fy: 1, cur: 'nesw-resize' }, { fx: 0, fy: 0.5, cur: 'ew-resize' },
  ];
  const handles = defs.map((d) => {
    const hd = new Konva.Rect({
      width: SIZE, height: SIZE, fill: '#f0b429', stroke: '#ffffff', strokeWidth: 1.5, cornerRadius: 2,
      shadowColor: 'rgba(0,0,0,.55)', shadowBlur: 4, shadowOffsetY: 1, name: 'group-handle',
      hitFunc: (ctx, shape) => { ctx.beginPath(); ctx.rect(-6, -6, SIZE + 12, SIZE + 12); ctx.closePath(); ctx.fillStrokeShape(shape); },
    });
    hd.on('mouseenter', () => { stage.content.style.cursor = d.cur; });
    hd.on('mouseleave', () => { stage.content.style.cursor = ''; });
    hd.on('mousedown touchstart', (e) => {
      e.cancelBubble = true;
      pushHistory();
      const startMembers = selectedGroupMembers().map((L) => ({ L, x: L.x, y: L.y, w: L.width, h: L.height }));
      for (const m of startMembers) if (m.L.kind === 'photo') showLive(m.L);
      const B = groupBBox(startMembers.map((m) => m.L));
      const ax = B.x + (1 - d.fx) * B.w, ay = B.y + (1 - d.fy) * B.h;
      const startHX = B.x + d.fx * B.w, startHY = B.y + d.fy * B.h;
      const minSx = Math.max(0.05, ...startMembers.map((m) => 20 / m.w));
      const minSy = Math.max(0.05, ...startMembers.map((m) => 20 / m.h));
      const move = () => {
        const p = stage.getPointerPosition(); if (!p) return;
        const f = frameToScreen();
        const px = (p.x - view.offX) / f, py = (p.y - view.offY) / f;
        let sx = 1, sy = 1;
        if (d.fx !== 0.5) sx = Math.min(6, Math.max(minSx, (px - ax) / (startHX - ax)));
        if (d.fy !== 0.5) sy = Math.min(6, Math.max(minSy, (py - ay) / (startHY - ay)));
        for (const m of startMembers) {
          if (d.fx !== 0.5) { m.L.x = ax + (m.x - ax) * sx; m.L.width = Math.max(20, m.w * sx); }
          if (d.fy !== 0.5) { m.L.y = ay + (m.y - ay) * sy; m.L.height = Math.max(20, m.h * sy); }
        }
        for (const m of startMembers) {
          const n = canvasLayer.getChildren().find((nn) => nn.name() === 'hit' && nn.id() === m.L.id);
          if (n) { n.position({ x: view.offX + m.L.x * f, y: view.offY + m.L.y * f }); n.size({ width: Math.max(5, m.L.width * f), height: Math.max(5, m.L.height * f) }); }
        }
        positionGroupOverlay();
        canvasLayer.batchDraw();
        for (const m of startMembers) if (m.L.kind === 'photo') refreshLive(m.L);
      };
      const up = () => {
        stage.off('mousemove', move); stage.off('touchmove', move);
        stage.off('mouseup', up); stage.off('touchend', up);
        holdLive();
        requestRender(true); renderProps(); renderLayerList();
      };
      stage.on('mousemove', move); stage.on('touchmove', move);
      stage.on('mouseup', up); stage.on('touchend', up);
    });
    group.add(hd);
    return { node: hd, fx: d.fx, fy: d.fy };
  });
  groupOverlay = { group, frame, handles };
  canvasLayer.add(group);
  positionGroupOverlay();
}

// Snap the dragged layer to guide lines while dragging: the spread's
// edges/centre (the vertical centre is also the page seam) and every
// other visible layer's edges/centres. Threshold 6 screen px. The
// matched lines are drawn on guideLayer until dragend.
function snapNodeToGuides(node, l) {
  guideLayer.destroyChildren();
  if ((l.rotation || 0) !== 0) { guideLayer.draw(); return; }
  const f = frameToScreen();
  const F = spreadFull();
  const TH = 6;
  const x = (node.x() - view.offX) / f, y = (node.y() - view.offY) / f;
  const vTargets = [0, F.width / 2, F.width];
  const hTargets = [0, F.height / 2, F.height];
  for (const o of spread().layers) {
    if (o.id === l.id || o.visible === false) continue;
    vTargets.push(o.x, o.x + o.width / 2, o.x + o.width);
    hTargets.push(o.y, o.y + o.height / 2, o.y + o.height);
  }
  const snapAxis = (pos, size, targets) => {
    let best = null;
    for (const edge of [pos, pos + size / 2, pos + size]) {
      for (const t of targets) {
        const d = Math.abs(t - edge) * f;
        if (d <= TH && (!best || d < best.d)) best = { d, shift: t - edge, at: t };
      }
    }
    return best;
  };
  // Equal-spacing snap takes precedence on its axis: when the dragged
  // layer sits between two others (or extends an existing pair), snap
  // so the gaps are equal and draw the gap rulers instead of a line.
  const others = spread().layers.filter((o) => o.id !== l.id && o.visible !== false);
  const sp = SpacingSnap.compute(
    { x, y, width: l.width, height: l.height },
    others.map((o) => ({ x: o.x, y: o.y, width: o.width, height: o.height })),
    { spreadW: F.width, spreadH: F.height, thresh: 7 / f },
  );
  const sx = sp.x || snapAxis(x, l.width, vTargets);
  const sy = sp.y || snapAxis(y, l.height, hTargets);
  if (sx) node.x(node.x() + sx.shift * f);
  if (sy) node.y(node.y() + sy.shift * f);
  const drawGapH = (g, yc) => {
    const sx1 = view.offX + g.x1 * f, sx2 = view.offX + g.x2 * f, syPx = view.offY + yc * f;
    guideLayer.add(new Konva.Line({ points: [sx1, syPx, sx2, syPx], stroke: '#ff4d6d', strokeWidth: 1.5, listening: false }));
    for (const px of [sx1, sx2]) guideLayer.add(new Konva.Line({ points: [px, syPx - 5, px, syPx + 5], stroke: '#ff4d6d', strokeWidth: 1.5, listening: false }));
  };
  const drawGapV = (g, xc) => {
    const sy1 = view.offY + g.y1 * f, sy2 = view.offY + g.y2 * f, sxPx = view.offX + xc * f;
    guideLayer.add(new Konva.Line({ points: [sxPx, sy1, sxPx, sy2], stroke: '#ff4d6d', strokeWidth: 1.5, listening: false }));
    for (const py of [sy1, sy2]) guideLayer.add(new Konva.Line({ points: [sxPx - 5, py, sxPx + 5, py], stroke: '#ff4d6d', strokeWidth: 1.5, listening: false }));
  };
  if (sp.x) for (const g of sp.x.gaps) drawGapH(g, y + l.height / 2);
  else if (sx) guideLayer.add(new Konva.Line({ points: [view.offX + sx.at * f, view.offY, view.offX + sx.at * f, view.offY + F.height * f], stroke: '#ff4d6d', strokeWidth: 1, dash: [5, 4], listening: false }));
  if (sp.y) for (const g of sp.y.gaps) drawGapV(g, x + l.width / 2);
  else if (sy) guideLayer.add(new Konva.Line({ points: [view.offX, view.offY + sy.at * f, view.offX + F.width * f, view.offY + sy.at * f], stroke: '#ff4d6d', strokeWidth: 1, dash: [5, 4], listening: false }));
  guideLayer.draw();
}

function drawCanvas(img) {
  if (img) lastImg = img;
  pruneSelection();
  groupOverlay = null;
  canvasLayer.destroyChildren();
  bgLayer.destroyChildren();
  bgLayer.add(new Konva.Image({ image: img, x: view.offX, y: view.offY, width: view.imgW, height: view.imgH, name: 'preview', listening: false }));
  bgLayer.batchDraw();
  const f = frameToScreen();
  // Hit rects must stack in layer order (bottom layer added first) so the
  // TOPMOST layer at a point receives the click — adding them reversed
  // made full-spread template plates swallow every click.
  spread().layers.forEach((l) => {
    if (l.visible === false) return;
    const node = new Konva.Rect({
      id: l.id, name: 'hit',
      x: view.offX + l.x * f, y: view.offY + l.y * f,
      width: Math.max(5, l.width * f), height: Math.max(5, l.height * f),
      rotation: l.rotation || 0,
      fill: 'rgba(0,0,0,0)',
      stroke: selIds.includes(l.id) ? '#f0b429' : 'rgba(255,255,255,0)',
      strokeWidth: selIds.includes(l.id) ? 2 : 1,
      draggable: !l.locked,
    });
    if (l.kind === 'photo' && !l.assetId) {
      node.stroke('#7ec8e3'); node.dash([7, 5]); node.fill('rgba(126,200,227,0.08)');
      const label = new Konva.Text({
        x: node.x() + 8, y: node.y() + 8, listening: false,
        text: `${l.slotName || 'KHUNG ẢNH'} — chọn ảnh từ panel Ảnh`,
        fontSize: 13, fill: '#7ec8e3',
      });
      canvasLayer.add(label);
    }
    node.on('mouseenter', () => { if (!selIds.includes(l.id)) { node.stroke('rgba(240,180,41,.55)'); canvasLayer.draw(); } });
    node.on('mouseleave', () => { if (!selIds.includes(l.id)) { node.stroke('rgba(255,255,255,0)'); canvasLayer.draw(); } });
    node.on('click tap', (e) => {
      if (suppressClick) { suppressClick = false; return; }
      const pick = pickLayerAtPointer(l);
      const id = pick ? pick.id : l.id;
      if (e.evt && e.evt.shiftKey) toggleSelect(id);
      else selectLayer(id, true);
    });
    node.on('dragstart', (e) => {
      const ov = canvasLayer.findOne('.corner-overlay');
      if (ov) ov.visible(false);
      const gov = canvasLayer.findOne('.group-overlay');
      if (gov) gov.visible(false);
      // The drag must follow the PICKED layer, not whichever node the
      // pointer happened to land on (a plate over a photo used to drag
      // the plate even though the click selected the photo).
      const pick = pickLayerAtPointer(l);
      if (pick && pick.id !== l.id) {
        node.stopDrag();
        // Keep a multi-selection alive when the picked layer is in it.
        if (selIds.includes(pick.id)) { selectedId = pick.id; }
        else selectLayer(pick.id, false);
        renderLayerList(); renderProps();
        const target = canvasLayer.getChildren().find((n) => n.name() === 'hit' && n.id() === pick.id);
        if (target) target.startDrag();
        return;
      }
      // No canvas re-render here: rebuilding nodes mid-drag breaks the
      // drag. Selection visuals refresh at dragend.
      // Dragging an already-selected layer keeps the multi-selection.
      if (selIds.includes(l.id)) { selectedId = l.id; }
      else selectLayer(l.id, false);
      renderLayerList(); renderProps();
      node._sx = node.x(); node._sy = node.y();
      // Multi-selection: dragging one selected layer moves them all.
      node._group = null;
      if (selIds.length >= 2 && selIds.includes(l.id)) {
        node._group = selIds
          .map((id) => canvasLayer.getChildren().find((n) => n.name() === 'hit' && n.id() === id))
          .filter(Boolean)
          .map((n) => ({ id: n.id(), node: n, x0: n.x(), y0: n.y() }));
        if (node._group.length < 2) node._group = null;
      }
      guideLayer.destroyChildren(); guideLayer.draw();
      if (node._group) { for (const g of node._group) { const gl = layerById(g.id); if (gl) showLive(gl); } }
      else if (l.kind === 'photo' && l.assetId) showLive(l);
    });
    node.on('dragmove', () => {
      snapNodeToGuides(node, l);
      if (livePhotos.has(l.id) || liveWanted.has(l.id)) refreshLive(l, nodeLiveGeom(node, l));
      if (node._group) {
        const dx = node.x() - node._sx, dy = node.y() - node._sy;
        for (const g of node._group) {
          if (g.node !== node) g.node.position({ x: g.x0 + dx, y: g.y0 + dy });
          const gl = layerById(g.id);
          if (gl && (livePhotos.has(gl.id) || liveWanted.has(gl.id))) refreshLive(gl, nodeLiveGeom(g.node, gl));
        }
        canvasLayer.batchDraw();
      }
    });
    node.on('dragend', () => {
      const L = layerById(l.id);
      guideLayer.destroyChildren(); guideLayer.draw();
      if (!L) { clearLivePhotos(); return; }
      // Group drag (multi-selection): write back every moved layer.
      if (node._group) {
        pushHistory();
        for (const g of node._group) {
          const gl = layerById(g.id);
          if (gl) { gl.x = (g.node.x() - view.offX) / f; gl.y = (g.node.y() - view.offY) / f; }
        }
        node._group = null;
        holdLive();
        requestRender(true); renderLayerList(); renderProps();
        return;
      }
      // Dropping a photo onto another photo frame swaps the two photos
      // (frames stay put) instead of moving the frame there.
      if (L.kind === 'photo' && (Math.abs(node.x() - node._sx) > 4 || Math.abs(node.y() - node._sy) > 4)) {
        const cx = (node.x() - view.offX) / f + L.width / 2;
        const cy = (node.y() - view.offY) / f + L.height / 2;
        const other = [...spread().layers].reverse().find((o) => o.kind === 'photo' && o.id !== L.id && o.visible !== false
          && cx >= o.x && cx <= o.x + o.width && cy >= o.y && cy <= o.y + o.height);
        if (other) {
          pushHistory();
          [L.assetId, other.assetId] = [other.assetId, L.assetId];
          [L.imageTransform, other.imageTransform] = [other.imageTransform, L.imageTransform];
          [L.focusX, other.focusX] = [other.focusX, L.focusX];
          [L.focusY, other.focusY] = [other.focusY, L.focusY];
          [L.name, other.name] = [other.name, L.name];
          clearLivePhotos(); // a swap changes both frames at once: no hold
          requestRender(true); renderLayerList(); renderProps();
          setStatus('Đã hoán đổi vị trí 2 ảnh (khung giữ nguyên).');
          return;
        }
      }
      pushHistory();
      L.x = (node.x() - view.offX) / f;
      L.y = (node.y() - view.offY) / f;
      holdLive();
      requestRender(true);
    });
    node.on('transformend', () => {
      const L = layerById(l.id);
      if (!L) return;
      pushHistory();
      const sx = node.scaleX(), sy = node.scaleY();
      L.width = Math.max(20, L.width * sx);
      L.height = Math.max(20, L.height * sy);
      L.x = (node.x() - view.offX) / f;
      L.y = (node.y() - view.offY) / f;
      L.rotation = node.rotation();
      node.scaleX(1); node.scaleY(1);
      requestRender(true); renderProps();
    });
    node.on('dblclick', () => {
      if (l.kind === 'text') openTextEditor(l, node);
    });
    canvasLayer.add(node);
  });
  // Fresh transformer, created above the hit rects so its anchors and
  // rotate handle render and receive drags; then the corner resize
  // buttons for the selected layer on the very top.
  const selLayer = selectedId ? layerById(selectedId) : null;
  const multiSel = selIds.length > 1;
  if (selLayer && !multiSel && !selLayer.locked) {
    const hitNode = canvasLayer.getChildren().find((n) => n.name() === 'hit' && n.id() === selLayer.id);
    if (hitNode) {
      const tr = makeTransformer();
      canvasLayer.add(tr);
      tr.nodes([hitNode]);
      tr.on('transformstart', () => { if (selLayer.kind === 'photo') showLive(selLayer); });
      tr.on('transform', () => { if (selLayer.kind === 'photo') refreshLive(selLayer, nodeLiveGeom(hitNode, selLayer)); });
      tr.on('transformend', () => { holdLive(); });
    }
  }
  if (selLayer && !multiSel && !selLayer.locked) buildCornerHandles(selLayer);
  if (multiSel) buildGroupHandles();
  canvasLayer.draw();
  // Reposition any live overlays (the view geometry may have changed).
  for (const [id, e] of livePhotos) { const L = layerById(id); if (L) paintLive(e, L); }
  // Warm the preview cache for this spread's photos, so the drag-follow
  // image is ready the moment a drag starts (loading it on dragstart
  // made the photo visibly lag behind the first pull).
  for (const l of spread().layers) {
    if (l.kind === 'photo' && l.assetId) {
      const a = assetOf(l);
      if (a && !previewCache.has(a.sourcePath)) loadAssetPreview(a);
    }
  }
}
stage.on('click tap', (e) => {
  if (suppressClick) { suppressClick = false; return; }
  if (e.target === stage) selectLayer(null, true);
});

// ---- Canvas navigation & marquee selection (SmartAlbums-style) ----
// Wheel zooms to the cursor; holding Space (or the middle button)
// drags the page around; dragging on empty canvas rubber-band
// selects every layer it touches (Shift adds to the selection).
let spaceDown = false;
let panSession = null;
let marquee = null;
function typingTarget(t) {
  return !!(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable));
}
window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !typingTarget(e.target) && !e.repeat) {
    spaceDown = true;
    if (project) { stage.content.style.cursor = 'grab'; e.preventDefault(); }
  }
  if ((e.ctrlKey || e.metaKey) && project && !typingTarget(e.target)) {
    if (e.key === '0') { e.preventDefault(); $('zoom-fit').click(); }
    if (e.key === '1') { e.preventDefault(); $('zoom-100').click(); }
  }
});
window.addEventListener('keyup', (e) => {
  if (e.code === 'Space') { spaceDown = false; if (!panSession) stage.content.style.cursor = ''; }
});
function setHitDraggable(on) {
  canvasLayer.find('.hit').forEach((n) => {
    if (on) { const L = layerById(n.id()); n.draggable(!!(L && !L.locked)); }
    else n.draggable(false);
  });
}
stage.on('mousedown', (e) => {
  suppressClick = false; // a fresh press always clears a stale swallow flag
  if (!project || !lastImg) return;
  const btn = e.evt ? e.evt.button : 0;
  const p = stage.getPointerPosition();
  if (!p) return;
  if (btn === 1 || (spaceDown && btn === 0)) {
    e.evt.preventDefault();
    panSession = { x0: p.x, y0: p.y, panX0: panX, panY0: panY, moved: false };
    setHitDraggable(false);
    stage.content.style.cursor = 'grabbing';
    return;
  }
  if (btn !== 0 || e.target !== stage) return;
  marquee = { x0: p.x, y0: p.y, x1: p.x, y1: p.y, additive: !!e.evt.shiftKey, moved: false };
  marquee.rect = new Konva.Rect({
    x: p.x, y: p.y, width: 0, height: 0, listening: false, name: 'marquee',
    fill: 'rgba(240,180,41,0.13)', stroke: '#f0b429', strokeWidth: 1, dash: [6, 4],
  });
  guideLayer.add(marquee.rect);
  guideLayer.draw();
});
stage.on('mousemove', () => {
  const p = stage.getPointerPosition();
  if (!p) return;
  if (panSession) {
    panX = panSession.panX0 + (p.x - panSession.x0);
    panY = panSession.panY0 + (p.y - panSession.y0);
    if (Math.abs(p.x - panSession.x0) + Math.abs(p.y - panSession.y0) > 4) panSession.moved = true;
    layoutView();
    redrawLocal();
    return;
  }
  if (marquee) {
    marquee.x1 = p.x; marquee.y1 = p.y;
    if (Math.abs(p.x - marquee.x0) + Math.abs(p.y - marquee.y0) > 6) marquee.moved = true;
    marquee.rect.position({ x: Math.min(p.x, marquee.x0), y: Math.min(p.y, marquee.y0) });
    marquee.rect.size({ width: Math.abs(p.x - marquee.x0), height: Math.abs(p.y - marquee.y0) });
    guideLayer.batchDraw();
  }
});
stage.on('mouseup', () => {
  if (panSession) {
    if (panSession.moved) suppressClick = true;
    panSession = null;
    setHitDraggable(true);
    stage.content.style.cursor = spaceDown ? 'grab' : '';
    return;
  }
  if (marquee) {
    const m = marquee;
    marquee = null;
    m.rect.destroy();
    guideLayer.draw();
    if (!m.moved) return; // plain click: the click handler deselects
    suppressClick = true;
    const f = frameToScreen();
    const x1 = (Math.min(m.x0, m.x1) - view.offX) / f, x2 = (Math.max(m.x0, m.x1) - view.offX) / f;
    const y1 = (Math.min(m.y0, m.y1) - view.offY) / f, y2 = (Math.max(m.y0, m.y1) - view.offY) / f;
    const hits = spread().layers
      .filter((L) => L.visible !== false && L.x < x2 && L.x + L.width > x1 && L.y < y2 && L.y + L.height > y1)
      .map((L) => L.id);
    if (m.additive) { for (const id of hits) if (!selIds.includes(id)) selIds.push(id); }
    else selIds = hits;
    selectedId = selIds[selIds.length - 1] || null;
    renderLayerList(); renderProps();
    if (lastImg) drawCanvas(lastImg);
  }
});
wrap.addEventListener('wheel', (e) => {
  if (!project || !lastImg) return;
  e.preventDefault();
  const rect = wrap.getBoundingClientRect();
  setZoom(userZoom * Math.exp(-e.deltaY * 0.0016), e.clientX - rect.left, e.clientY - rect.top);
}, { passive: false });
function zoomAtCenter(z) { setZoom(z, wrap.clientWidth / 2, wrap.clientHeight / 2); }
$('zoom-in').onclick = () => zoomAtCenter(userZoom * 1.25);
$('zoom-out').onclick = () => zoomAtCenter(userZoom / 1.25);
$('zoom-fit').onclick = () => { userZoom = 1; panX = 0; panY = 0; layoutView(); redrawLocal(); scheduleCrisp(); };
$('zoom-100').onclick = () => {
  if (!view.natW) return;
  const fit = Math.min((wrap.clientWidth - 28) / view.natW, (wrap.clientHeight - 28) / view.natH);
  zoomAtCenter(1 / fit);
};
window.addEventListener('resize', () => {
  stage.width(wrap.clientWidth); stage.height(wrap.clientHeight);
  if (project) requestRender(true);
});

// ---------------- selection & layers panel ----------------
function selectLayer(id, refresh) {
  selectedId = id;
  selIds = id ? [id] : [];
  if (refresh) { renderLayerList(); renderProps(); requestRender(true); }
}
// Shift+click: add/remove a layer from the selection set. The primary
// (selectedId) is the most recently added layer and anchors aligning.
function toggleSelect(id) {
  const i = selIds.indexOf(id);
  if (i >= 0) {
    selIds.splice(i, 1);
    if (selectedId === id) selectedId = selIds[selIds.length - 1] || null;
  } else {
    selIds.push(id);
    selectedId = id;
  }
  renderLayerList(); renderProps(); requestRender(true);
}
// Drop selection entries that no longer exist on the current spread
// (spread switches assign selectedId = null directly in places).
function pruneSelection() {
  if (!project) { selIds = []; return; }
  const valid = new Set(spread().layers.map((l) => l.id));
  selIds = selIds.filter((id) => valid.has(id));
  if (selectedId && !valid.has(selectedId)) selectedId = selIds[selIds.length - 1] || null;
}
function renderLayerList() {
  const el = $('layer-list');
  el.innerHTML = '';
  if (!project) { el.innerHTML = '<div class="empty">Chưa có dữ liệu.</div>'; return; }
  const items = [...spread().layers].reverse();
  if (!items.length) { el.innerHTML = '<div class="empty">Spread trống. Thêm ảnh từ panel Ảnh, hoặc áp một template.</div>'; return; }
  for (const l of items) {
    const d = document.createElement('div');
    d.className = 'layer-item' + (selIds.includes(l.id) ? ' active' : '');
    const kindLabel = l.kind === 'photo' ? 'ẢNH' : l.kind === 'text' ? 'CHỮ' : l.kind === 'image' ? 'PLATE' : 'HÌNH';
    let name = l.name || kindLabel;
    if (l.kind === 'photo') { const a = assetOf(l); name = a ? a.fileName : (l.slotName || 'Khung ảnh trống'); }
    if (l.kind === 'text') name = String(l.text || 'Chữ').split('\n')[0];
    if (l.kind === 'image') { const a = assetOf(l); name = a ? a.fileName : 'Plate'; }
    d.innerHTML = `<span class="kind ${l.kind}">${kindLabel}</span><span class="nm"></span><span class="eye">${l.visible === false ? '🚫' : '👁'}</span>`;
    d.querySelector('.nm').textContent = String(name).slice(0, 48);
    d.onclick = (e) => { if (e.shiftKey) toggleSelect(l.id); else selectLayer(l.id, true); };
    d.querySelector('.eye').onclick = (e) => {
      e.stopPropagation();
      pushHistory();
      l.visible = l.visible === false ? true : false;
      renderLayerList(); requestRender();
    };
    el.appendChild(d);
  }
}
function moveSelected(dir) {
  if (!project || !selectedId) return;
  const arr = spread().layers;
  const i = arr.findIndex((l) => l.id === selectedId);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= arr.length) return;
  pushHistory();
  [arr[i], arr[j]] = [arr[j], arr[i]];
  renderLayerList(); requestRender();
}
$('btn-layer-up').onclick = () => moveSelected(1);
$('btn-layer-down').onclick = () => moveSelected(-1);
$('btn-layer-del').onclick = () => {
  if (!project || !selectedId) return;
  pushHistory();
  const doomed = new Set(selIds.length ? selIds : [selectedId]);
  spread().layers = spread().layers.filter((l) => !doomed.has(l.id));
  selectedId = null; selIds = [];
  renderLayerList(); renderProps(); requestRender();
};
$('btn-layer-dup').onclick = () => {
  if (!project || !selectedId) return;
  const L = layerById(selectedId);
  pushHistory();
  const copy = clone(L);
  copy.id = uid();
  copy.x += cmToPx(0.5); copy.y += cmToPx(0.5);
  spread().layers.push(copy);
  selectedId = copy.id;
  renderLayerList(); renderProps(); requestRender();
};

function renderNotes(missing) {
  const notes = [];
  if (skipped.length) {
    notes.push(`Project gốc có ${skipped.length} layer họa tiết thuộc pack mã hóa của Snaply nên không đưa sang được. Đây là giới hạn đã biết, không phải lỗi.`);
  }
  const realMissing = (missing || []).filter(Boolean);
  if (realMissing.length) {
    notes.push(`Spread này đang thiếu ${realMissing.length} file ảnh gốc. Chọn thư mục ảnh gốc của album ở panel Ảnh để xem và xuất đầy đủ.`);
  }
  $('notes').innerHTML = notes.map((n) => `<div class="warn">${n}</div>`).join('');
}

// ---------------- properties ----------------
function numField(label, value, onChange, step = 0.1) {
  const wrapEl = document.createElement('span');
  wrapEl.innerHTML = `<label>${label}</label>`;
  const input = document.createElement('input');
  input.type = 'number'; input.step = step; input.value = Math.round(value * 100) / 100;
  input.onchange = () => { const v = parseFloat(input.value); if (Number.isFinite(v)) onChange(v); };
  wrapEl.appendChild(input);
  return wrapEl;
}
// Visual crop editor for the properties panel: the full photo with the
// frame's visible window highlighted (outside dimmed). Drag to move the
// crop, wheel to zoom — no coordinates needed.
function buildCropEditor(L, a) {
  const holder = document.createElement('div');
  const cap = document.createElement('div');
  cap.style.cssText = 'font-size:11px;color:#9a9ca6;margin:0 0 4px;line-height:1.45';
  cap.textContent = 'Vùng cắt — kéo ảnh để dời, kéo các góc vàng (hoặc lăn chuột) để zoom. Ô sáng là phần ảnh nằm trong khung:';
  holder.appendChild(cap);
  const pv = previewCache.get(a.sourcePath);
  if (!pv) {
    const loading = document.createElement('div');
    loading.className = 'empty';
    loading.textContent = 'Đang tải ảnh xem trước…';
    holder.appendChild(loading);
    loadAssetPreview(a).then(() => { if (selectedId === L.id) renderProps(); });
    return holder;
  }
  const t = L.imageTransform || (L.imageTransform = { zoom: 1, offsetX: 0, offsetY: 0, rotation: 0, flipX: false, flipY: false });
  const box = document.createElement('div');
  const img = document.createElement('img');
  img.src = pv.img.src;
  img.draggable = false;
  img.style.cssText = `position:absolute;inset:0;width:100%;height:100%;user-select:none;${t.flipX ? 'transform:scaleX(-1);' : ''}${t.flipY ? 'transform:scaleY(-1);' : ''}`;
  const win = document.createElement('div');
  win.style.cssText = 'position:absolute;border:2px solid #f0b429;border-radius:2px;box-shadow:0 0 0 9999px rgba(10,10,14,.5);pointer-events:none';
  // Corner handles: drag them out/in to zoom (no mouse wheel needed).
  const corners = ['nw', 'ne', 'sw', 'se'].map((pos) => {
    const h = document.createElement('div');
    h.dataset.corner = pos;
    h.title = 'Kéo để zoom';
    h.style.cssText = `position:absolute;width:13px;height:13px;margin:-7px 0 0 -7px;background:#f0b429;border:2px solid #fff;border-radius:3px;box-shadow:0 1px 4px rgba(0,0,0,.5);z-index:3;cursor:${pos === 'nw' || pos === 'se' ? 'nwse-resize' : 'nesw-resize'}`;
    return h;
  });
  box.append(img, win, ...corners);
  box.style.cssText = 'position:relative;margin:0 auto 8px;background:#141419;border-radius:6px;overflow:hidden;cursor:grab;touch-action:none';
  const flipTF = () => `${t.flipX ? 'scaleX(-1) ' : ''}${t.flipY ? 'scaleY(-1)' : ''}`.trim();
  const place = () => {
    // Static representation: photo fixed, the frame window sits where
    // the current crop looks through it.
    const disp = coverDisplay(L, a.width, a.height);
    const s = Math.min(268 / disp.w, 300 / disp.h);
    box._s = s;
    box.style.width = Math.round(disp.w * s) + 'px';
    box.style.height = Math.round(disp.h * s) + 'px';
    img.style.transform = flipTF();
    const tt = L.imageTransform;
    const base = coverBaseOffset(L, disp.w, disp.h);
    const wx = (-base.x - (tt.offsetX || 0)) * s;
    const wy = (-base.y - (tt.offsetY || 0)) * s;
    const ww = L.width * s, wh = L.height * s;
    win.style.left = wx + 'px';
    win.style.top = wy + 'px';
    win.style.width = ww + 'px';
    win.style.height = wh + 'px';
    box._winRect = { x: wx, y: wy, w: ww, h: wh };
    for (const h of corners) {
      const pos = h.dataset.corner;
      h.style.left = (pos.includes('e') ? wx + ww : wx) + 'px';
      h.style.top = (pos.includes('s') ? wy + wh : wy) + 'px';
    }
  };
  place();
  box.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    box.setPointerCapture(e.pointerId);
    box.style.cursor = 'grabbing';
    pushHistory();
    // While dragging, the PHOTO follows the hand and the window stays
    // put (like dragging the photo on the canvas). The static
    // representation returns on release — the framed content is the
    // same, only the overview re-centres. (Moving only the window made
    // drags feel inverted.)
    const sx = e.clientX, sy = e.clientY, ox = t.offsetX || 0, oy = t.offsetY || 0;
    const move = (ev) => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      t.offsetX = ox + dx / box._s;
      t.offsetY = oy + dy / box._s;
      img.style.transform = `translate(${dx}px, ${dy}px) ${flipTF()}`;
      requestRender();
    };
    const up = () => {
      box.removeEventListener('pointermove', move);
      box.removeEventListener('pointerup', up);
      box.style.cursor = 'grab';
      place();
      requestRender(true); renderProps();
    };
    box.addEventListener('pointermove', move);
    box.addEventListener('pointerup', up);
  });
  box.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (!box._wh) { pushHistory(); box._wh = true; }
    const factor = e.deltaY < 0 ? 1.07 : 1 / 1.07;
    t.zoom = Math.min(6, Math.max(0.5, (t.zoom || 1) * factor));
    place(); requestRender();
    clearTimeout(box._wt);
    box._wt = setTimeout(() => { box._wh = false; requestRender(true); renderProps(); }, 500);
  }, { passive: false });
  // Corner-handle drag = zoom: pull a corner away from the window's
  // centre and the window grows (zoom out); push it in and the window
  // shrinks (zoom in). Offsets stay — only the zoom changes.
  for (const h of corners) {
    h.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      h.setPointerCapture(e.pointerId);
      pushHistory();
      const rect = box.getBoundingClientRect();
      const wr = box._winRect || { x: 0, y: 0, w: 1, h: 1 };
      const cx = rect.left + wr.x + wr.w / 2, cy = rect.top + wr.y + wr.h / 2;
      const dist0 = Math.max(8, Math.hypot(e.clientX - cx, e.clientY - cy));
      const z0 = t.zoom || 1;
      const move = (ev) => {
        const dist = Math.max(8, Math.hypot(ev.clientX - cx, ev.clientY - cy));
        t.zoom = Math.min(6, Math.max(0.5, z0 * (dist0 / dist)));
        place(); requestRender();
      };
      const up = () => {
        h.removeEventListener('pointermove', move);
        h.removeEventListener('pointerup', up);
        requestRender(true); renderProps();
      };
      h.addEventListener('pointermove', move);
      h.addEventListener('pointerup', up);
    });
  }
  holder.appendChild(box);
  return holder;
}

// Align / distribute bar shown when several layers are selected
// (Shift+click). Alignments anchor on the primary layer (the one
// selected last); distribution keeps the two extreme layers fixed
// and evens out the gaps between the rest.
function buildAlignBar() {
  const box = document.createElement('div');
  box.style.cssText = 'margin-bottom:10px;padding:8px;border:1px solid #3a3b46;border-radius:8px;background:#1d1e26';
  const layers = selIds.map((id) => layerById(id)).filter(Boolean);
  const anchor = layerById(selectedId) || layers[0];
  const cap = document.createElement('div');
  cap.style.cssText = 'font-size:12px;color:#f0b429;margin-bottom:6px;line-height:1.45';
  cap.textContent = `Đã chọn ${layers.length} layer — căn theo layer chính “${(anchor && (anchor.name || anchor.kind)) || ''}”. Kéo một layer bất kỳ trong nhóm để dời cả nhóm.`;
  box.appendChild(cap);
  const mkRow = () => { const r = document.createElement('div'); r.className = 'row'; r.style.marginBottom = '4px'; box.appendChild(r); return r; };
  const btn = (label, fn) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.onclick = () => { pushHistory(); fn(); requestRender(true); renderProps(); };
    return b;
  };
  const row1 = mkRow();
  row1.append(
    btn('Căn trái', () => layers.forEach((L) => { L.x = anchor.x; })),
    btn('Giữa ngang', () => layers.forEach((L) => { L.x = anchor.x + anchor.width / 2 - L.width / 2; })),
    btn('Căn phải', () => layers.forEach((L) => { L.x = anchor.x + anchor.width - L.width; })),
  );
  const row2 = mkRow();
  row2.append(
    btn('Căn trên', () => layers.forEach((L) => { L.y = anchor.y; })),
    btn('Giữa dọc', () => layers.forEach((L) => { L.y = anchor.y + anchor.height / 2 - L.height / 2; })),
    btn('Căn dưới', () => layers.forEach((L) => { L.y = anchor.y + anchor.height - L.height; })),
  );
  if (layers.length >= 3) {
    const row3 = mkRow();
    const distribute = (horiz) => {
      const sorted = [...layers].sort((a, b) => horiz ? a.x - b.x : a.y - b.y);
      const pos = (L) => (horiz ? L.x : L.y), size = (L) => (horiz ? L.width : L.height);
      const first = sorted[0], last = sorted[sorted.length - 1];
      const span = (pos(last) + size(last)) - pos(first);
      const total = sorted.reduce((s, L) => s + size(L), 0);
      const gap = (span - total) / (sorted.length - 1);
      let cursor = pos(first);
      for (const L of sorted) {
        if (horiz) L.x = cursor; else L.y = cursor;
        cursor += size(L) + gap;
      }
    };
    row3.append(
      btn('Chia đều ngang', () => distribute(true)),
      btn('Chia đều dọc', () => distribute(false)),
    );
  }
  return box;
}

function renderProps() {
  const el = $('props');
  el.innerHTML = '';
  if (!project || !selectedId) {
    el.innerHTML = '<div class="empty">Chọn một layer trên canvas hoặc trong danh sách để sửa. Mẹo: giữ Shift và nhấp để chọn nhiều layer cùng lúc (căn chỉnh / chia đều). Nhấp đúp vào layer chữ để sửa nội dung ngay trên canvas.</div>';
    return;
  }
  const L = layerById(selectedId);
  if (!L) return;
  if (selIds.length >= 2) el.appendChild(buildAlignBar());
  const grid = document.createElement('div');
  grid.className = 'grid';
  const upd = (fn) => (v) => { pushHistory(); fn(v); requestRender(); renderProps(); };
  grid.append(
    numField('X (cm)', pxToCm(L.x), upd((v) => { L.x = cmToPx(v); })),
    numField('Y (cm)', pxToCm(L.y), upd((v) => { L.y = cmToPx(v); })),
    numField('Rộng (cm)', pxToCm(L.width), upd((v) => { L.width = Math.max(20, cmToPx(v)); })),
    numField('Cao (cm)', pxToCm(L.height), upd((v) => { L.height = Math.max(20, cmToPx(v)); })),
    numField('Xoay (°)', L.rotation || 0, upd((v) => { L.rotation = v; }), 1),
    numField('Độ mờ (%)', Math.round((L.opacity == null ? 1 : L.opacity) * 100), upd((v) => { L.opacity = Math.min(1, Math.max(0, v / 100)); }), 1),
  );
  // For photos the visual crop editor leads; coordinates move below.
  if (L.kind !== 'photo') el.appendChild(grid);

  if (L.kind === 'photo') {
    const a = assetOf(L);
    if (a && a.width) el.appendChild(buildCropEditor(L, a));
    const info = document.createElement('div');
    if (a) {
      info.innerHTML = `<b>Ảnh:</b> ${a.fileName || ''}<br><b>Gốc:</b> ${a.width}×${a.height} px (${orientationLabel(classify(a.width, a.height))})`;
      const ci = cropInfo(L, a.width, a.height);
      if (ci.mismatch) {
        const w = document.createElement('div');
        w.className = 'warn';
        w.textContent = `Ảnh ${orientationLabel(classify(a.width, a.height)).toLowerCase()} đặt vào khung ${orientationLabel(classify(L.width, L.height)).toLowerCase()}: sẽ bị cắt khoảng ${ci.cropPct}% khi dàn theo kiểu phủ kín khung. Cân nhắc đổi sang ảnh cùng hướng hoặc hoán đổi khung.`;
        info.appendChild(w);
      }
    } else {
      info.innerHTML = '<b>Khung ảnh trống.</b> Chọn một ảnh ở panel Ảnh để gán vào khung này.';
    }
    el.appendChild(info);
    const t = L.imageTransform || (L.imageTransform = { zoom: 1, offsetX: 0, offsetY: 0, rotation: 0, flipX: false, flipY: false });
    // Zoom via slider (50–400%) instead of typing a number.
    const zoomRow = document.createElement('div');
    zoomRow.style.cssText = 'display:flex;align-items:center;gap:9px;margin:2px 0 8px';
    const zLab = document.createElement('span');
    zLab.style.cssText = 'font-size:12px;color:#c6c7cd;white-space:nowrap';
    zLab.textContent = 'Zoom ảnh';
    const zSlider = document.createElement('input');
    zSlider.type = 'range'; zSlider.min = '50'; zSlider.max = '400'; zSlider.step = '1';
    zSlider.value = String(Math.round((t.zoom || 1) * 100));
    zSlider.style.cssText = 'flex:1;accent-color:#f0b429;cursor:pointer';
    const zVal = document.createElement('span');
    zVal.style.cssText = 'font-size:12px;color:#f0b429;min-width:42px;text-align:right';
    zVal.textContent = `${Math.round((t.zoom || 1) * 100)}%`;
    zSlider.addEventListener('pointerdown', () => pushHistory());
    zSlider.addEventListener('focus', () => { if (!zSlider._hist) { pushHistory(); zSlider._hist = true; } });
    zSlider.addEventListener('blur', () => { zSlider._hist = false; });
    zSlider.addEventListener('input', () => {
      t.zoom = Math.min(6, Math.max(0.5, Number(zSlider.value) / 100));
      zVal.textContent = `${Math.round(t.zoom * 100)}%`;
      requestRender();
    });
    zSlider.addEventListener('change', () => { requestRender(true); renderProps(); });
    zoomRow.append(zLab, zSlider, zVal);
    el.appendChild(zoomRow);
    // Design effects for the photo: blur + opacity sliders. The export
    // engine applies both (blur with clean frame edges); opacity also
    // exists as a numeric field in the coordinate grid below.
    const mkFxSlider = (label, min, max, val, unit, apply) => {
      const rowEl = document.createElement('div');
      rowEl.style.cssText = 'display:flex;align-items:center;gap:9px;margin:2px 0 8px';
      const lab = document.createElement('span');
      lab.style.cssText = 'font-size:12px;color:#c6c7cd;white-space:nowrap';
      lab.textContent = label;
      const sl = document.createElement('input');
      sl.type = 'range'; sl.min = String(min); sl.max = String(max); sl.step = '1';
      sl.value = String(val);
      sl.style.cssText = 'flex:1;accent-color:#f0b429;cursor:pointer';
      const valEl = document.createElement('span');
      valEl.style.cssText = 'font-size:12px;color:#f0b429;min-width:42px;text-align:right';
      valEl.textContent = `${val}${unit}`;
      sl.addEventListener('pointerdown', () => pushHistory());
      sl.addEventListener('focus', () => { if (!sl._hist) { pushHistory(); sl._hist = true; } });
      sl.addEventListener('blur', () => { sl._hist = false; });
      sl.addEventListener('input', () => {
        apply(Number(sl.value));
        valEl.textContent = `${sl.value}${unit}`;
        requestRender();
      });
      sl.addEventListener('change', () => { requestRender(true); renderProps(); });
      rowEl.append(lab, sl, valEl);
      return rowEl;
    };
    el.appendChild(mkFxSlider('Làm mờ (Blur)', 0, 60, Math.round(L.blur || 0), 'px', (v) => { L.blur = v; }));
    el.appendChild(mkFxSlider('Độ mờ (Opacity)', 0, 100, Math.round((L.opacity == null ? 1 : L.opacity) * 100), '%', (v) => { L.opacity = v / 100; }));
    const grid2 = document.createElement('div');
    grid2.className = 'grid';
    grid2.append(
      numField('Pan X (px)', t.offsetX || 0, upd((v) => { t.offsetX = v; }), 5),
      numField('Pan Y (px)', t.offsetY || 0, upd((v) => { t.offsetY = v; }), 5),
    );
    el.appendChild(grid2);
    const row = document.createElement('div');
    row.className = 'row';
    const reset = document.createElement('button');
    reset.textContent = 'Đặt lại crop';
    reset.onclick = () => { pushHistory(); L.imageTransform = { zoom: 1, offsetX: 0, offsetY: 0, rotation: 0, flipX: false, flipY: false }; requestRender(); renderProps(); };
    const flip = document.createElement('button');
    flip.textContent = 'Lật ngang ảnh';
    flip.onclick = () => { pushHistory(); const tt = L.imageTransform || (L.imageTransform = { zoom: 1, offsetX: 0, offsetY: 0 }); tt.flipX = !tt.flipX; requestRender(); };
    row.append(reset, flip);
    el.appendChild(row);
    const hint = document.createElement('div');
    hint.style.cssText = 'font-size:11px;color:#9a9ca6;margin-top:4px;line-height:1.5';
    hint.textContent = 'Cắt và zoom ảnh làm ngay tại panel này (khung chỉnh vùng cắt ở trên + thanh Zoom). Trên canvas chỉ dời vị trí và xoay khung ảnh.';
    el.appendChild(hint);
    const coordCap = document.createElement('div');
    coordCap.style.cssText = 'font-size:11px;color:#9a9ca6;margin:10px 0 4px';
    coordCap.textContent = 'Vị trí & kích thước khung (cm):';
    el.appendChild(coordCap);
    el.appendChild(grid);
  }

  if (L.kind === 'text') {
    const ta = document.createElement('textarea');
    ta.value = L.text || '';
    ta.onchange = () => { pushHistory(); L.text = ta.value; requestRender(); renderLayerList(); };
    el.appendChild(ta);
    const grid2 = document.createElement('div');
    grid2.className = 'grid';
    grid2.append(
      numField('Cỡ chữ (px)', L.fontSize || 90, upd((v) => { L.fontSize = Math.max(8, v); }), 2),
      numField('Giãn chữ (px)', L.letterSpacing || 0, upd((v) => { L.letterSpacing = v; }), 1),
      numField('Chiều cao dòng', L.lineHeight || 1.2, upd((v) => { L.lineHeight = Math.max(0.8, v); }), 0.05),
      numField('Mờ chữ (%)', Math.round((L.fillOpacity == null ? 1 : L.fillOpacity) * 100), upd((v) => { L.fillOpacity = Math.min(1, Math.max(0, v / 100)); }), 1),
    );
    el.appendChild(grid2);
    const row = document.createElement('div');
    row.className = 'row';
    const color = document.createElement('input');
    color.type = 'color'; color.value = L.fillColor || '#000000';
    color.onchange = () => { pushHistory(); L.fillColor = color.value; requestRender(); };
    const align = document.createElement('select');
    align.innerHTML = '<option value="left">Trái</option><option value="center">Giữa</option><option value="right">Phải</option>';
    align.value = L.textAlign || 'left';
    align.onchange = () => { pushHistory(); L.textAlign = align.value; requestRender(); };
    const upper = document.createElement('button');
    upper.textContent = L.uppercase ? 'Đang VIẾT HOA' : 'Viết hoa';
    upper.onclick = () => { pushHistory(); L.uppercase = !L.uppercase; requestRender(); renderProps(); };
    const bold = document.createElement('button');
    bold.textContent = 'Đậm';
    bold.onclick = () => { pushHistory(); L.fontWeight = (L.fontWeight === 700 || L.fontWeight === 'bold') ? 400 : 700; requestRender(); };
    row.append(color, align, upper, bold);
    el.appendChild(row);
    const fam = document.createElement('input');
    fam.type = 'text'; fam.value = L.fontFamily || ''; fam.placeholder = 'Tên font (vd: Be Vietnam Pro)';
    fam.onchange = () => { pushHistory(); L.fontFamily = fam.value; requestRender(); };
    el.appendChild(fam);
    // Font picker: built-in suggestions + fonts the studio added.
    const fontRow = document.createElement('div');
    fontRow.className = 'row';
    const fsel = document.createElement('select');
    fsel.style.flex = '1';
    const addBtn = document.createElement('button');
    addBtn.textContent = '＋ Thêm phông…';
    addBtn.title = 'Nạp file TTF/OTF vào máy để dùng cho chữ (cài vào thư mục Fonts của hệ điều hành)';
    const fillFontSelect = async () => {
      const res = await window.ptsma.listFonts().catch(() => null);
      const userFonts = Array.isArray(res) ? res : (res && res.added) || [];
      const systemFonts = (!Array.isArray(res) && res && res.system) || [];
      const builtin = ['Be Vietnam Pro', 'Playfair Display', 'EB Garamond', 'Garamond', 'Segoe UI', 'Arial', 'Times New Roman'];
      const addedNames = userFonts.map((f) => f.family);
      const systemNames = systemFonts.map((f) => f.family)
        .filter((n) => !addedNames.includes(n) && !builtin.includes(n));
      const names = [...new Set([...addedNames, ...builtin, ...systemNames])];
      fsel.innerHTML = '<option value="">— Chọn phông có sẵn —</option>'
        + names.map((n) => {
          const tag = userFonts.some((f) => f.family === n) ? ' (đã thêm)' : (systemNames.includes(n) ? ' (font máy)' : '');
          return `<option value="${n.replace(/"/g, '&quot;')}"${n === L.fontFamily ? ' selected' : ''}>${n}${tag}</option>`;
        }).join('');
    };
    fillFontSelect();
    fsel.onchange = () => {
      if (!fsel.value) return;
      pushHistory();
      L.fontFamily = fsel.value;
      fam.value = fsel.value;
      requestRender();
    };
    addBtn.onclick = async () => {
      const res = await window.ptsma.addFonts();
      if (!res) return;
      await fillFontSelect();
      setStatus(`Đã thêm phông: ${res.added.join(', ')}. Phông được cài vào thư mục Fonts của máy — nếu chưa hiện đúng khi xuất, khởi động lại app một lần.`);
    };
    fontRow.append(fsel, addBtn);
    el.appendChild(fontRow);
  }

  if (L.kind === 'shape') {
    const row = document.createElement('div');
    row.className = 'row';
    const color = document.createElement('input');
    color.type = 'color'; color.value = L.fillColor || '#000000';
    color.onchange = () => { pushHistory(); L.fillColor = color.value; requestRender(); };
    row.append(color);
    el.appendChild(row);
  }
  if (L.kind === 'image') {
    const a = assetOf(L);
    const info = document.createElement('div');
    info.innerHTML = `<b>Plate trang trí</b> (từ template PSD): ${a ? a.fileName : ''}<br>Đây là lớp họa tiết cố định của thiết kế; di chuyển/resize được như layer thường.`;
    el.appendChild(info);
  }
}

// ---------------- add layers ----------------
$('btn-add-text').onclick = () => {
  if (!project) return;
  pushHistory();
  const F = spreadFull();
  const L = {
    id: uid(), kind: 'text', name: 'Chữ', x: F.width * 0.3, y: F.height * 0.42, width: F.width * 0.4, height: F.height * 0.12,
    rotation: 0, opacity: 1, visible: true, text: 'Nhập chữ', fontFamily: 'Be Vietnam Pro', fontSize: Math.round(F.width * 0.016),
    fontWeight: 400, fontStyle: 'normal', fillColor: '#222222', fillOpacity: 1, letterSpacing: 0, lineHeight: 1.2, textAlign: 'center', uppercase: false,
  };
  spread().layers.push(L);
  selectedId = L.id;
  renderLayerList(); renderProps(); requestRender();
};
$('btn-add-rect').onclick = () => {
  if (!project) return;
  pushHistory();
  const F = spreadFull();
  const L = { id: uid(), kind: 'shape', name: 'Hình nền', x: F.width * 0.35, y: F.height * 0.3, width: F.width * 0.3, height: F.height * 0.4, rotation: 0, opacity: 1, visible: true, fillColor: '#d9c8a9' };
  spread().layers.push(L);
  selectedId = L.id;
  renderLayerList(); renderProps(); requestRender();
};
function openTextEditor(L, node) {
  const ta = $('text-editor');
  const f = frameToScreen();
  ta.style.display = 'block';
  ta.style.left = (wrap.offsetLeft + view.offX + L.x * f) + 'px';
  ta.style.top = (view.offY + L.y * f) + 'px';
  ta.style.width = Math.max(180, L.width * f) + 'px';
  ta.value = L.text || '';
  ta.focus();
  const done = () => {
    ta.style.display = 'none';
    if (ta.value !== L.text) { pushHistory(); L.text = ta.value; requestRender(); renderLayerList(); renderProps(); }
    ta.onblur = null;
  };
  ta.onblur = done;
  ta.onkeydown = (e) => { if (e.key === 'Escape') done(); e.stopPropagation(); };
}

// ---------------- photos panel ----------------
$('tab-photos').onclick = () => switchTab('photos');
$('tab-typos').onclick = () => switchTab('typos');
function switchTab(which) {
  for (const name of ['photos', 'typos']) {
    $('tab-' + name).classList.toggle('active', which === name);
    $('page-' + name).style.display = which === name ? 'block' : 'none';
  }
  if (which === 'typos') refreshTypos();
}

// ---------------- typo library ----------------
let typos = [];
async function refreshTypos() {
  typos = await window.ptsma.listTypos();
  // Group filter options follow the groups actually present.
  const fsel = $('typo-group-filter');
  const curFilter = fsel.value || 'all';
  const presentGroups = [...new Set(typos.map((t) => t.group).filter(Boolean))];
  fsel.innerHTML = '<option value="all">Tất cả nhóm typo</option>'
    + presentGroups.map((g) => `<option value="${g.replace(/"/g, '&quot;')}">Nhóm: ${g}</option>`).join('')
    + (typos.some((t) => !t.group) ? '<option value="__none__">Chưa nhóm</option>' : '');
  fsel.value = [...fsel.options].some((o) => o.value === curFilter) ? curFilter : 'all';
  const shown = typos.filter((t) => fsel.value === 'all' ? true : fsel.value === '__none__' ? !t.group : t.group === fsel.value);
  const el = $('typo-grid');
  el.innerHTML = '';
  if (!typos.length) { el.innerHTML = '<div class="empty">Chưa có typo nào. Bấm “＋ Thêm typo” để nạp các file PNG trong suốt của studio.</div>'; return; }
  if (!shown.length) { el.innerHTML = '<div class="empty">Không có typo nào trong nhóm đang lọc.</div>'; return; }
  const grid = document.createElement('div');
  grid.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:7px';
  for (const ty of shown) {
    const d = document.createElement('div');
    d.style.cssText = 'position:relative;background:repeating-conic-gradient(#33343c 0% 25%, #26272e 0% 50%) 0 0/14px 14px;border-radius:7px;padding:5px;cursor:pointer';
    d.title = `${ty.name} — bấm để chèn vào spread`;
    const img = document.createElement('img');
    img.src = ty.thumb || '';
    img.style.cssText = 'width:100%;height:64px;object-fit:contain;display:block;pointer-events:none';
    const nm = document.createElement('div');
    nm.style.cssText = 'font-size:10.5px;color:#d7d8de;text-align:center;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none';
    nm.textContent = ty.name;
    const del = document.createElement('button');
    del.textContent = '✕';
    del.title = 'Xoá typo khỏi thư viện';
    del.style.cssText = 'position:absolute;top:2px;right:2px;padding:1px 6px;font-size:10px';
    del.onclick = async (e) => { e.stopPropagation(); if (confirm(`Xoá typo “${ty.name}” khỏi thư viện?`)) { typos = await window.ptsma.deleteTypo(ty.id); refreshTypos(); } };
    d.append(img, nm, del);
    d.onclick = () => insertTypo(ty);
    grid.appendChild(d);
  }
  el.appendChild(grid);
}
function insertTypo(ty) {
  if (!project) { setStatus('Hãy tạo hoặc mở một project trước khi chèn typo.'); return; }
  pushHistory();
  const a = { id: uid(), fileName: ty.name + '.png', sourcePath: ty.path, width: ty.width, height: ty.height };
  project.assets.push(a);
  const F = spreadFull();
  const w = F.width * 0.34;
  const h = w * (ty.height / ty.width);
  const L = {
    id: uid(), kind: 'image', name: ty.name, assetId: a.id,
    x: (F.width - w) / 2, y: (F.height - h) / 2, width: w, height: h,
    rotation: 0, opacity: 1, visible: true,
  };
  spread().layers.push(L);
  selectedId = L.id;
  renderLayerList(); renderProps(); requestRender(true);
  setStatus(`Đã chèn typo “${ty.name}” vào spread — kéo để dời, dùng tay nắm để scale.`);
}
$('typo-group-filter').onchange = () => refreshTypos();
async function afterTypoAdd(res) {
  if (!res) return;
  typos = res.list;
  refreshTypos();
  setStatus(`Thư viện typo: ${typos.length} mục (vừa thêm ${res.added.length}).`);
  if (res.added.length) {
    openGroupPicker(res.added.length, 'typo', async (g) => {
      if (g) { typos = await window.ptsma.setTypoGroup(res.added, g); refreshTypos(); }
    });
  }
}
$('btn-typos-add').onclick = async () => afterTypoAdd(await window.ptsma.addTypos());
$('btn-typos-folder').onclick = async () => afterTypoAdd(await window.ptsma.addTypoFolder());
$('btn-photos').onclick = async () => {
  const dir = await window.ptsma.choosePhotosDir();
  if (!dir) return;
  photosDir = dir;
  $('photos-dir').textContent = dir;
  await scanPhotos();
  switchTab('photos');
};
async function scanPhotos() {
  setStatus('Đang đọc thư mục ảnh…');
  photos = await window.ptsma.scanPhotos(photosDir);
  renderPhotoGrid();
  setStatus(`Đã nạp ${photos.length} ảnh từ thư mục.`);
}
$('photo-filter').onchange = renderPhotoGrid;
function renderPhotoGrid() {
  const grid = $('photo-grid');
  grid.innerHTML = '';
  const filter = $('photo-filter').value;
  const list = photos.filter((p) => filter === 'all' || p.orientation === filter);
  if (!list.length) { grid.innerHTML = '<div class="empty">Không có ảnh phù hợp.</div>'; return; }
  for (const p of list) {
    const cell = document.createElement('div');
    cell.className = 'photo-cell';
    cell.draggable = true;
    cell.innerHTML = `<img src="${p.thumb}"><span class="badge">${orientationLabel(p.orientation)}</span><div class="pn">${p.name}</div>`;
    cell.onclick = () => placePhoto(p, null);
    cell.ondragstart = (e) => { e.dataTransfer.setData('text/ptsma-photo', p.file); };
    grid.appendChild(cell);
  }
}
function warnIfMismatch(L, photo) {
  const ci = cropInfo(L, photo.width, photo.height);
  if (ci.mismatch) {
    setStatus(`Lưu ý: ảnh ${orientationLabel(photo.orientation).toLowerCase()} vào khung ${orientationLabel(classify(L.width, L.height)).toLowerCase()} sẽ bị cắt khoảng ${ci.cropPct}%. Vẫn đặt được — xem cảnh báo ở panel thuộc tính.`);
  }
}
// Smart focus (faces/people): fetched from main (attention-based,
// cached per file) and stored on the photo layer as focusX/focusY
// fractions; the engine + ghost + crop editor then keep the focus
// point in frame instead of blindly centre-cropping.
async function fetchFocus(photo) {
  if (!photo) return null;
  if (photo.focus) return photo.focus;
  try {
    const res = await window.ptsma.photoFocus([photo.file]);
    if (res && res[photo.file]) { photo.focus = res[photo.file]; return photo.focus; }
  } catch { /* focus is best-effort */ }
  return null;
}
function applyFocusWhenReady(L, photo) {
  L.focusX = undefined; L.focusY = undefined;
  fetchFocus(photo).then((fc) => {
    if (!fc) return;
    L.focusX = fc.fx; L.focusY = fc.fy;
    if (project && layerById(L.id) === L) requestRender();
  });
}
// Batch variant for generated spreads (Auto Design, template fills):
// one IPC round-trip for every placed photo that lacks a focus point.
async function applyFocusToLayers(layers) {
  const targets = (layers || []).filter((l) => l.kind === 'photo' && l.assetId && l.focusX == null);
  if (!targets.length) return;
  const files = [...new Set(targets.map((l) => { const a = assetOf(l); return a && a.sourcePath; }).filter(Boolean))];
  if (!files.length) return;
  let res = null;
  try { res = await window.ptsma.photoFocus(files); } catch { return; }
  if (!res) return;
  let changed = false;
  for (const l of targets) {
    const a = assetOf(l);
    const fc = a && res[a.sourcePath];
    if (!fc) continue;
    l.focusX = fc.fx; l.focusY = fc.fy; changed = true;
    const p = photos.find((pp) => pp.file === a.sourcePath);
    if (p) p.focus = fc;
  }
  if (changed && project) requestRender(true);
}

function assignPhoto(L, photo) {
  pushHistory();
  const a = ensureAsset(photo);
  L.assetId = a.id;
  L.imageTransform = { zoom: 1, offsetX: 0, offsetY: 0, rotation: 0, flipX: false, flipY: false };
  applyFocusWhenReady(L, photo);
  warnIfMismatch(L, photo);
  selectedId = L.id;
  renderLayerList(); renderProps(); requestRender();
}
function placePhoto(photo, atPx) {
  if (!project) { setStatus('Hãy mở hoặc tạo một project trước.'); return; }
  const sel = selectedId ? layerById(selectedId) : null;
  if (sel && sel.kind === 'photo' && !atPx) { assignPhoto(sel, photo); return; }
  const F = spreadFull();
  let w = photo.orientation === 'portrait' ? F.width * 0.30 : photo.orientation === 'square' ? F.width * 0.34 : F.width * 0.46;
  let h = w * (photo.height / photo.width);
  if (h > F.height * 0.92) { h = F.height * 0.92; w = h * (photo.width / photo.height); }
  const cx = atPx ? atPx.x : F.width / 2, cy = atPx ? atPx.y : F.height / 2;
  pushHistory();
  const a = ensureAsset(photo);
  const L = {
    id: uid(), kind: 'photo', name: photo.name, assetId: a.id,
    x: Math.min(Math.max(0, cx - w / 2), F.width - w), y: Math.min(Math.max(0, cy - h / 2), F.height - h),
    width: w, height: h, rotation: 0, opacity: 1, visible: true,
    imageTransform: { zoom: 1, offsetX: 0, offsetY: 0, rotation: 0, flipX: false, flipY: false },
  };
  spread().layers.push(L);
  applyFocusWhenReady(L, photo);
  selectedId = L.id;
  renderLayerList(); renderProps(); requestRender();
  setStatus(`Đã thêm ảnh ${photo.name} vào spread.`);
}
// drag & drop photos onto the canvas
wrap.addEventListener('dragover', (e) => e.preventDefault());
wrap.addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer.getData('text/ptsma-photo');
  const photo = photos.find((p) => p.file === file);
  if (!photo || !project) return;
  const rect = wrap.getBoundingClientRect();
  const px = { x: (e.clientX - rect.left - view.offX) / frameToScreen(), y: (e.clientY - rect.top - view.offY) / frameToScreen() };
  const F = spreadFull();
  if (px.x < 0 || px.y < 0 || px.x > F.width || px.y > F.height) { placePhoto(photo, null); return; }
  const hit = [...spread().layers].reverse().find((l) => l.kind === 'photo' && px.x >= l.x && px.x <= l.x + l.width && px.y >= l.y && px.y <= l.y + l.height);
  if (hit) assignPhoto(hit, photo);
  else placePhoto(photo, px);
});

// ---------------- templates: favorites & groups ----------------
// Kept in localStorage, keyed by the template entry id from main.
const tplStore = {
  read(key, fallback) { try { const v = JSON.parse(localStorage.getItem(key)); return v == null ? fallback : v; } catch { return fallback; } },
  write(key, v) { localStorage.setItem(key, JSON.stringify(v)); },
  favs() { return tplStore.read('ptsma.favs', []); },
  setFav(id, on) {
    const f = tplStore.favs().filter((x) => x !== id);
    if (on) f.push(id);
    tplStore.write('ptsma.favs', f);
  },
  groups() { return tplStore.read('ptsma.tplGroups', {}); },
  setGroup(id, group) {
    const g = tplStore.groups();
    if (group) g[id] = group; else delete g[id];
    tplStore.write('ptsma.tplGroups', g);
  },
  groupNames() { return tplStore.read('ptsma.groupNames', ['Wedding', 'Kỷ yếu', 'PSC']); },
  addGroupName(name) {
    const names = tplStore.groupNames();
    if (!names.includes(name)) { names.push(name); tplStore.write('ptsma.groupNames', names); }
    return names;
  },
};
function templateMeta(t) {
  const tpl = t.template || {};
  const src = t.source === 'builtin' ? 'có sẵn' : t.source === 'psd' ? 'từ PSD' : 'của studio';
  const parts = [src];
  if (Array.isArray(tpl.items)) {
    const slots = tpl.items.filter((i) => i.type === 'slot').length;
    parts.push(`${slots} khe ảnh`);
    if (tpl.album) parts.push(`khổ trang ${tpl.album.pageWidth}×${tpl.album.pageHeight} cm`);
  } else if (Array.isArray(tpl.layers)) {
    parts.push(`${tpl.layers.filter((l) => l.kind === 'photo').length} khung ảnh`);
  }
  return parts.join(' · ');
}

// ---------------- templates ----------------
// Size filter chips (Tất cả / 30×30 / 25×35) for the template and
// cover pickers: templates carrying an album size are matched against
// the chip; size-less layouts adapt to any album and always show.
// The default chip follows the open project's album size.
function sizeKeyOf(w, h) {
  if (!w || !h) return null;
  const a = Math.round(Math.min(w, h)), b = Math.round(Math.max(w, h));
  if (a === 30 && b === 30) return '30x30';
  if (a === 25 && b === 35) return '25x35';
  return 'other';
}
function projectSizeKey() {
  if (!project || !project.album) return null;
  const k = sizeKeyOf(project.album.pageWidth, project.album.pageHeight);
  return k === '30x30' || k === '25x35' ? k : null;
}
function renderSizeChips(el, current, onPick) {
  if (!el) return;
  el.innerHTML = '';
  const lab = document.createElement('span');
  lab.textContent = 'Khổ:';
  lab.style.cssText = 'font-size:12.5px;color:#9a9ca6;align-self:center';
  el.appendChild(lab);
  for (const [key, label] of [['all', 'Tất cả'], ['30x30', '30×30'], ['25x35', '25×35']]) {
    const b = document.createElement('button');
    b.textContent = label;
    b.className = 'size-chip' + (current === key ? ' active' : '');
    b.onclick = () => onPick(key);
    el.appendChild(b);
  }
}
function templateSizeKey(t) {
  const alb = (t && t.template && t.template.album) || null;
  return alb ? sizeKeyOf(alb.pageWidth, alb.pageHeight) : null;
}
let tplSizeFilter = null;
async function refreshTemplates() {
  templates = await window.ptsma.listTemplates();
  if (tplSizeFilter === null) tplSizeFilter = projectSizeKey() || 'all';
  renderSizeChips($('tpl-size-filter'), tplSizeFilter, (k) => { tplSizeFilter = k; refreshTemplates(); });
  const el = $('tpl-list');
  el.innerHTML = '';
  if (!templates.length) { el.innerHTML = '<div class="empty">Chưa có template nào.</div>'; return; }
  const shown = templates.filter((t) => tplSizeFilter === 'all' || !templateSizeKey(t) || templateSizeKey(t) === tplSizeFilter);
  if (!shown.length) { el.innerHTML = '<div class="empty">Không có template nào ở khổ này — chọn “Tất cả” để xem hết.</div>'; return; }
  const favs = tplStore.favs();
  const groups = tplStore.groups();
  for (const t of shown) {
    // Square tile with a real visual preview (artwork for PSD
    // templates, orientation-coloured schematic for layouts).
    const d = document.createElement('div');
    d.className = 'tpl-card';
    const thumb = document.createElement('div');
    thumb.className = 'tpl-thumb';
    const img = document.createElement('img');
    img.alt = t.name;
    thumb.appendChild(img);
    window.ptsma.templateThumb(t).then((url) => { if (url) img.src = url; }).catch(() => {});
    const nm = document.createElement('div');
    nm.className = 'tpl-name';
    nm.textContent = t.name;
    nm.title = t.name;
    const meta = document.createElement('div');
    meta.className = 'tpl-meta';
    meta.textContent = templateMeta(t);
    const star = document.createElement('button');
    const isFav = favs.includes(t.id);
    star.textContent = isFav ? '★' : '☆';
    star.title = 'Gắn sao yêu thích — Auto Design có chế độ chỉ dùng mẫu yêu thích';
    star.style.cssText = `color:${isFav ? '#f0b429' : '#9a9ca6'};font-size:15px;padding:2px 6px`;
    star.onclick = () => { tplStore.setFav(t.id, !tplStore.favs().includes(t.id)); refreshTemplates(); };
    const gsel = document.createElement('select');
    gsel.title = 'Nhóm template';
    const curGroup = groups[t.id] || '';
    gsel.innerHTML = `<option value="">— Chưa nhóm —</option>`
      + tplStore.groupNames().map((g) => `<option value="${g.replace(/"/g, '&quot;')}"${g === curGroup ? ' selected' : ''}>${g}</option>`).join('')
      + '<option value="__new__">＋ Nhóm mới…</option>';
    gsel.value = curGroup;
    gsel.onchange = () => {
      let g = gsel.value;
      if (g === '__new__') {
        g = (prompt('Tên nhóm mới (vd: Wedding, Kỷ yếu, PSC, Gia đình…):') || '').trim();
        if (g) tplStore.addGroupName(g);
      }
      tplStore.setGroup(t.id, g || null);
      refreshTemplates();
    };
    const b = document.createElement('button');
    b.className = 'apply';
    b.textContent = 'Áp vào spread này';
    b.onclick = () => { applyTemplate(t); $('modal-templates').classList.remove('open'); };
    const controls = document.createElement('div');
    controls.className = 'tpl-ctrl';
    controls.append(star, b);
    if (t.source === 'user') {
      const del = document.createElement('button');
      del.textContent = '✕';
      del.title = 'Xoá template này khỏi thư viện';
      del.style.cssText = 'color:#e07a7a;padding:2px 7px';
      del.onclick = async () => {
        if (!confirm(`Xoá template “${t.name}” khỏi thư viện?`)) return;
        await window.ptsma.deleteTemplate({ dir: t.dir || null, file: t.file || null });
        refreshTemplates();
      };
      controls.append(del);
    }
    d.append(thumb, nm, meta, controls, gsel);
    el.appendChild(d);
  }
}
$('btn-templates').onclick = async () => { await refreshTemplates(); refreshSamplesInfo(); $('modal-templates').classList.add('open'); };

// ---------- Default preview photos (user-uploadable) ----------
// The template picker's previews are filled with sample photos. The
// studio can replace the bundled set with their own photos; main
// classifies uploads by aspect and the thumb cache key follows the
// active set, so previews regenerate automatically.
async function refreshSamplesInfo() {
  const info = await window.ptsma.previewSamplesInfo();
  $('samples-info').textContent = info.usingUser
    ? `Ảnh mẫu xem trước: đang dùng ${info.count} ảnh của bạn`
    : 'Ảnh mẫu xem trước: đang dùng ảnh mẫu sẵn trong app';
  $('btn-samples-clear').style.display = info.usingUser ? '' : 'none';
}
$('btn-samples-add').onclick = async () => {
  const info = await window.ptsma.addPreviewSamples();
  if (info.usingUser) setStatus(`Đã thêm ảnh mẫu của bạn — tổng ${info.count} ảnh. Ảnh xem trước sẽ tự tạo lại.`);
  refreshSamplesInfo();
  refreshTemplates();
};
$('btn-samples-clear').onclick = async () => {
  await window.ptsma.clearPreviewSamples();
  setStatus('Đã quay lại dùng bộ ảnh mẫu sẵn trong app.');
  refreshSamplesInfo();
  refreshTemplates();
};

// ---------- Tạo bìa (album covers) ----------
// Cover templates are single-page PSDs kept in their own library.
// Flow: pick a cover from a preview grid (like templates) -> assign
// exactly as many photos as the cover has PHOTO_ slots, taken from
// the Photos panel -> export the front (PSD design + photos) and the
// back (blank page + studio logo centred) as print JPGs.
let coverSel = null;
let coverAssign = [];
let coverActiveSlot = 0;
let coverPreviewTimer = null;

function coverSlotCount(entry) {
  return ((entry.template && entry.template.items) || []).filter((i) => i.type === 'slot').length;
}
function coverMeta(entry) {
  const c = (entry.template && entry.template.cover) || {};
  const size = c.widthCm ? `${c.widthCm}×${c.heightCm} cm` : '';
  return [size, `${coverSlotCount(entry)} ảnh`].filter(Boolean).join(' · ');
}

$('btn-cover').onclick = async () => {
  $('modal-cover').classList.add('open');
  showCoverList();
};

// ---------- Licensing UI (Direction A) ----------
// The header badge mirrors the licence state computed in main.
// Locked machines stay view-only: exports are refused in main, and
// the export button is disabled here as the visible signal.
let licenseInfo = null;
function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('vi-VN');
}
function updateLicenseUI(st) {
  licenseInfo = st;
  const badge = $('license-badge');
  if (!st.configured) {
    badge.textContent = 'Quyền: Chủ sở hữu';
  } else if (st.state === 'licensed') {
    badge.textContent = 'Quyền: Đã cấp phép ✓';
  } else if (st.state === 'grace') {
    badge.textContent = 'Quyền: Đã cấp phép (ngoại tuyến)';
  } else if (st.state === 'trial') {
    const days = st.trialEndsAt ? Math.max(0, Math.ceil((new Date(st.trialEndsAt).getTime() - Date.now()) / 86400000)) : 0;
    badge.textContent = `Quyền: Dùng thử (còn ${days} ngày)`;
  } else {
    badge.textContent = 'Quyền: Đã bị khoá 🔒';
  }
  badge.style.color = st.locked ? '#ff9d8a' : '';
  $('btn-export').disabled = !!st.locked;
  $('lic-code').textContent = st.machineCode;
  const lines = [
    `<b>Máy:</b> ${st.machineName || ''}`,
    `<b>Trạng thái:</b> ${st.detail || ''}`,
  ];
  if (st.expiresAt) lines.push(`<b>Hạn dùng:</b> ${fmtDate(st.expiresAt)}`);
  if (st.trialEndsAt && st.state === 'trial') lines.push(`<b>Hết dùng thử:</b> ${fmtDate(st.trialEndsAt)}`);
  if (st.graceEndsAt && st.state === 'grace') lines.push(`<b>Ân hạn ngoại tuyến đến:</b> ${fmtDate(st.graceEndsAt)}`);
  if (st.lastCheckedAt) lines.push(`<b>Kiểm tra gần nhất:</b> ${new Date(st.lastCheckedAt).toLocaleString('vi-VN')}`);
  if (!st.configured) lines.push('Bản này đang chạy ở chế độ chủ sở hữu: chưa gắn danh sách cấp phép nên không khoá máy nào.');
  $('lic-detail').innerHTML = lines.join('<br>');
}
async function refreshLicenseUI(recheck) {
  const st = recheck ? await window.ptsma.licenseRecheck() : await window.ptsma.licenseState();
  updateLicenseUI(st);
  return st;
}
$('license-badge').onclick = async () => {
  await refreshLicenseUI(false);
  $('modal-license').classList.add('open');
};
$('lic-close').onclick = () => $('modal-license').classList.remove('open');
$('lic-recheck').onclick = async () => {
  $('lic-recheck').disabled = true;
  try { await refreshLicenseUI(true); } finally { $('lic-recheck').disabled = false; }
};
$('lic-copy').onclick = async () => {
  if (licenseInfo) {
    try { await navigator.clipboard.writeText(licenseInfo.machineCode); setStatus('Đã sao chép mã máy.'); } catch { /* clipboard unavailable */ }
  }
};
refreshLicenseUI(false).then(() => setTimeout(() => refreshLicenseUI(true).catch(() => {}), 3000)).catch(() => {});

// ---------- Cập nhật thư viện từ Google Drive ----------
// One shared Drive folder with PSD / BIA / TYPO subfolders. Sync
// downloads only files that are new and imports them (PSD ->
// templates, BIA -> covers, TYPO -> typos); existing items are
// skipped, never overwritten.
let syncRunning = false;
window.ptsma.onSyncProgress((line) => {
  const log = $('sync-log');
  if (log.dataset.fresh !== '1') { log.textContent = ''; log.dataset.fresh = '1'; }
  log.textContent += `${line}\n`;
  log.scrollTop = log.scrollHeight;
});
// Once a Drive link is saved it is stored encrypted in main and
// never shown again: the UI only knows whether one is configured.
let syncConfigured = false;
function applySyncUI() {
  $('sync-link-block').style.display = syncConfigured ? 'none' : '';
  $('sync-save').style.display = syncConfigured ? 'none' : '';
  $('sync-configured').style.display = syncConfigured ? '' : 'none';
  $('sync-change').style.display = syncConfigured ? '' : 'none';
}
$('btn-sync').onclick = async () => {
  const s = await window.ptsma.getSyncSettings();
  syncConfigured = !!s.configured;
  $('sync-url').value = '';
  applySyncUI();
  $('modal-sync').classList.add('open');
};
$('sync-close').onclick = () => $('modal-sync').classList.remove('open');
$('sync-change').onclick = () => {
  syncConfigured = false;
  $('sync-url').value = '';
  applySyncUI();
  $('sync-url').focus();
};
$('sync-save').onclick = async () => {
  const res = await window.ptsma.setSyncFolder($('sync-url').value);
  if (!res.ok) { alert(res.error); return; }
  syncConfigured = true;
  $('sync-url').value = '';
  applySyncUI();
  setStatus('Đã lưu và mã hoá liên kết thư mục Drive.');
  $('sync-log').dataset.fresh = '';
  $('sync-log').textContent = 'Đã lưu liên kết (đã mã hoá và ẩn). Bấm “Cập nhật ngay” để tải các file mới.';
};
$('sync-run').onclick = async () => {
  if (syncRunning) return;
  if (!syncConfigured) {
    // Save the freshly pasted link first; without one there is
    // nothing to sync from.
    if (!$('sync-url').value.trim()) { alert('Hãy dán liên kết thư mục Drive tổng trước.'); return; }
    const res = await window.ptsma.setSyncFolder($('sync-url').value);
    if (!res.ok) { alert(res.error); return; }
    syncConfigured = true;
    $('sync-url').value = '';
    applySyncUI();
  }
  syncRunning = true;
  $('sync-run').disabled = true;
  $('sync-log').dataset.fresh = '';
  $('sync-log').textContent = 'Đang bắt đầu…\n';
  try {
    const res = await window.ptsma.runSync();
    const log = $('sync-log');
    if (res && res.error) {
      log.textContent += `\nKhông cập nhật được: ${res.error}\n`;
    } else if (res) {
      log.textContent += `\nXong. Tổng: ${res.psd.added + res.bia.added + res.typo.added} mục mới.${res.errors && res.errors.length ? ` Có ${res.errors.length} lỗi (xem chi tiết ở trên).` : ''}\n`;
      setStatus(`Cập nhật Drive xong: +${res.psd.added} template, +${res.bia.added} bìa, +${res.typo.added} typo.`);
      refreshTypos();
    }
  } finally {
    syncRunning = false;
    $('sync-run').disabled = false;
  }
};
$('cover-close').onclick = () => $('modal-cover').classList.remove('open');
$('cover-close2').onclick = () => $('modal-cover').classList.remove('open');
$('cover-back').onclick = () => showCoverList();

async function refreshLogoInfo() {
  const info = await window.ptsma.logoInfo();
  $('logo-info').innerHTML = info.has
    ? `<img id="logo-thumb" src="${info.dataUrl}" title="Logo bìa sau">`
    : '<span style="font-size:12px;color:#9a9ca6">Chưa có logo cho bìa sau</span>';
}
$('btn-logo').onclick = async () => {
  await window.ptsma.setLogo();
  refreshLogoInfo();
  setStatus('Đã lưu logo studio — bìa sau sẽ in logo ở chính giữa trang.');
};

async function showCoverList() {
  $('cover-list-view').style.display = '';
  $('cover-assign-view').style.display = 'none';
  refreshLogoInfo();
  window.ptsma.getCoverSettings().then((st) => {
    $('logo-scale').value = st.logoScalePct;
    $('logo-scale-val').textContent = `${st.logoScalePct}%`;
  }).catch(() => {});
  const covers = await window.ptsma.listCovers();
  if (coverSizeFilter === null) coverSizeFilter = projectSizeKey() || 'all';
  renderSizeChips($('cover-size-filter'), coverSizeFilter, (k) => { coverSizeFilter = k; showCoverList(); });
  const list = $('cover-list');
  list.innerHTML = '';
  if (!covers.length) {
    list.innerHTML = '<div class="empty">Chưa có mẫu bìa nào. Bấm “＋ Nhập PSD bìa…” để nhập PSD bìa 1 trang của studio (30×30, 25×35…).</div>';
    return;
  }
  const shownCovers = covers.filter((entry) => {
    if (coverSizeFilter === 'all') return true;
    const c = (entry.template && entry.template.cover) || {};
    const k = sizeKeyOf(c.widthCm, c.heightCm);
    return !k || k === coverSizeFilter;
  });
  if (!shownCovers.length) {
    list.innerHTML = '<div class="empty">Không có mẫu bìa nào ở khổ này — chọn “Tất cả” để xem hết.</div>';
    return;
  }
  for (const entry of shownCovers) {
    const card = document.createElement('div');
    card.className = 'tpl-card';
    card.innerHTML = `
      <div class="tpl-thumb"><span style="color:#8b8d97;font-size:12px">Đang tạo xem trước…</span></div>
      <div class="tpl-name" title="${entry.name}">${entry.name}</div>
      <div class="tpl-meta">mẫu bìa · ${coverMeta(entry)}</div>
      <div class="tpl-ctrl">
        <button class="apply primary">Chọn mẫu này</button>
        <button class="del" title="Xoá mẫu bìa này">✕</button>
      </div>`;
    const thumbEl = card.querySelector('.tpl-thumb');
    window.ptsma.templateThumb(entry).then((url) => {
      if (url) thumbEl.innerHTML = `<img src="${url}">`;
    }).catch(() => {});
    card.querySelector('.apply').onclick = () => chooseCover(entry);
    card.querySelector('.del').onclick = async () => {
      if (!confirm(`Xoá mẫu bìa “${entry.name}”?`)) return;
      await window.ptsma.deleteCover(entry);
      showCoverList();
    };
    list.appendChild(card);
  }
}

$('cover-import').onclick = async () => {
  const entry = await window.ptsma.importCoverPsd();
  if (!entry) return;
  setStatus(`Đã nhập mẫu bìa “${entry.name}” (${coverMeta(entry)}).${fontNote([entry])}`);
  showCoverList();
};
$('cover-import-folder').onclick = async () => {
  const res = await window.ptsma.importCoverFolder();
  if (!res) return;
  if (res.errors && res.errors.length) alert(`Nhập được ${res.entries.length}/${res.total} PSD bìa. Lỗi:\n${res.errors.join('\n')}`);
  else setStatus(`Đã nhập ${res.entries.length} mẫu bìa.${fontNote(res.entries)}`);
  showCoverList();
};

function chooseCover(entry) {
  coverSel = entry;
  coverAssign = Array(coverSlotCount(entry)).fill(null);
  coverActiveSlot = 0;
  $('cover-list-view').style.display = 'none';
  $('cover-assign-view').style.display = '';
  $('cover-sel-name').textContent = entry.name;
  $('cover-sel-meta').textContent = coverMeta(entry);
  $('cover-note').textContent = '';
  renderCoverAssign();
}

function renderCoverAssign() {
  const slotsEl = $('cover-slots');
  slotsEl.innerHTML = '';
  coverAssign.forEach((p, i) => {
    const d = document.createElement('div');
    d.className = 'cover-slot' + (i === coverActiveSlot ? ' active' : '');
    d.innerHTML = p
      ? `<img src="${p.thumb}"><span>Ảnh ${i + 1} — ${p.name} ✕</span>`
      : `<div class="slot-empty">＋</div><span>Khe ảnh ${i + 1}</span>`;
    d.onclick = () => {
      if (coverAssign[i] && coverActiveSlot === i) { coverAssign[i] = null; }
      coverActiveSlot = i;
      renderCoverAssign();
    };
    slotsEl.appendChild(d);
  });
  const grid = $('cover-photos');
  grid.innerHTML = '';
  if (!photos.length) {
    grid.innerHTML = '<div class="empty">Panel Ảnh đang trống — hãy bấm “Chọn thư mục ảnh…” ở panel Ảnh bên trái trước, rồi quay lại đây.</div>';
  } else {
    for (const p of photos) {
      const cell = document.createElement('div');
      cell.className = 'photo-cell';
      cell.innerHTML = `<img src="${p.thumb}"><span class="badge">${orientationLabel(p.orientation)}</span><div class="pn">${p.name}</div>`;
      cell.onclick = () => {
        coverAssign[coverActiveSlot] = p;
        const next = coverAssign.findIndex((x) => !x);
        if (next >= 0) coverActiveSlot = next;
        renderCoverAssign();
      };
      grid.appendChild(cell);
    }
  }
  scheduleCoverPreview();
}

function scheduleCoverPreview() {
  if (coverPreviewTimer) clearTimeout(coverPreviewTimer);
  coverPreviewTimer = setTimeout(renderCoverPreview, 350);
}
async function renderCoverPreview() {
  if (!coverSel) return;
  const paths = coverAssign.map((p) => (p ? p.file : null));
  const res = await window.ptsma.coverPreview(coverSel.id, paths);
  if (!res) { $('cover-preview').innerHTML = ''; return; }
  $('cover-preview').innerHTML = `
    <figure><img src="${res.front}"><figcaption>Bìa trước</figcaption></figure>
    <figure><img src="${res.back}"><figcaption>Bìa sau${res.hasLogo ? '' : ' (chưa đặt logo)'}</figcaption></figure>`;
}

$('cover-export').onclick = async () => {
  if (!coverSel) return;
  const missing = coverAssign.filter((p) => !p).length;
  if (missing && !confirm(`Còn ${missing} khe ảnh chưa gán. Xuất bìa với khe trống?`)) return;
  $('cover-note').textContent = 'Đang dựng bìa…';
  const res = await window.ptsma.exportCover(coverSel.id, coverAssign.map((p) => (p ? p.file : null)));
  if (!res) { $('cover-note').textContent = ''; return; }
  $('cover-note').textContent = `Đã xuất bìa vào ${res.outDir}: ${res.files.map((f) => f.split(/[\\/]/).pop()).join(' + ')}${res.hasLogo ? '' : ' (bìa sau chưa có logo — hãy đặt logo studio)'}.`;
  setStatus('Đã xuất bìa trước + bìa sau.');
};

// Logo size: one setting, kept by main until changed. The slider
// writes it on release; preview and exports read the stored value.
$('logo-scale').addEventListener('input', () => {
  $('logo-scale-val').textContent = `${$('logo-scale').value}%`;
});
$('logo-scale').addEventListener('change', async () => {
  const st = await window.ptsma.setLogoScale(Number($('logo-scale').value));
  $('logo-scale-val').textContent = `${st.logoScalePct}%`;
  if (coverSel) scheduleCoverPreview();
});

// Build the front-cover layers mapped into the RIGHT page of a
// spread (the PSD canvas is contain-fitted into that page, never
// distorted), with the assigned photos in its PHOTO_ slots.
function coverFrontLayers(entry) {
  const tpl = entry.template;
  const F = spreadFull();
  const pageW = F.width / 2, pageH = F.height;
  const cw = tpl.canvas ? tpl.canvas.width : pageW;
  const ch = tpl.canvas ? tpl.canvas.height : pageH;
  const s = Math.min(pageW / cw, pageH / ch);
  const ox = pageW + (pageW - cw * s) / 2, oy = (pageH - ch * s) / 2;
  const layers = [];
  let ord = 0;
  for (const item of tpl.items) {
    if (item.type === 'plate') {
      const a = { id: uid(), fileName: item.file, sourcePath: `${entry.dir}/${item.file}` };
      project.assets.push(a);
      layers.push({ id: uid(), kind: 'image', assetId: a.id, x: ox, y: oy, width: cw * s, height: ch * s, rotation: 0, opacity: 1, visible: true });
    } else if (item.type === 'slot') {
      const photo = coverAssign[ord++] || null;
      const L = {
        id: uid(), kind: 'photo', assetId: null, slotName: `PHOTO_${item.index}`,
        x: item.x * s + ox, y: item.y * s + oy, width: item.width * s, height: item.height * s,
        rotation: 0, opacity: 1, visible: true, imageTransform: { zoom: 1, offsetX: 0, offsetY: 0, rotation: 0, flipX: false, flipY: false },
      };
      if (photo) {
        L.assetId = ensureAsset(photo).id; L.name = photo.name;
        if (photo.focus) { L.focusX = photo.focus.fx; L.focusY = photo.focus.fy; }
      }
      if (item.maskFile) {
        const ma = { id: uid(), fileName: item.maskFile, sourcePath: `${entry.dir}/${item.maskFile}` };
        project.assets.push(ma);
        L.maskAssetId = ma.id;
      }
      if (item.matte) L.matteColor = item.matte;
      layers.push(L);
    } else if (item.type === 'text') {
      layers.push(textLayerFromItem(item, s, ox, oy));
    }
  }
  return layers;
}

// "Xuất bìa" (main action): insert ONE spread named BÌA at the head
// of the album — left half is the back cover (blank + studio logo
// centred, as editable layers), right half is the front cover design
// with the assigned photos. It then exports together with the album
// spreads through the normal Xuất bản flow.
$('cover-insert').onclick = async () => {
  if (!coverSel) return;
  if (!project) { alert('Hãy mở hoặc tạo một project album trước, rồi quay lại chèn spread BÌA.'); return; }
  // Smart focus for the assigned cover photos (faces stay in frame).
  for (const p of coverAssign) { if (p) await fetchFocus(p); }
  const missing = coverAssign.filter((p) => !p).length;
  if (missing && !confirm(`Còn ${missing} khe ảnh chưa gán. Chèn bìa với khe trống?`)) return;
  const c = (coverSel.template && coverSel.template.cover) || {};
  if (c.widthCm && (Math.abs(c.widthCm - project.album.pageWidth) > 0.6 || Math.abs(c.heightCm - project.album.pageHeight) > 0.6)) {
    if (!confirm(`Mẫu bìa này là khổ trang ${c.widthCm}×${c.heightCm} cm, còn project hiện tại là ${project.album.pageWidth}×${project.album.pageHeight} cm.\n\nThiết kế bìa sẽ được thu/phóng vừa trang (giữ nguyên tỉ lệ, không méo). Tiếp tục?`)) return;
  }
  const existing = project.spreads.find((s) => s.name === 'BÌA');
  if (existing && !confirm('Album đã có spread BÌA. Thay toàn bộ nội dung của nó bằng bìa vừa chọn?')) return;
  pushHistory();
  const F = spreadFull();
  const pageW = F.width / 2, pageH = F.height;
  const layers = [];
  // Back cover, left half: blank white page + centred logo.
  layers.push({ id: uid(), kind: 'shape', name: 'Bìa sau — nền trắng', x: 0, y: 0, width: pageW, height: pageH, rotation: 0, opacity: 1, visible: true, fillColor: '#ffffff' });
  const frozen = await window.ptsma.freezeLogo();
  if (frozen) {
    const st = await window.ptsma.getCoverSettings();
    const pv = await window.ptsma.assetPreview(frozen);
    const lw = pageW * ((st.logoScalePct || 30) / 100);
    const lh = pv && pv.width ? lw * (pv.height / pv.width) : lw;
    const a = { id: uid(), fileName: frozen.split(/[\\/]/).pop(), sourcePath: frozen };
    project.assets.push(a);
    layers.push({ id: uid(), kind: 'image', name: 'Logo studio', assetId: a.id, x: (pageW - lw) / 2, y: (pageH - lh) / 2, width: lw, height: lh, rotation: 0, opacity: 1, visible: true });
  }
  // Front cover, right half.
  layers.push(...coverFrontLayers(coverSel));
  if (existing) {
    existing.layers = layers;
    existing.backgroundColor = '#ffffff';
    cur = project.spreads.indexOf(existing);
  } else {
    project.spreads.unshift({ id: uid(), index: 0, name: 'BÌA', backgroundColor: '#ffffff', layers });
    project.spreads.forEach((s, i) => { s.index = i; });
    cur = 0;
  }
  selectedId = null;
  $('modal-cover').classList.remove('open');
  renderSpreadList(); renderLayerList(); renderProps(); requestRender();
  setStatus(frozen
    ? 'Đã chèn spread BÌA vào đầu album: trái là bìa sau + logo, phải là bìa trước. Xuất bản album sẽ gồm cả bìa.'
    : 'Đã chèn spread BÌA vào đầu album. Bìa sau đang trống vì chưa đặt logo studio.');
};

// "Thêm ảnh": generate a layout template from photo counts by
// orientation. The spread is split into one zone per orientation
// group; each zone is carved as a band sized so its grid cells hit
// the group's aspect (3:2 landscape, 2:3 portrait, 1:1 square)
// exactly, and the last group grids into whatever remains. Frames
// come out as spread fractions, so the result is a normal layout
// template that can be applied right away or saved to the library.
function genLayoutTemplate(nH, nV, nS) {
  const F = spreadFull();
  const M = Math.round(F.width * 0.018);
  const G = Math.round(F.width * 0.009);
  const root = { x: M, y: M, w: F.width - 2 * M, h: F.height - 2 * M };
  const groups = [];
  if (nH) groups.push({ n: nH, ar: 1.5 });
  if (nV) groups.push({ n: nV, ar: 2 / 3 });
  if (nS) groups.push({ n: nS, ar: 1 });
  const totalN = groups.reduce((a, g) => a + g.n, 0);
  const frames = [];
  const bestGrid = (rect, n, ar) => {
    let best = null;
    for (let c = 1; c <= n; c++) {
      if (n % c) continue;
      const r = n / c;
      const cellAr = (rect.w / c) / (rect.h / r);
      const err = Math.abs(Math.log(cellAr / ar));
      if (!best || err < best.err) best = { c, r, err };
    }
    return best;
  };
  // Plan = list of grid jobs {rect, c, r}. The score is the total
  // per-photo aspect error over all groups (lookahead through the
  // remaining groups). Candidates for each group: bands whose cells
  // are at EXACT aspect (vertical and horizontal), plus share-sized
  // bands with the best inexact grid — exact bands for one group can
  // strand the next group in an unusable leftover, so the planner
  // weighs all of them together.
  const solve = (rect, gi) => {
    const g = groups[gi];
    if (gi === groups.length - 1) {
      const gr = bestGrid(rect, g.n, g.ar);
      return { err: gr.err * g.n, jobs: [{ rect, c: gr.c, r: gr.r }] };
    }
    let best = null;
    const consider = (bandRect, c, r, restRect, myErr) => {
      const sub = solve(restRect, gi + 1);
      const total = myErr * g.n + sub.err;
      if (!best || total < best.total) best = { total, err: total, jobs: [{ rect: bandRect, c, r }, ...sub.jobs] };
    };
    for (let c = 1; c <= g.n; c++) {
      if (g.n % c) continue;
      const r = g.n / c;
      const bandW = c * g.ar * (rect.h / r);
      if (bandW < rect.w * 0.92) {
        consider({ x: rect.x, y: rect.y, w: bandW, h: rect.h }, c, r,
          { x: rect.x + bandW, y: rect.y, w: rect.w - bandW, h: rect.h }, 0);
      }
      const bandH = (r * (rect.w / c)) / g.ar;
      if (bandH < rect.h * 0.92) {
        consider({ x: rect.x, y: rect.y, w: rect.w, h: bandH }, c, r,
          { x: rect.x, y: rect.y + bandH, w: rect.w, h: rect.h - bandH }, 0);
      }
    }
    // Share-sized bands (cells inexact, but the split is balanced).
    const shareV = { x: rect.x, y: rect.y, w: rect.w * (g.n / totalN), h: rect.h };
    const grV = bestGrid(shareV, g.n, g.ar);
    consider(shareV, grV.c, grV.r, { x: rect.x + shareV.w, y: rect.y, w: rect.w - shareV.w, h: rect.h }, grV.err);
    const shareH = { x: rect.x, y: rect.y, w: rect.w, h: rect.h * (g.n / totalN) };
    const grH = bestGrid(shareH, g.n, g.ar);
    consider(shareH, grH.c, grH.r, { x: rect.x, y: rect.y + shareH.h, w: rect.w, h: rect.h - shareH.h }, grH.err);
    return best;
  };
  if (groups.length) {
    for (const job of solve(root, 0).jobs) {
      for (let row = 0; row < job.r; row++) {
        for (let col = 0; col < job.c; col++) {
          frames.push({ x: job.rect.x + (col * job.rect.w) / job.c, y: job.rect.y + (row * job.rect.h) / job.r, w: job.rect.w / job.c, h: job.rect.h / job.r });
        }
      }
    }
  }
  const layers = frames.map((r) => ({
    kind: 'photo',
    xf: (r.x + G / 2) / F.width, yf: (r.y + G / 2) / F.height,
    wf: Math.max(0.02, (r.w - G) / F.width), hf: Math.max(0.02, (r.h - G) / F.height),
    rotation: 0, opacity: 1,
  }));
  const parts = [];
  if (nH) parts.push(`${nH} ngang`);
  if (nV) parts.push(`${nV} dọc`);
  if (nS) parts.push(`${nS} vuông`);
  return {
    format: 'ptsma-template', version: 1, kind: 'layout',
    name: `Mẫu tự tạo — ${parts.join(' · ')}`,
    album: { ...project.album }, layers,
  };
}
function readGenCounts() {
  const v = (id) => Math.max(0, Math.min(12, parseInt($(id).value, 10) || 0));
  return [v('gen-h'), v('gen-v'), v('gen-s')];
}
$('gen-apply').onclick = () => {
  if (!project) { alert('Hãy mở hoặc tạo một project trước.'); return; }
  const [nH, nV, nS] = readGenCounts();
  if (nH + nV + nS < 1) { alert('Nhập ít nhất 1 ảnh (ngang, dọc hoặc vuông).'); return; }
  const tpl = genLayoutTemplate(nH, nV, nS);
  applyTemplate({ id: 'gen', name: tpl.name, source: 'gen', template: tpl });
  $('modal-templates').classList.remove('open');
};
$('gen-save').onclick = async () => {
  if (!project) { alert('Hãy mở hoặc tạo một project trước.'); return; }
  const [nH, nV, nS] = readGenCounts();
  if (nH + nV + nS < 1) { alert('Nhập ít nhất 1 ảnh (ngang, dọc hoặc vuông).'); return; }
  const tpl = genLayoutTemplate(nH, nV, nS);
  const name = (prompt('Tên mẫu:', tpl.name) || '').trim();
  if (!name) return;
  tpl.name = name;
  await window.ptsma.saveTemplate(tpl);
  setStatus(`Đã lưu mẫu tự tạo “${name}”.`);
  refreshTemplates();
};
$('tpl-close').onclick = () => $('modal-templates').classList.remove('open');
$('tpl-save-current').onclick = async () => {
  if (!project) return;
  const name = prompt('Tên template:', `${project.name} — ${(spread().name || 'layout')}`);
  if (!name) return;
  const F = spreadFull();
  const layers = spread().layers.filter((l) => l.kind !== 'image').map((l) => {
    const base = { kind: l.kind, xf: l.x / F.width, yf: l.y / F.height, wf: l.width / F.width, hf: l.height / F.height, rotation: l.rotation || 0, opacity: l.opacity == null ? 1 : l.opacity };
    if (l.kind === 'text') return { ...base, text: l.text, fontFamily: l.fontFamily, fontSizeFrac: (l.fontSize || 90) / F.width, fontWeight: l.fontWeight, fontStyle: l.fontStyle, fillColor: l.fillColor, fillOpacity: l.fillOpacity, letterSpacingFrac: (l.letterSpacing || 0) / F.width, lineHeight: l.lineHeight, textAlign: l.textAlign, uppercase: !!l.uppercase };
    if (l.kind === 'shape') return { ...base, fillColor: l.fillColor };
    return base;
  });
  const file = await window.ptsma.saveTemplate({ format: 'ptsma-template', version: 1, kind: 'layout', name, album: { ...project.album }, layers });
  setStatus(`Đã lưu template: ${file}`);
  refreshTemplates();
};
// Build an editable text layer from a PSD template text item. Items
// imported since 1.8.0 carry the PSD's own style (font, size, colour,
// tracking, leading, alignment, rotation); older items fall back to
// the long-standing defaults per-field.
function textLayerFromItem(item, s, ox, oy) {
  return {
    id: uid(), kind: 'text', name: item.name, text: item.text || '',
    x: item.x * s + ox, y: item.y * s + oy, width: item.width * s, height: item.height * s,
    rotation: item.rotation || 0, opacity: 1, visible: true,
    fontFamily: item.fontFamily || 'Be Vietnam Pro',
    fontSize: item.fontSize ? Math.max(8, Math.round(item.fontSize * s)) : Math.max(10, Math.round(item.height * s * 0.7)),
    fontWeight: item.fontWeight || 400, fontStyle: item.fontStyle || 'normal',
    fillColor: item.fillColor || '#222222', fillOpacity: 1,
    letterSpacing: item.letterSpacing ? Math.round(item.letterSpacing * s * 10) / 10 : 0,
    lineHeight: item.lineHeight || 1.2,
    textAlign: item.textAlign || 'left', uppercase: !!item.uppercase,
  };
}

// Build the layer stack of a PSD template (plates + PHOTO_ slots +
// text), scaled from the PSD canvas to the current spread size.
// photoForSlot(slotItem, ordinal) may return a scanned photo to place in
// that slot, or null to leave it empty.
function psdTemplateLayers(t, photoForSlot) {
  const tpl = t.template;
  const F = spreadFull();
  const cw = tpl.canvas ? tpl.canvas.width : F.width;
  const ch = tpl.canvas ? tpl.canvas.height : F.height;
  // Scale uniformly — never distort the design. When the PSD's aspect
  // differs from the spread's, fit inside and centre (letterbox)
  // instead of stretching or overflowing by width alone.
  const sW = F.width / cw, sH = F.height / ch;
  const aspectDiff = Math.abs(cw / ch - F.width / F.height) / (F.width / F.height);
  const s = aspectDiff > 0.02 ? Math.min(sW, sH) : sW;
  const ox = (F.width - cw * s) / 2, oy = (F.height - ch * s) / 2;
  const layers = [];
  let slotOrdinal = 0;
  for (const item of tpl.items) {
    if (item.type === 'plate') {
      const a = { id: uid(), fileName: item.file, sourcePath: `${t.dir}/${item.file}` };
      project.assets.push(a);
      layers.push({ id: uid(), kind: 'image', assetId: a.id, x: ox, y: oy, width: cw * s, height: ch * s, rotation: 0, opacity: 1, visible: true });
    } else if (item.type === 'slot') {
      const photo = photoForSlot ? photoForSlot(item, slotOrdinal) : null;
      slotOrdinal++;
      const L = {
        id: uid(), kind: 'photo', assetId: null, slotName: `PHOTO_${item.index}`,
        x: item.x * s + ox, y: item.y * s + oy, width: item.width * s, height: item.height * s,
        rotation: 0, opacity: 1, visible: true, imageTransform: { zoom: 1, offsetX: 0, offsetY: 0, rotation: 0, flipX: false, flipY: false },
      };
      if (photo) {
        L.assetId = ensureAsset(photo).id; L.name = photo.name;
        if (photo.focus) { L.focusX = photo.focus.fx; L.focusY = photo.focus.fy; }
      }
      if (item.maskFile) {
        const ma = { id: uid(), fileName: item.maskFile, sourcePath: `${t.dir}/${item.maskFile}` };
        project.assets.push(ma);
        L.maskAssetId = ma.id;
      }
      if (item.matte) L.matteColor = item.matte;
      layers.push(L);
    } else if (item.type === 'text') {
      layers.push(textLayerFromItem(item, s, ox, oy));
    }
  }
  return layers;
}

// Panel photos ordered for auto-fill: photos not yet used in other
// spreads first, so consecutive template applications walk the job's
// photos in order instead of repeating the first ones.
function candidatePhotos() {
  const usedPaths = new Set();
  project.spreads.forEach((sp, si) => {
    if (si === cur) return; // the spread being (re)built does not count
    for (const l of sp.layers) {
      if (l.kind === 'photo' && l.assetId) { const a = assetById(l.assetId); if (a) usedPaths.add(a.sourcePath); }
    }
  });
  const unused = photos.filter((p) => !usedPaths.has(p.file));
  const used = photos.filter((p) => usedPaths.has(p.file));
  return unused.concat(used);
}

// Auto-fill empty photo layers from the scanned photo panel, matching by
// orientation first then closest aspect. Returns how many were filled.
function autoFillLayers(layers) {
  if (!photos.length) return 0;
  const F = spreadFull();
  const empty = layers.filter((l) => l.kind === 'photo' && !l.assetId);
  if (!empty.length) return 0;
  const candidates = candidatePhotos();
  const frames = empty.map((l) => ({ xf: l.x / F.width, yf: l.y / F.height, wf: l.width / F.width, hf: l.height / F.height }));
  const asg = AutoDesign.assignToFrames(candidates, frames, F.width, F.height);
  let filled = 0;
  empty.forEach((l, i) => {
    const a = asg[i];
    if (a) { l.assetId = ensureAsset(candidates[a.photoIndex]).id; l.name = candidates[a.photoIndex].name; filled++; }
  });
  return filled;
}

function applyTemplate(t, opts = {}) {
  if (!project) return;
  const tpl = t.template;
  if (!opts.skipConfirm && spread().layers.length && !confirm('Áp template sẽ thay toàn bộ layer của spread hiện tại. Tiếp tục?')) return;
  // PSD templates carry their designed album size (detected from the
  // PSD's own dimensions + resolution at import): warn on mismatch.
  if (!opts.skipConfirm && Array.isArray(tpl.items) && tpl.album
    && (Math.abs(tpl.album.pageWidth - project.album.pageWidth) > 0.6 || Math.abs(tpl.album.pageHeight - project.album.pageHeight) > 0.6)) {
    if (!confirm(`Mẫu PSD này được thiết kế cho khổ trang ${tpl.album.pageWidth}×${tpl.album.pageHeight} cm, còn project hiện tại là ${project.album.pageWidth}×${project.album.pageHeight} cm.\n\nApp sẽ áp nguyên tỉ lệ thiết kế và căn giữa (có thể có viền trống). Tiếp tục?`)) return;
  }
  pushHistory();
  const F = spreadFull();
  let layers = [];
  let filled = 0;
  if (tpl.kind === 'layout' || Array.isArray(tpl.layers)) {
    for (const tl of tpl.layers || []) {
      const L = {
        id: uid(), kind: tl.kind, x: tl.xf * F.width, y: tl.yf * F.height, width: tl.wf * F.width, height: tl.hf * F.height,
        rotation: tl.rotation || 0, opacity: tl.opacity == null ? 1 : tl.opacity, visible: true,
      };
      if (tl.kind === 'photo') { L.assetId = null; L.imageTransform = { zoom: 1, offsetX: 0, offsetY: 0, rotation: 0, flipX: false, flipY: false }; }
      if (tl.kind === 'text') Object.assign(L, { text: tl.text || 'Chữ', fontFamily: tl.fontFamily || 'Be Vietnam Pro', fontSize: Math.round((tl.fontSizeFrac || 0.013) * F.width), fontWeight: tl.fontWeight || 400, fontStyle: tl.fontStyle || 'normal', fillColor: tl.fillColor || '#222222', fillOpacity: tl.fillOpacity == null ? 1 : tl.fillOpacity, letterSpacing: Math.round((tl.letterSpacingFrac || 0) * F.width), lineHeight: tl.lineHeight || 1.2, textAlign: tl.textAlign || 'left', uppercase: !!tl.uppercase });
      if (tl.kind === 'shape') L.fillColor = tl.fillColor || '#cccccc';
      layers.push(L);
    }
    if (opts.seq) {
      // Explicit photo sequence (template cycling): frame i gets seq[i]
      let ord = 0;
      for (const L of layers) {
        if (L.kind !== 'photo') continue;
        const p = opts.seq[ord++];
        if (p) { L.assetId = ensureAsset(p).id; L.name = p.name; filled++; }
      }
    } else {
      filled = autoFillLayers(layers);
    }
  } else if (Array.isArray(tpl.items)) {
    if (opts.seq) {
      layers = psdTemplateLayers(t, (item, ord) => opts.seq[ord] || null);
    } else {
      // PSD template: pre-assign panel photos to PHOTO_ slots by fit, then build
      let assignment = [];
      const candidates = candidatePhotos();
      if (photos.length && tpl.canvas) {
        const frames = tpl.items.filter((i) => i.type === 'slot')
          .map((i) => ({ xf: i.x / tpl.canvas.width, yf: i.y / tpl.canvas.height, wf: i.width / tpl.canvas.width, hf: i.height / tpl.canvas.height }));
        assignment = AutoDesign.assignToFrames(candidates, frames, F.width, F.height);
      }
      layers = psdTemplateLayers(t, (item, ord) => {
        const a = assignment[ord];
        return a ? candidates[a.photoIndex] : null;
      });
    }
    filled = layers.filter((l) => l.kind === 'photo' && l.assetId).length;
  }
  spread().layers = layers;
  spread().templateName = t.name;
  selectedId = null;
  applyFocusToLayers(layers);
  renderLayerList(); renderProps(); requestRender();
  const waiting = layers.filter((l) => l.kind === 'photo' && !l.assetId).length;
  setStatus(`Đã áp template “${t.name}”.` +
    (filled ? ` Đã tự điền ${filled} ảnh từ panel vào khung (theo hướng + tỉ lệ) — kéo thả để đổi ảnh nếu muốn.` : '') +
    (waiting ? ` Còn ${waiting} khung chưa có ảnh: kéo ảnh từ panel thả vào.` : '') +
    (!photos.length ? ' (Panel Ảnh đang trống — chọn thư mục ảnh của job thì lần áp sau app sẽ tự điền ảnh.)' : ''));
}
// ---------------- template cycling & random layout ----------------
// Like SmartAlbums: flip the current spread through the templates that
// fit its photo count, keeping the spread's own photos (reading order).
async function cycleTemplate(dir) {
  if (!project) return;
  templates = await window.ptsma.listTemplates();
  const sp = spread();
  const photoLayers = sp.layers.filter((l) => l.kind === 'photo');
  if (!photoLayers.length) { setStatus('Spread chưa có khung ảnh nào để đổi mẫu.'); return; }
  const cands = templates.filter((t) => {
    const tpl = t.template;
    if (!tpl) return false;
    if (tpl.kind === 'layout' || Array.isArray(tpl.layers)) return (tpl.layers || []).filter((l) => l.kind === 'photo').length === photoLayers.length;
    if (Array.isArray(tpl.items)) return templateFitsProjectSize(t) && tpl.items.filter((i) => i.type === 'slot').length === photoLayers.length;
    return false;
  });
  if (!cands.length) { setStatus(`Không có mẫu nào có đúng ${photoLayers.length} khung ảnh để đổi cho spread này.`); return; }
  const curIdx = cands.findIndex((t) => t.name === sp.templateName);
  const nextIdx = ((curIdx + dir) % cands.length + cands.length) % cands.length;
  const next = cands[nextIdx];
  const F = spreadFull();
  const rowOf = (l) => Math.round(l.y / (F.height / 3));
  const ordered = [...photoLayers].sort((a, b) => (rowOf(a) - rowOf(b)) || (a.x - b.x));
  const seq = ordered.map((l) => {
    const a = assetOf(l);
    return a ? { file: a.sourcePath, name: a.fileName, width: a.width, height: a.height } : null;
  });
  applyTemplate(next, { seq, skipConfirm: true });
  setStatus(`Đã đổi mẫu của spread thành “${next.name}” (${nextIdx + 1}/${cands.length} mẫu vừa ${photoLayers.length} ảnh). ▲ ▼ để lướt tiếp, Ctrl+Z để quay lại.`);
}
$('btn-tpl-prev').onclick = () => cycleTemplate(-1);
$('btn-tpl-next').onclick = () => cycleTemplate(1);

// Random re-layout of the current spread's photos (key R): fresh
// guillotine composition each press, photos re-fitted by orientation.
function randomizeSpread() {
  if (!project) return;
  const sp = spread();
  const photoLayers = sp.layers.filter((l) => l.kind === 'photo');
  if (photoLayers.length < 2) { setStatus('Cần ít nhất 2 khung ảnh trên spread để dàn ngẫu nhiên.'); return; }
  const F = spreadFull();
  const frames = AutoDesign.randomLayoutFrames(photoLayers.length);
  const metas = photoLayers.map((l) => { const a = assetOf(l); return a && a.width ? { width: a.width, height: a.height } : null; });
  const frameFor = new Array(photoLayers.length);
  if (metas.every(Boolean)) {
    const asg = AutoDesign.assignToFrames(metas, frames, F.width, F.height);
    asg.forEach((a, fi) => { if (a) frameFor[a.photoIndex] = fi; });
    for (let i = 0; i < frameFor.length; i++) if (frameFor[i] == null) frameFor[i] = i;
  } else {
    photoLayers.forEach((_, i) => { frameFor[i] = i; });
  }
  pushHistory();
  photoLayers.forEach((l, i) => {
    const fr = frames[frameFor[i]];
    l.x = fr.xf * F.width; l.y = fr.yf * F.height;
    l.width = fr.wf * F.width; l.height = fr.hf * F.height;
    l.rotation = 0;
    l.imageTransform = { zoom: 1, offsetX: 0, offsetY: 0, rotation: 0, flipX: false, flipY: false };
  });
  delete sp.templateName;
  selectedId = null;
  renderLayerList(); renderProps(); requestRender(true);
  setStatus('Đã dàn ngẫu nhiên lại các ảnh trên spread. Bấm R để thử kiểu khác, Ctrl+Z để quay lại.');
}
$('btn-random').onclick = () => randomizeSpread();

// ---------------- group picker (assign a group right at add time) ------
let groupPickCb = null;
function openGroupPicker(count, whatLabel, cb) {
  $('gp-info').textContent = `Vừa thêm ${count} ${whatLabel}. Chọn nhóm (Wedding / Kỷ yếu / PSC…) cho ${count > 1 ? 'các mục này' : 'mục này'} ngay bây giờ nếu muốn:`;
  $('gp-select').innerHTML = '<option value="">— Chưa nhóm —</option>'
    + tplStore.groupNames().map((g) => `<option value="${g.replace(/"/g, '&quot;')}">${g}</option>`).join('')
    + '<option value="__new__">＋ Nhóm mới…</option>';
  groupPickCb = cb;
  $('modal-grouppick').classList.add('open');
}
$('gp-apply').onclick = () => {
  let g = $('gp-select').value;
  if (g === '__new__') {
    g = (prompt('Tên nhóm mới (vd: Wedding, Kỷ yếu, PSC, Gia đình…):') || '').trim();
    if (g) tplStore.addGroupName(g);
  }
  $('modal-grouppick').classList.remove('open');
  const cb = groupPickCb; groupPickCb = null;
  if (cb) cb(g || null);
};
$('gp-skip').onclick = () => { $('modal-grouppick').classList.remove('open'); groupPickCb = null; };

// Import note for PSD text: since 1.16.0 PSD type layers are never
// converted to editable text — they are baked into the artwork plates
// exactly as Photoshop rendered them. Only layers the PSD stores no
// pixels for need a warning (they cannot be reproduced at all).
function fontNote(entries) {
  let dropped = 0;
  for (const e of entries || []) dropped += (e && e.textsDropped) || 0;
  return dropped
    ? ` Lưu ý: ${dropped} lớp chữ trong PSD không có dữ liệu hình nên không đưa vào được — mở PSD bằng Photoshop, lưu lại (bật Maximize Compatibility) rồi nhập lại.`
    : '';
}

$('btn-psd').onclick = async () => {
  const t = await window.ptsma.importPsd();
  if (!t) return;
  await refreshTemplates();
  setStatus(`Đã nhập PSD thành template “${t.name}”.${fontNote([t])}`);
  openGroupPicker(1, 'template PSD', (g) => {
    if (g) tplStore.setGroup(t.id, g);
    refreshTemplates();
    $('modal-templates').classList.add('open');
  });
};
async function importPsdFolder() {
  setStatus('Đang nhập cả thư mục PSD — mỗi file mất vài giây, chờ chút…');
  const res = await window.ptsma.importPsdFolder();
  if (!res) { setStatus('Đã huỷ nhập thư mục PSD.'); return; }
  await refreshTemplates();
  const errNote = res.errors.length ? ` ${res.errors.length} file lỗi: ${res.errors[0]}` : '';
  setStatus(`Đã nhập ${res.entries.length}/${res.total} template PSD từ thư mục.${errNote}${fontNote(res.entries)}`);
  if (res.entries.length) {
    openGroupPicker(res.entries.length, 'template PSD', (g) => {
      if (g) for (const t of res.entries) tplStore.setGroup(t.id, g);
      refreshTemplates();
    });
  }
}
$('tpl-import-folder').onclick = importPsdFolder;
$('tpl-import-folder-top').onclick = importPsdFolder;

// ---------------- auto design ----------------
// Shooting order: Auto Design consumes the photo sequence in order,
// so sort by capture time (EXIF DateTimeOriginal from the scan; the
// scan already fell back to file mtime when a photo has no EXIF).
// The album then follows the ceremony instead of file-name order.
// Photos with no timestamp at all keep their panel order at the end
// (Array.sort is stable).
function photosByTime() {
  return [...photos].sort((a, b) => {
    const ta = a.takenAt == null ? Infinity : a.takenAt;
    const tb = b.takenAt == null ? Infinity : b.takenAt;
    return ta - tb;
  });
}
// Layout pool for Auto Design: grid/user layout templates AND PSD
// templates (their PHOTO_ slots act as frames; plates and text come along
// into the generated spread via the ref).
// A PSD template is designed for ONE album size (recorded at import
// from the PSD's own dimensions); using it on a different page size
// silently stretches the design, so automatic paths (Auto Design,
// template cycling) must only use PSD templates whose size matches
// the open project. Grid layouts are fraction-based and fit any size,
// and a PSD template with no recorded size is left alone.
function templateFitsProjectSize(t) {
  const tpl = t && t.template;
  if (!tpl || !Array.isArray(tpl.items) || !tpl.album || !project) return true;
  return Math.abs(tpl.album.pageWidth - project.album.pageWidth) <= 0.6
    && Math.abs(tpl.album.pageHeight - project.album.pageHeight) <= 0.6;
}

function autoDesignPool(filter = {}) {
  const favs = tplStore.favs();
  const groups = tplStore.groups();
  const pool = [];
  for (const t of templates) {
    const tpl = t.template;
    if (!tpl) continue;
    if (filter.favOnly && !favs.includes(t.id)) continue;
    if (filter.groups && !filter.groups.has(groups[t.id] || '__none__')) continue;
    if (Array.isArray(tpl.items) && !templateFitsProjectSize(t)) continue;
    if (tpl.kind === 'layout' || Array.isArray(tpl.layers)) {
      const frames = (tpl.layers || []).filter((l) => l.kind === 'photo')
        .map((l) => ({ xf: l.xf, yf: l.yf, wf: l.wf, hf: l.hf }));
      if (frames.length) pool.push({ name: t.name, frames, ref: { type: 'layout', id: t.id } });
    } else if (Array.isArray(tpl.items) && tpl.canvas) {
      const frames = tpl.items.filter((i) => i.type === 'slot')
        .map((i) => ({ xf: i.x / tpl.canvas.width, yf: i.y / tpl.canvas.height, wf: i.width / tpl.canvas.width, hf: i.height / tpl.canvas.height }));
      if (frames.length) pool.push({ name: t.name, frames, ref: { type: 'psd', entry: t, id: t.id } });
    }
  }
  return pool;
}

$('btn-autodesign').onclick = async () => {
  if (!project) { setStatus('Hãy tạo hoặc mở một project trước.'); return; }
  if (!photos.length) {
    setStatus('Auto Design cần ảnh: hãy chọn thư mục ảnh của job ở panel Ảnh trước.');
    switchTab('photos');
    return;
  }
  templates = await window.ptsma.listTemplates();
  const pool = autoDesignPool();
  const favCount = pool.filter((p) => tplStore.favs().includes(p.ref.id)).length;
  const sizeExcluded = templates.filter((t) => t.template && Array.isArray(t.template.items) && !templateFitsProjectSize(t)).length;
  $('ad-info').innerHTML = `Sẽ dàn <b>${photos.length} ảnh</b> đang có trong panel Ảnh vào album khổ ${project.album.pageWidth}×${project.album.pageHeight} cm, dùng ${pool.length} mẫu có sẵn (layout lưới + template PSD của studio — khe PHOTO_ trong PSD được dùng làm khung ảnh). Ảnh được xếp theo <b>giờ chụp (EXIF)</b> để album đi theo trình tự buổi lễ; ảnh không có EXIF thì theo giờ sửa file.${sizeExcluded ? `<br>Đã loại <b>${sizeExcluded} mẫu PSD khác khổ trang</b> — Auto Design chỉ dùng mẫu PSD đúng khổ ${project.album.pageWidth}×${project.album.pageHeight} của album đang mở.` : ''}`;
  // Preview the backdrop-set detection so the user sees how many
  // sets the album will be split into before running.
  const segPreview = AutoDesign.segmentByScene(photosByTime());
  const setCount = segPreview.length ? Math.max(...segPreview) + 1 : 0;
  $('ad-scenes-info').textContent = setCount > 1
    ? `Phát hiện ${setCount} bộ ảnh theo phông nền/giờ chụp — mỗi spread sẽ chỉ gồm ảnh của một bộ.`
    : 'Chưa phát hiện nhiều bộ ảnh khác phông nền trong thư mục này (coi như một bộ duy nhất).';
  const favBox = $('ad-fav');
  favBox.checked = false;
  favBox.disabled = favCount === 0;
  favBox.parentElement.style.opacity = favCount === 0 ? '0.45' : '1';
  favBox.parentElement.childNodes[1].textContent = favCount === 0
    ? ' Ưu tiên mẫu yêu thích ★ (chưa có mẫu nào được gắn sao — gắn sao trong mục Template)'
    : ` Ưu tiên mẫu yêu thích ★ (chỉ dùng ${favCount} mẫu đã gắn sao)`;
  // Group filter checkboxes: only groups actually present among templates
  const groups = tplStore.groups();
  const present = new Map();
  for (const t of templates) {
    const g = groups[t.id] || '__none__';
    present.set(g, (present.get(g) || 0) + 1);
  }
  const gEl = $('ad-groups');
  gEl.innerHTML = '';
  if (present.size > 1) {
    const cap = document.createElement('div');
    cap.style.cssText = 'font-size:12px;color:#9a9ca6;margin-bottom:3px';
    cap.textContent = 'Nhóm mẫu được dùng:';
    gEl.appendChild(cap);
    for (const [g, count] of present) {
      const lab = document.createElement('label');
      lab.style.cssText = 'display:inline-flex;gap:5px;align-items:center;margin:0 12px 4px 0;cursor:pointer;font-size:13px';
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.checked = true; cb.value = g; cb.className = 'ad-group-cb'; cb.style.width = 'auto';
      lab.append(cb, document.createTextNode(` ${g === '__none__' ? 'Chưa nhóm' : g} (${count})`));
      gEl.appendChild(lab);
    }
  }
  $('modal-autodesign').classList.add('open');
};
$('ad-cancel').onclick = () => $('modal-autodesign').classList.remove('open');
$('ad-ok').onclick = () => {
  $('modal-autodesign').classList.remove('open');
  const groupCbs = [...document.querySelectorAll('.ad-group-cb')];
  const filter = {
    favOnly: $('ad-fav').checked && !$('ad-fav').disabled,
    groups: groupCbs.length && groupCbs.some((cb) => !cb.checked)
      ? new Set(groupCbs.filter((cb) => cb.checked).map((cb) => cb.value))
      : null,
  };
  const layouts = autoDesignPool(filter);
  if (!layouts.length) { setStatus('Không có mẫu nào khớp bộ lọc (yêu thích / nhóm) để dàn tự động. Nới bộ lọc hoặc gắn sao thêm mẫu.'); return; }
  const F = spreadFull();
  const countVal = parseInt($('ad-count').value, 10);
  const orderedPhotos = photosByTime();
  // Photo sets by backdrop: when the option is on, Auto Design keeps
  // every spread within a single set (no mixing backdrops).
  const sceneGroups = $('ad-scenes').checked
    ? AutoDesign.segmentByScene(orderedPhotos)
    : null;
  let result;
  try {
    result = AutoDesign.autoDesign(
      orderedPhotos.map((p) => ({ width: p.width, height: p.height })),
      layouts,
      { spreadW: F.width, spreadH: F.height, spreadCount: Number.isFinite(countVal) && countVal > 0 ? countVal : undefined, groups: sceneGroups || undefined },
    );
  } catch (err) {
    setStatus('Auto Design lỗi: ' + err.message);
    return;
  }
  pushHistory();
  const newSpreads = result.spreads.map((s, si) => {
    let layers;
    if (s.ref && s.ref.type === 'psd') {
      // Full PSD design: plates + text + slots filled with assigned photos
      layers = psdTemplateLayers(s.ref.entry, (item, ord) => {
        const it = s.items[ord];
        return it ? orderedPhotos[it.photoIndex] : null;
      });
    } else {
      layers = s.items.map((item) => {
        const photo = orderedPhotos[item.photoIndex];
        const a = ensureAsset(photo);
        return {
          id: uid(), kind: 'photo', name: photo.name, assetId: a.id,
          x: item.x, y: item.y, width: item.width, height: item.height,
          rotation: 0, opacity: 1, visible: true,
          imageTransform: { zoom: 1, offsetX: 0, offsetY: 0, rotation: 0, flipX: false, flipY: false },
        };
      });
    }
    return {
      id: uid(),
      index: 0,
      name: `Spread ${( $('ad-mode').value === 'append' ? project.spreads.length : 0) + si + 1}`,
      backgroundColor: project.album.backgroundColor || '#ffffff',
      templateName: s.ref && s.ref.type === 'psd' ? s.ref.entry.name : s.layoutName,
      layers,
    };
  });
  if ($('ad-mode').value === 'append') {
    project.spreads = project.spreads.concat(newSpreads);
    cur = project.spreads.length - newSpreads.length;
  } else {
    project.spreads = newSpreads;
    cur = 0;
  }
  project.spreads.forEach((s, i) => { s.index = i; });
  selectedId = null;
  applyFocusToLayers(newSpreads.flatMap((s) => s.layers));
  renderSpreadList(); renderLayerList(); renderProps(); requestRender(true);
  const st = result.stats;
  setStatus(`Auto Design xong: ${st.spreadCount} spread, ${st.photoCount} ảnh, cắt trung bình ${st.avgCropPct}%` +
    (st.heavyCropCount ? `, ${st.heavyCropCount} ảnh bị cắt trên 35% (nên xem lại các spread đó)` : ', không ảnh nào bị cắt nặng') +
    (st.mismatchCount ? ` Lưu ý: ${st.mismatchCount} ảnh buộc phải đặt lệch hướng vì thư viện mẫu không có khung cùng hướng phù hợp cho nhóm ảnh đó — xem lại các spread này hoặc bổ sung mẫu có khung dọc/ngang tương ứng.` : '') +
    (st.groupCount > 1 ? ` Đã giữ nguyên ${st.groupCount} bộ ảnh theo phông nền — không spread nào trộn hai bộ.` : '') + '.');
};

// ---------------- export ----------------
$('btn-export').onclick = () => { if (project) $('modal-export').classList.add('open'); };
$('exp-cancel').onclick = () => $('modal-export').classList.remove('open');
$('exp-ok').onclick = async () => {
  $('modal-export').classList.remove('open');
  setStatus('Đang xuất bản…');
  const res = await window.ptsma.exportAll(project, { format: $('exp-format').value, bleed: $('exp-bleed').checked });
  if (res) setStatus(`Đã xuất ${res.files.length} file vào: ${res.outDir}`);
};
window.ptsma.onExportProgress((p) => setStatus(`Đang xuất… ${p.done}/${p.total}`));

// ---------------- keyboard ----------------
window.addEventListener('keydown', (e) => {
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  if (!project) return;
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); $('btn-undo').click(); }
  else if (mod && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) { e.preventDefault(); $('btn-redo').click(); }
  else if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); $('btn-save').click(); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) { $('btn-layer-del').click(); }
  else if (e.key.startsWith('Arrow') && selectedId) {
    const L = layerById(selectedId);
    if (!L) return;
    e.preventDefault();
    const step = cmToPx(e.shiftKey ? 1 : 0.1);
    if (!window._nudgeHist) { pushHistory(); window._nudgeHist = true; clearTimeout(window._nudgeT); window._nudgeT = setTimeout(() => { window._nudgeHist = false; }, 900); }
    if (e.key === 'ArrowLeft') L.x -= step;
    if (e.key === 'ArrowRight') L.x += step;
    if (e.key === 'ArrowUp') L.y -= step;
    if (e.key === 'ArrowDown') L.y += step;
    requestRender(); renderProps();
  }
  else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !selectedId && !document.querySelector('.modal-bg.open')) {
    // User's mapping (2026-11-14): Up/Down = cycle template…
    e.preventDefault();
    cycleTemplate(e.key === 'ArrowDown' ? 1 : -1);
  }
  else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !selectedId && project.spreads.length > 1) {
    // …and Left/Right = previous/next spread.
    e.preventDefault();
    cur = (cur + (e.key === 'ArrowRight' ? 1 : -1) + project.spreads.length) % project.spreads.length;
    renderSpreadList(); renderLayerList(); renderProps(); requestRender();
  }
  else if ((e.key === 'r' || e.key === 'R') && !mod && !document.querySelector('.modal-bg.open')) {
    randomizeSpread();
  }
});

// ---------------- init ----------------
updateUndoButtons();
setStatus('Tạo project mới (nút Mới) hoặc mở một project để bắt đầu.');
