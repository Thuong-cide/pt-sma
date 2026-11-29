'use strict';
const { app, BrowserWindow, ipcMain, dialog, safeStorage } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const { convertSnaply } = require('./src/convert');
const { renderSpread, spreadSizePx } = require('./src/export-engine');

let win = null;
// Current session: { project, projectDir, filePath, photosDir }
let session = null;

// Prefer GPU rasterisation for the editor canvas so dragging layers
// stays smooth (Chromium composites the Konva canvases on the GPU).
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');

function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 950,
    minWidth: 1100,
    minHeight: 720,
    title: 'PT SMA',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, 'src/renderer/index.html'));
}

function userTemplatesDir() {
  const dir = path.join(app.getPath('userData'), 'templates');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function builtinTemplatesDir() {
  return path.join(__dirname, 'src', 'templates');
}

function makeResolver() {
  const byId = new Map((session.project.assets || []).map((a) => [a.id, a]));
  return (assetId) => {
    if (!assetId) return null;
    const candidates = [];
    if (session.photosDir) candidates.push(path.join(session.photosDir, `${assetId}.jpg`));
    if (session.projectDir) {
      candidates.push(path.join(session.projectDir, 'photos', `${assetId}.jpg`));
      candidates.push(path.join(session.projectDir, 'plates', assetId));
    }
    const a = byId.get(assetId);
    if (a) {
      if (session.photosDir && a.fileName) candidates.push(path.join(session.photosDir, a.fileName));
      if (session.projectDir && a.fileName) candidates.push(path.join(session.projectDir, a.fileName));
      if (a.sourcePath && fs.existsSync(a.sourcePath)) candidates.push(a.sourcePath);
    }
    for (const c of candidates) if (fs.existsSync(c)) return libPath(c);
    return null;
  };
}

async function loadProjectFromFile(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  let project, skipped = [];
  if (raw.format === 'ptsma' || (raw.schemaVersion === 1 && raw.spreads)) {
    project = raw;
  } else {
    const out = convertSnaply(raw);
    project = out.project;
    skipped = out.skipped;
  }
  session = { project, projectDir: path.dirname(filePath), filePath: filePath.endsWith('.ptsma.json') ? filePath : null, photosDir: null };
  return { project, skipped };
}

ipcMain.handle('app:open-project', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Mở project PT SMA hoặc Snaply',
    filters: [
      { name: 'Project album', extensions: ['json', 'snaplyalbum'] },
      { name: 'Tất cả', extensions: ['*'] },
    ],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  return loadProjectFromFile(res.filePaths[0]);
});

ipcMain.handle('app:new-project', async (_e, spec) => {
  const project = {
    format: 'ptsma',
    schemaVersion: 1,
    name: spec.name || 'Album mới',
    album: {
      pageWidth: spec.pageWidth, pageHeight: spec.pageHeight,
      dpi: spec.dpi || 300, bleed: 0.3, safeZone: 0.5,
      albumType: 'spread', backgroundColor: '#ffffff',
    },
    assets: [],
    spreads: [{ id: crypto.randomUUID(), index: 0, name: 'Spread 1', backgroundColor: '#ffffff', layers: [] }],
  };
  session = { project, projectDir: null, filePath: null, photosDir: null };
  return { project, skipped: [] };
});

ipcMain.handle('app:set-project', async (_e, project) => {
  if (!session) session = { project, projectDir: null, filePath: null, photosDir: null };
  session.project = project;
  return true;
});

ipcMain.handle('app:save-project', async (_e, project, saveAs) => {
  if (!session) return null;
  session.project = project;
  let target = session.filePath;
  if (!target || saveAs) {
    const res = await dialog.showSaveDialog(win, {
      title: 'Lưu project PT SMA',
      defaultPath: (project.name || 'album') + '.ptsma.json',
      filters: [{ name: 'PT SMA project', extensions: ['ptsma.json'] }],
    });
    if (res.canceled || !res.filePath) return null;
    target = res.filePath;
  }
  fs.writeFileSync(target, JSON.stringify(project, null, 2));
  session.filePath = target;
  session.projectDir = path.dirname(target);
  return target;
});

ipcMain.handle('app:choose-photos-dir', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Chọn thư mục chứa ảnh của album',
    properties: ['openDirectory'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  if (session) session.photosDir = res.filePaths[0];
  return session ? session.photosDir : null;
});

function classifyOrientation(w, h) {
  if (w > h * 1.05) return 'landscape';
  if (h > w * 1.05) return 'portrait';
  return 'square';
}

// Smart focus points (see src/focus.js): computed lazily for photos
// as they are placed into frames, cached per file+mtime+size in
// userData/focus-cache.json so each photo is only analysed once.
let focusCacheMem = null;
function focusCache() {
  if (focusCacheMem) return focusCacheMem;
  try { focusCacheMem = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'focus-cache.json'), 'utf8')); }
  catch { focusCacheMem = {}; }
  return focusCacheMem;
}
let focusSaveTimer = null;
function saveFocusCacheSoon() {
  clearTimeout(focusSaveTimer);
  focusSaveTimer = setTimeout(() => {
    try { fs.writeFileSync(path.join(app.getPath('userData'), 'focus-cache.json'), JSON.stringify(focusCache())); } catch { /* best effort */ }
  }, 800);
}
ipcMain.handle('app:photo-focus', async (_e, files) => {
  const { detectFocus } = require('./src/focus');
  const cache = focusCache();
  const out = {};
  const queue = (Array.isArray(files) ? files : []).slice(0, 600);
  let dirty = false;
  const worker = async () => {
    while (queue.length) {
      const file = queue.shift();
      if (!file || out[file]) continue;
      try {
        const st = fs.statSync(file);
        const key = `${file}|${Math.round(st.mtimeMs)}|${st.size}`;
        if (cache[key]) { out[file] = cache[key]; continue; }
        const fc = await detectFocus(file);
        if (fc) { cache[key] = fc; out[file] = fc; dirty = true; }
      } catch { /* unreadable file — no focus */ }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (dirty) saveFocusCacheSoon();
  return out;
});

ipcMain.handle('app:scan-photos', async (_e, dir) => {
  const useDir = dir || (session && session.photosDir);
  if (!useDir || !fs.existsSync(useDir)) return [];
  const names = fs.readdirSync(useDir)
    .filter((n) => /\.(jpe?g|png|webp)$/i.test(n))
    .sort((a, b) => a.localeCompare(b, 'vi'))
    .slice(0, 400);
  const out = [];
  for (const name of names) {
    const file = path.join(useDir, name);
    try {
      const meta = await sharp(file).metadata();
      let w = meta.width, h = meta.height;
      if (meta.orientation && meta.orientation >= 5) { const t = w; w = h; h = t; }
      const thumb = await sharp(file).rotate().resize(220, 220, { fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
      // Capture time for chronological ordering (Auto Design lays the
      // album in shooting order): EXIF DateTimeOriginal when present,
      // the file's mtime otherwise.
      let takenAt = null;
      let hasExif = false;
      if (meta.exif) {
        const { parseExifDate } = require('./src/exif');
        takenAt = parseExifDate(meta.exif);
        hasExif = takenAt != null;
      }
      if (takenAt == null) {
        try { takenAt = Math.round(fs.statSync(file).mtimeMs); } catch { /* leave null */ }
      }
      // Background signature (backdrop colour/texture of the border
      // zones) — Auto Design uses it to keep photo SETS (outdoor /
      // plain backdrop / fabric backdrop) from mixing into one spread.
      let bg = null;
      try {
        const { computeBgSignature } = require('./src/bgsig');
        const raw = await sharp(thumb).resize(48, 48, { fit: 'fill' }).removeAlpha()
          .raw().toBuffer({ resolveWithObject: true });
        bg = computeBgSignature(raw.data, raw.info.width, raw.info.height, raw.info.channels);
      } catch { /* signature is best-effort */ }
      out.push({
        file, name, width: w, height: h, takenAt, hasExif, bg,
        orientation: classifyOrientation(w, h),
        thumb: `data:image/jpeg;base64,${thumb.toString('base64')}`,
      });
    } catch { /* skip unreadable files */ }
  }
  return out;
});

// Downscaled, EXIF-rotated preview of a single photo asset — the renderer
// uses it for the live drag/pan/zoom ghost so interactions stay smooth
// without a full spread re-render on every mouse move.
ipcMain.handle('app:asset-preview', async (_e, sourcePath) => {
  try {
    if (!sourcePath || !fs.existsSync(sourcePath)) return null;
    const buf = await sharp(libPath(sourcePath)).rotate()
      .resize({ width: 1100, height: 1100, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 82 }).toBuffer();
    const meta = await sharp(buf).metadata();
    return { dataUrl: 'data:image/jpeg;base64,' + buf.toString('base64'), width: meta.width, height: meta.height };
  } catch {
    return null;
  }
});

// ---------------- user fonts ----------------
// Added fonts are copied into the OS per-user font folder, where
// fontconfig (used by the render engine) and the system pick them up.
function userFontsDir() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Fonts');
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || os.homedir(), 'Microsoft', 'Windows', 'Fonts');
  return path.join(os.homedir(), '.local', 'share', 'fonts');
}
function fontsRegistryPath() { return path.join(app.getPath('userData'), 'fonts.json'); }
function readFontsRegistry() {
  try { return JSON.parse(fs.readFileSync(fontsRegistryPath(), 'utf8')); } catch { return []; }
}
ipcMain.handle('app:list-fonts', async () => ({ added: readFontsRegistry(), system: await scanSystemFonts() }));
ipcMain.handle('app:add-fonts', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Chọn file phông chữ (TTF / OTF)',
    filters: [{ name: 'Font', extensions: ['ttf', 'otf'] }],
    properties: ['openFile', 'multiSelections'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const { fontFamily } = require('./src/font-name');
  const dir = userFontsDir();
  fs.mkdirSync(dir, { recursive: true });
  const registry = readFontsRegistry();
  const added = [];
  for (const src of res.filePaths) {
    const buf = fs.readFileSync(src);
    const family = fontFamily(buf) || path.basename(src).replace(/\.(ttf|otf)$/i, '');
    const dest = path.join(dir, path.basename(src));
    if (dest !== src) fs.writeFileSync(dest, buf);
    if (!registry.some((f) => f.family === family)) registry.push({ family, file: path.basename(src) });
    added.push(family);
  }
  fs.writeFileSync(fontsRegistryPath(), JSON.stringify(registry, null, 2));
  return { fonts: registry, added };
});

// ---------------- system fonts ----------------
// Fonts installed on this computer (Font Book / Windows Fonts /
// distro font packages). The render engine resolves text through
// fontconfig, which already sees these folders — the app only needs
// the family names so the text picker can offer them. The scan is
// cached in userData/system-fonts.json and repeated when the font
// folders change (file-count + newest-mtime fingerprint).
function systemFontDirs() {
  if (process.platform === 'darwin') return ['/System/Library/Fonts', '/System/Library/Fonts/Supplemental', '/Library/Fonts', path.join(os.homedir(), 'Library', 'Fonts')];
  if (process.platform === 'win32') return [path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts'), path.join(process.env.LOCALAPPDATA || os.homedir(), 'Microsoft', 'Windows', 'Fonts')];
  return ['/usr/share/fonts', '/usr/local/share/fonts', path.join(os.homedir(), '.local', 'share', 'fonts'), path.join(os.homedir(), '.fonts')];
}
function collectFontFiles() {
  const out = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 3) walk(p, depth + 1); }
      else if (/\.(ttf|otf|ttc)$/i.test(e.name)) {
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(p).mtimeMs; } catch { /* keep 0 */ }
        out.push({ path: p, mtimeMs });
      }
    }
  };
  for (const d of systemFontDirs()) walk(d, 0);
  return out;
}
async function scanSystemFonts() {
  const files = collectFontFiles();
  let newest = 0;
  for (const f of files) if (f.mtimeMs > newest) newest = f.mtimeMs;
  const fingerprint = `${files.length}|${Math.round(newest)}`;
  const cachePath = path.join(app.getPath('userData'), 'system-fonts.json');
  try {
    const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (cached.fingerprint === fingerprint && Array.isArray(cached.fonts)) return cached.fonts;
  } catch { /* rescan below */ }
  const { fontFamily } = require('./src/font-name');
  const byFamily = new Map();
  for (const f of files) {
    let family = null;
    try {
      const fd = fs.openSync(f.path, 'r');
      const buf = Buffer.alloc(1024 * 1024);
      const read = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      family = fontFamily(buf.subarray(0, read));
    } catch { /* fall back to the file name */ }
    if (!family) family = path.basename(f.path).replace(/\.(ttf|otf|ttc)$/i, '');
    if (family && !byFamily.has(family)) byFamily.set(family, { family, file: path.basename(f.path) });
  }
  const fonts = [...byFamily.values()].sort((a, b) => a.family.localeCompare(b.family));
  try { fs.writeFileSync(cachePath, JSON.stringify({ fingerprint, fonts }, null, 2)); } catch { /* cache is optional */ }
  return fonts;
}

// ---------------- typo library (transparent PNG artwork) ----------------
function typoDir() { return path.join(app.getPath('userData'), 'typos'); }
function typoIndexPath() { return path.join(typoDir(), 'index.json'); }
function readTypoIndex() {
  try { return JSON.parse(fs.readFileSync(typoIndexPath(), 'utf8')); } catch { return []; }
}
async function typoListWithThumbs() {
  const out = [];
  for (const t of readTypoIndex()) {
    const file = path.join(typoDir(), t.file);
    if (!fs.existsSync(file)) continue;
    let thumb = null;
    try {
      const buf = await sharp(libPath(file)).resize(220, 220, { fit: 'inside' }).png().toBuffer();
      thumb = 'data:image/png;base64,' + buf.toString('base64');
    } catch { /* keep entry without thumb */ }
    out.push({ ...t, path: file, thumb });
  }
  return out;
}
ipcMain.handle('app:list-typos', async () => typoListWithThumbs());
async function addTypoFiles(filePaths) {
  fs.mkdirSync(typoDir(), { recursive: true });
  const index = readTypoIndex();
  const added = [];
  for (const src of filePaths) {
    const meta = await sharp(src).metadata().catch(() => null);
    if (!meta) continue;
    const id = crypto.randomUUID();
    const file = `${id}.png`;
    const typoDest = path.join(typoDir(), file);
    fs.copyFileSync(src, typoDest);
    libEncryptFile(typoDest);
    index.push({ id, name: path.basename(src).replace(/\.png$/i, ''), file, width: meta.width, height: meta.height, group: null });
    added.push(id);
  }
  fs.writeFileSync(typoIndexPath(), JSON.stringify(index, null, 2));
  return { list: await typoListWithThumbs(), added };
}
ipcMain.handle('app:add-typos', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Chọn file typo (PNG nền trong suốt)',
    filters: [{ name: 'PNG', extensions: ['png'] }],
    properties: ['openFile', 'multiSelections'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  return addTypoFiles(res.filePaths);
});
ipcMain.handle('app:add-typo-folder', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Chọn thư mục chứa các file typo PNG',
    properties: ['openDirectory'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const files = fs.readdirSync(res.filePaths[0])
    .filter((f) => /\.png$/i.test(f))
    .sort((a, b) => a.localeCompare(b, 'vi', { numeric: true }))
    .map((f) => path.join(res.filePaths[0], f));
  if (!files.length) return { list: await typoListWithThumbs(), added: [] };
  return addTypoFiles(files);
});
ipcMain.handle('app:set-typo-group', async (_e, ids, group) => {
  const index = readTypoIndex();
  for (const t of index) if (ids.includes(t.id)) t.group = group || null;
  fs.writeFileSync(typoIndexPath(), JSON.stringify(index, null, 2));
  return typoListWithThumbs();
});
ipcMain.handle('app:delete-typo', async (_e, id) => {
  const index = readTypoIndex();
  const entry = index.find((t) => t.id === id);
  if (entry) { try { fs.unlinkSync(path.join(typoDir(), entry.file)); } catch { /* already gone */ } }
  fs.writeFileSync(typoIndexPath(), JSON.stringify(index.filter((t) => t.id !== id), null, 2));
  return typoListWithThumbs();
});

ipcMain.handle('app:render-spread', async (_e, index, outWidth) => {
  if (!session) return null;
  const spread = session.project.spreads[index];
  if (!spread) return null;
  const { buffer, missing } = await renderSpread(session.project, spread, makeResolver(), { outWidth: outWidth || 1400 });
  return { dataUrl: `data:image/jpeg;base64,${buffer.toString('base64')}`, missing };
});

ipcMain.handle('app:export-all', async (_e, project, opts = {}) => {
  if (await refuseIfLocked()) return null;
  if (!session) return null;
  session.project = project;
  const format = opts.format === 'pdf' ? 'pdf' : 'jpg';
  const bleedCm = opts.bleed ? (project.album.bleed || 0.3) : 0;
  const res = await dialog.showOpenDialog(win, {
    title: format === 'pdf' ? 'Chọn thư mục lưu PDF' : 'Chọn thư mục lưu JPG đã xuất',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const outDir = res.filePaths[0];
  const resolve = makeResolver();
  const base = (project.name || 'album').replace(/[\\/:*?"<>|]/g, '_');
  if (format === 'pdf') {
    const { exportPdf } = require('./src/pdf-export');
    const buf = await exportPdf(project, resolve, {
      bleedCm,
      onProgress: (done, total) => win.webContents.send('app:export-progress', { done, total }),
    });
    const file = path.join(outDir, `${base}.pdf`);
    fs.writeFileSync(file, buf);
    return { outDir, files: [file] };
  }
  const files = [];
  for (const spread of project.spreads) {
    const { buffer } = await renderSpread(project, spread, resolve, { bleedCm });
    const name = `${base}-spread-${String(spread.index + 1).padStart(2, '0')}.jpg`;
    fs.writeFileSync(path.join(outDir, name), buffer);
    files.push(name);
    win.webContents.send('app:export-progress', { done: files.length, total: project.spreads.length });
  }
  return { outDir, files };
});


// ---------- Licensing (Direction A: Google Sheet registry) ----------
const license = require('./src/license');
try {
  const licCfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'license-config.json'), 'utf8'));
  license.initLicense(app.getPath('userData'), licCfg);
} catch { license.initLicense(app.getPath('userData'), {}); }
ipcMain.handle('app:license-state', async () => license.getLicenseState());
ipcMain.handle('app:license-recheck', async () => license.refreshLicense());
async function refuseIfLocked() {
  if (!license.isLocked()) return false;
  const st = license.getLicenseState();
  await dialog.showMessageBox(win, {
    type: 'warning',
    title: 'Máy chưa được cấp phép',
    message: 'Chức năng xuất file đang bị khoá trên máy này.',
    detail: `${st.detail}

Mã máy của bạn: ${st.machineCode}
Hãy gửi mã máy này cho quản trị để được cấp phép hoặc gia hạn.`,
  });
  return true;
}


// ---------- Library encryption at rest ----------
// Studio library files in userData (template/cover plates & masks,
// typo PNGs, preview samples, thumb cache, logos) are AES-256-GCM
// encrypted with a per-machine key wrapped by the OS keychain
// (safeStorage). Reads go through libPath()/libReadBuffer(), which
// transparently decrypt to a session temp dir; copying the library
// to another machine yields unusable files.
let libCipher = null;
function initLibraryCipher() {
  const { createLibraryCipher, generateKey } = require('./src/libcrypto');
  const ud = app.getPath('userData');
  const keyFile = path.join(ud, 'library-key.json');
  let key = null;
  try {
    const saved = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
    if (saved.enc && safeStorage.isEncryptionAvailable()) key = Buffer.from(safeStorage.decryptString(Buffer.from(saved.enc, 'base64')), 'base64');
    else if (saved.plain) key = Buffer.from(saved.plain, 'base64');
  } catch { key = null; }
  if (!key || key.length !== 32) {
    key = generateKey();
    const payload = safeStorage.isEncryptionAvailable()
      ? { enc: safeStorage.encryptString(key.toString('base64')).toString('base64') }
      : { plain: key.toString('base64') };
    try { fs.writeFileSync(keyFile, JSON.stringify(payload, null, 2)); } catch { /* read-only fs */ }
  }
  libCipher = createLibraryCipher({
    key,
    roots: [
      path.join(ud, 'templates'), path.join(ud, 'covers'), path.join(ud, 'typos'),
      path.join(ud, 'preview-samples'), path.join(ud, 'template-thumbs'),
      path.join(ud, 'cover-assets'), path.join(ud, 'studio-logo.png'),
    ],
    tmpDir: path.join(ud, '.lib-tmp'),
  });
  libCipher.clearTmp(); // drop any stale plaintext from a crashed run
  const migrated = libCipher.encryptTree();
  if (migrated) console.log(`[library] encrypted ${migrated} existing file(s) at rest`);
  app.on('before-quit', () => { try { libCipher.clearTmp(); } catch { /* ignore */ } });
}
function libPath(p) { return libCipher ? libCipher.resolveForRead(p) : p; }
function libReadBuffer(p) { return libCipher ? libCipher.readDecrypted(p) : fs.readFileSync(p); }
function libEncryptFile(p) { if (libCipher) libCipher.encryptFileInPlace(p); }
function libEncryptBuffer(b) { return libCipher ? libCipher.encryptBuffer(b) : b; }

// ---------- Templates ----------
function readTemplateDir(dir, source) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const tj = path.join(dir, entry.name, 'template.json');
      if (fs.existsSync(tj)) {
        try {
          const t = JSON.parse(fs.readFileSync(tj, 'utf8'));
          out.push({ id: `${source}:${entry.name}`, name: t.name || entry.name, source, dir: path.join(dir, entry.name), template: t });
        } catch { /* skip broken template */ }
      }
    } else if (entry.name.endsWith('.json')) {
      try {
        const t = JSON.parse(fs.readFileSync(path.join(dir, entry.name), 'utf8'));
        out.push({ id: `${source}:${entry.name}`, name: t.name || entry.name, source, file: path.join(dir, entry.name), template: t });
      } catch { /* skip */ }
    }
  }
  return out;
}

ipcMain.handle('app:list-templates', async () => {
  return [
    ...readTemplateDir(builtinTemplatesDir(), 'builtin'),
    ...readTemplateDir(userTemplatesDir(), 'user'),
  ];
});

// Visual preview for the template picker. Frames are filled with
// bundled default wedding photos (cover-cropped, and shaped by the
// slot mask for PSD templates) so the picker reads like a real album
// page instead of a colour diagram. PSD plates composite in item
// order with the photo slots interleaved. Results are cached on disk
// by a hash of the entry.
const SAMPLE_PHOTOS = { landscape: [], portrait: [], stamp: null };
function previewSamplesDir() {
  const dir = path.join(app.getPath('userData'), 'preview-samples');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
// Fingerprint of the active sample set: 'bundled' or a hash of the
// user's uploaded files. Drives both sample reloading and the
// thumbnail cache key, so new uploads refresh every preview.
function samplesStamp() {
  try {
    const files = fs.readdirSync(previewSamplesDir()).filter((f) => /\.(jpe?g|png|webp)$/i.test(f)).sort();
    if (!files.length) return 'bundled';
    const h = crypto.createHash('sha1');
    for (const f of files) {
      const st = fs.statSync(path.join(previewSamplesDir(), f));
      h.update(`${f}:${st.size}:${Math.round(st.mtimeMs)};`);
    }
    return 'user-' + h.digest('hex').slice(0, 10);
  } catch { return 'bundled'; }
}
let samplesLoadPromise = null;
async function loadSamples() {
  const stamp = samplesStamp();
  // Concurrent callers (the template/cover grids fire one thumb
  // request per card at once) must all wait for the SAME load. The
  // stamp is claimed at the START of fillSamples, so checking it
  // before awaiting an in-flight load lets later callers slip through
  // with still-empty lists — that race rendered blank previews for
  // every card but the first, and the blanks then got cached.
  if (samplesLoadPromise) await samplesLoadPromise;
  if (SAMPLE_PHOTOS.stamp === stamp) return;
  samplesLoadPromise = fillSamples(stamp);
  try { await samplesLoadPromise; } finally { samplesLoadPromise = null; }
}
async function fillSamples(stamp) {
  SAMPLE_PHOTOS.stamp = stamp;
  SAMPLE_PHOTOS.landscape = [];
  SAMPLE_PHOTOS.portrait = [];
  if (stamp === 'bundled') {
    const dir = path.join(__dirname, 'src', 'sample-photos');
    for (const [key, names] of [['landscape', ['sample-l1.jpg', 'sample-l2.jpg']], ['portrait', ['sample-p1.jpg', 'sample-p2.jpg']]]) {
      for (const name of names) {
        try { SAMPLE_PHOTOS[key].push(fs.readFileSync(path.join(dir, name))); } catch { /* missing sample */ }
      }
    }
    return;
  }
  // The user's own default photos: classify each by its real aspect.
  const dir = previewSamplesDir();
  for (const f of fs.readdirSync(dir).filter((x) => /\.(jpe?g|png|webp)$/i.test(x)).sort()) {
    try {
      const buf = libReadBuffer(path.join(dir, f));
      const meta = await sharp(buf).metadata();
      const ar = (meta.width || 1) / Math.max(1, meta.height || 1);
      (ar >= 0.92 ? SAMPLE_PHOTOS.landscape : SAMPLE_PHOTOS.portrait).push(buf);
    } catch { /* skip unreadable */ }
  }
  if (!SAMPLE_PHOTOS.landscape.length) SAMPLE_PHOTOS.landscape = SAMPLE_PHOTOS.portrait.slice();
  if (!SAMPLE_PHOTOS.portrait.length) SAMPLE_PHOTOS.portrait = SAMPLE_PHOTOS.landscape.slice();
}
async function pickSample(aspect, ordinal) {
  await loadSamples();
  const list = aspect >= 0.92 ? SAMPLE_PHOTOS.landscape : SAMPLE_PHOTOS.portrait;
  const src = list.length ? list : SAMPLE_PHOTOS.landscape.concat(SAMPLE_PHOTOS.portrait);
  return src.length ? src[ordinal % src.length] : null;
}
async function sampleTile(aspect, ordinal, w, h, maskFile) {
  const buf = await pickSample(aspect, ordinal);
  if (!buf || w < 4 || h < 4) return null;
  let tile = await sharp(buf).resize(w, h, { fit: 'cover' }).png().toBuffer();
  if (maskFile && fs.existsSync(maskFile)) {
    // Same luminance-to-alpha conversion as the export engine.
    const maskBuf = await sharp(maskFile).resize(w, h, { fit: 'fill' }).png().toBuffer();
    const mRaw = await sharp(maskBuf).raw().toBuffer({ resolveWithObject: true });
    const mCh = mRaw.info.channels, mCount = mRaw.info.width * mRaw.info.height;
    const mRgba = Buffer.alloc(mCount * 4);
    for (let i = 0; i < mCount; i++) {
      const g = mRaw.data[i * mCh];
      const a = mCh === 4 ? mRaw.data[i * mCh + 3] : 255;
      mRgba[i * 4] = 255; mRgba[i * 4 + 1] = 255; mRgba[i * 4 + 2] = 255;
      mRgba[i * 4 + 3] = Math.round((g * a) / 255);
    }
    const mask = await sharp(mRgba, { raw: { width: mRaw.info.width, height: mRaw.info.height, channels: 4 } }).png().toBuffer();
    tile = await sharp(tile).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
  }
  return tile;
}

function previewSamplesInfo() {
  let count = 0;
  try { count = fs.readdirSync(previewSamplesDir()).filter((f) => /\.(jpe?g|png|webp)$/i.test(f)).length; } catch { /* none */ }
  return { count, usingUser: count > 0 };
}
ipcMain.handle('app:preview-samples-info', async () => previewSamplesInfo());
ipcMain.handle('app:add-preview-samples', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Chọn ảnh mẫu mặc định của bạn (dùng trong ảnh xem trước của template)',
    filters: [{ name: 'Ảnh', extensions: ['jpg', 'jpeg', 'png', 'webp'] }],
    properties: ['openFile', 'multiSelections'],
  });
  if (res.canceled || !res.filePaths.length) return previewSamplesInfo();
  const dir = previewSamplesDir();
  let i = fs.readdirSync(dir).length;
  for (const f of res.filePaths) {
    i += 1;
    try {
      const sampleDest = path.join(dir, `user-${Date.now()}-${i}.jpg`);
      await sharp(f).rotate()
        .resize({ width: 1000, height: 1000, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 82 })
        .toFile(sampleDest);
      libEncryptFile(sampleDest);
    } catch { /* skip unreadable file */ }
  }
  return previewSamplesInfo();
});
ipcMain.handle('app:clear-preview-samples', async () => {
  const dir = previewSamplesDir();
  for (const f of fs.readdirSync(dir)) { try { fs.unlinkSync(path.join(dir, f)); } catch { /* ignore */ } }
  return previewSamplesInfo();
});

ipcMain.handle('app:template-thumb', async (_e, entry) => {
  try {
    const crypto = require('crypto');
    const tpl = (entry && entry.template) || {};
    const key = crypto.createHash('sha1').update('samples3-' + samplesStamp() + '|' + String(entry && entry.id) + '|' + JSON.stringify(tpl)).digest('hex').slice(0, 14);
    const cacheDir = path.join(app.getPath('userData'), 'template-thumbs');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cacheFile = path.join(cacheDir, `${key}.png`);
    if (fs.existsSync(cacheFile)) return 'data:image/png;base64,' + libReadBuffer(cacheFile).toString('base64');
    const OUT_W = 560;
    let png = null;
    let photoFrames = 0, tilesPlaced = 0;
    if (Array.isArray(tpl.items) && tpl.canvas && entry.dir) {
      const s = OUT_W / tpl.canvas.width;
      const outH = Math.max(60, Math.round(tpl.canvas.height * s));
      const comps = [];
      let ordinal = 0;
      let textSvg = `<svg width="${OUT_W}" height="${outH}" xmlns="http://www.w3.org/2000/svg">`;
      let hasText = false;
      for (const item of tpl.items) {
        const x = Math.round(item.x * s), y = Math.round(item.y * s), w = Math.max(4, Math.round(item.width * s)), h = Math.max(4, Math.round(item.height * s));
        if (item.type === 'plate') {
          const f = path.join(entry.dir, item.file);
          if (fs.existsSync(f)) comps.push({ input: await sharp(libPath(f)).resize(OUT_W, outH, { fit: 'fill' }).png().toBuffer(), left: 0, top: 0 });
        } else if (item.type === 'slot') {
          const tile = await sampleTile(item.width / Math.max(1, item.height), ordinal++, w, h, item.maskFile ? libPath(path.join(entry.dir, item.maskFile)) : null);
          photoFrames++;
          if (tile) { tilesPlaced++; comps.push({ input: tile, left: x, top: y }); }
        } else if (item.type === 'text') {
          hasText = true;
          textSvg += `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="rgba(126,200,227,0.30)"/>`;
        }
      }
      if (hasText) comps.push({ input: Buffer.from(textSvg + '</svg>'), left: 0, top: 0 });
      png = await sharp({ create: { width: OUT_W, height: outH, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } }).composite(comps).png().toBuffer();
    } else if (Array.isArray(tpl.layers)) {
      const alb = tpl.album || {};
      const spreadAr = alb.pageWidth && alb.pageHeight ? (2 * alb.pageWidth) / alb.pageHeight : 2;
      const outH = Math.max(60, Math.round(OUT_W / spreadAr));
      const comps = [];
      let ordinal = 0;
      for (const l of tpl.layers) {
        const x = Math.round(l.xf * OUT_W), y = Math.round(l.yf * outH), w = Math.max(4, Math.round(l.wf * OUT_W)), h = Math.max(4, Math.round(l.hf * outH));
        if (l.kind === 'photo') {
          const tile = await sampleTile((l.wf * spreadAr) / Math.max(0.001, l.hf), ordinal++, w, h, null);
          photoFrames++;
          if (tile) { tilesPlaced++; comps.push({ input: tile, left: x, top: y }); }
        } else if (l.kind === 'shape') {
          const hex = String(l.fillColor || '#888888').replace('#', '');
          const rgb = { r: parseInt(hex.slice(0, 2), 16) || 0, g: parseInt(hex.slice(2, 4), 16) || 0, b: parseInt(hex.slice(4, 6), 16) || 0 };
          comps.push({ input: await sharp({ create: { width: w, height: h, channels: 4, background: { ...rgb, alpha: 1 } } }).png().toBuffer(), left: x, top: y });
        } else if (l.kind === 'text') {
          const svg = `<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg"><rect width="${w}" height="${h}" fill="rgba(160,165,180,0.5)"/></svg>`;
          comps.push({ input: Buffer.from(svg), left: x, top: y });
        }
      }
      png = await sharp({ create: { width: OUT_W, height: outH, channels: 4, background: { r: 35, g: 37, b: 45, alpha: 1 } } }).composite(comps).png().toBuffer();
    }
    if (!png) return null;
    // Never cache a preview whose photo frames all rendered empty
    // (samples not ready yet): a cached blank would stick forever.
    if (!(photoFrames > 0 && tilesPlaced === 0)) fs.writeFileSync(cacheFile, libEncryptBuffer(png));
    return 'data:image/png;base64,' + png.toString('base64');
  } catch { return null; }
});

ipcMain.handle('app:delete-template', async (_e, target) => {
  // Only entries inside the user's own templates folder may be removed
  // (PSD template folders and studio-saved .ptsma-template.json files).
  const base = userTemplatesDir();
  const p = target && (target.dir || target.file);
  if (!p) return { ok: false };
  const resolved = path.resolve(p);
  if (!resolved.startsWith(base + path.sep)) return { ok: false };
  fs.rmSync(resolved, { recursive: true, force: true });
  return { ok: true };
});

ipcMain.handle('app:save-template', async (_e, template) => {
  const dir = userTemplatesDir();
  const safe = (template.name || 'template').replace(/[\\/:*?"<>|]/g, '_');
  const file = path.join(dir, `${safe}.ptsma-template.json`);
  fs.writeFileSync(file, JSON.stringify(template, null, 2));
  return file;
});

async function importOnePsd(psdPath) {
  const { importPsd } = require('./src/psd-import');
  const result = await importPsd(psdPath);
  let dirName = (result.name || 'psd').replace(/[\\/:*?"<>|]/g, '_');
  let dir = path.join(userTemplatesDir(), dirName);
  // Re-importing the SAME PSD refreshes its stored template in place.
  // The old behaviour created a second entry with the same display
  // name, so a stale copy (e.g. imported before clipping-mask support)
  // kept being applied and the fix never took effect for the user.
  let replace = false;
  const tjPath = path.join(dir, 'template.json');
  if (fs.existsSync(tjPath)) {
    try { replace = JSON.parse(fs.readFileSync(tjPath, 'utf8')).name === result.name; } catch { /* treat as different */ }
  }
  if (replace) {
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
  } else {
    for (let n = 2; fs.existsSync(path.join(dir, 'template.json')); n++) {
      dir = path.join(userTemplatesDir(), `${dirName}-${n}`);
    }
  }
  fs.mkdirSync(dir, { recursive: true });
  const items = [];
  let pi = 0, mi = 0;
  for (const item of result.items) {
    if (item.type === 'plate') {
      pi += 1;
      const f = `plate-${pi}.png`;
      const platePath = path.join(dir, f);
      fs.writeFileSync(platePath, item.png);
      libEncryptFile(platePath);
      items.push({ type: 'plate', file: f });
    } else if (item.type === 'slot') {
      const slot = { type: 'slot', index: item.index, x: item.x, y: item.y, width: item.width, height: item.height };
      if (item.matte) slot.matte = item.matte;
      if (item.maskPng) {
        mi += 1;
        const f = `mask-${mi}.png`;
        const maskPath = path.join(dir, f);
        fs.writeFileSync(maskPath, item.maskPng);
        libEncryptFile(maskPath);
        slot.maskFile = f;
      }
      items.push(slot);
    } else if (item.type === 'text') {
      const t = { type: 'text', name: item.name, text: item.text, x: item.x, y: item.y, width: item.width, height: item.height };
      // Style extracted from the PSD (font/size/colour/…): keep
      // whatever the importer found, drop nothing.
      for (const key of ['fontFamily', 'fontSize', 'fillColor', 'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight', 'textAlign', 'uppercase', 'rotation']) {
        if (item[key] !== undefined) t[key] = item[key];
      }
      items.push(t);
    }
  }
  const template = {
    format: 'ptsma-template', version: 1, name: result.name,
    canvas: { width: result.widthPx, height: result.heightPx },
    album: { pageWidth: result.pageWidthCm, pageHeight: result.pageHeightCm, dpi: result.dpi, backgroundColor: '#ffffff' },
    items,
  };
  fs.writeFileSync(path.join(dir, 'template.json'), JSON.stringify(template, null, 2));
  return { id: `user:${path.basename(dir)}`, name: template.name, source: 'psd', dir, template, textsBaked: result.textsBaked || 0, textsDropped: result.textsDropped || 0 };
}

ipcMain.handle('app:import-psd', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Chọn file PSD thiết kế (layer ảnh đặt tên PHOTO_1, PHOTO_2…)',
    filters: [{ name: 'Photoshop', extensions: ['psd'] }],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  return importOnePsd(res.filePaths[0]);
});

ipcMain.handle('app:import-psd-folder', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Chọn thư mục chứa các file PSD thiết kế',
    properties: ['openDirectory'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const files = fs.readdirSync(res.filePaths[0])
    .filter((f) => /\.psd$/i.test(f))
    .sort((a, b) => a.localeCompare(b, 'vi', { numeric: true }))
    .map((f) => path.join(res.filePaths[0], f));
  const entries = [];
  const errors = [];
  for (const f of files) {
    try { entries.push(await importOnePsd(f)); }
    catch (e) { errors.push(`${path.basename(f)}: ${e.message || e}`); }
  }
  return { entries, errors, total: files.length };
});


// ---------- Album covers (bìa) ----------
// Cover templates are single-page PSDs (30x30, 25x35...) stored in
// their own library. "Tạo bìa" renders the chosen cover with the
// studio's photos in its PHOTO_ slots (front) plus a blank back page
// carrying the studio logo in the centre.
function userCoversDir() {
  const dir = path.join(app.getPath('userData'), 'covers');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function importOneCoverPsd(psdPath) {
  const { importPsd } = require('./src/psd-import');
  const result = await importPsd(psdPath);
  let dirName = (result.name || 'bia').replace(/[\\/:*?"<>|]/g, '_');
  let dir = path.join(userCoversDir(), dirName);
  let replace = false;
  const tjPath = path.join(dir, 'template.json');
  if (fs.existsSync(tjPath)) {
    try { replace = JSON.parse(fs.readFileSync(tjPath, 'utf8')).name === result.name; } catch { /* treat as different */ }
  }
  if (replace) {
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
  } else {
    for (let n = 2; fs.existsSync(path.join(dir, 'template.json')); n++) {
      dir = path.join(userCoversDir(), `${dirName}-${n}`);
    }
  }
  fs.mkdirSync(dir, { recursive: true });
  const items = [];
  let pi = 0, mi = 0;
  for (const item of result.items) {
    if (item.type === 'plate') {
      pi += 1;
      const f = `plate-${pi}.png`;
      const platePath = path.join(dir, f);
      fs.writeFileSync(platePath, item.png);
      libEncryptFile(platePath);
      items.push({ type: 'plate', file: f });
    } else if (item.type === 'slot') {
      const slot = { type: 'slot', index: item.index, x: item.x, y: item.y, width: item.width, height: item.height };
      if (item.matte) slot.matte = item.matte;
      if (item.maskPng) {
        mi += 1;
        const f = `mask-${mi}.png`;
        const maskPath = path.join(dir, f);
        fs.writeFileSync(maskPath, item.maskPng);
        libEncryptFile(maskPath);
        slot.maskFile = f;
      }
      items.push(slot);
    } else if (item.type === 'text') {
      const t = { type: 'text', name: item.name, text: item.text, x: item.x, y: item.y, width: item.width, height: item.height };
      // Style extracted from the PSD (font/size/colour/…): keep
      // whatever the importer found, drop nothing.
      for (const key of ['fontFamily', 'fontSize', 'fillColor', 'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight', 'textAlign', 'uppercase', 'rotation']) {
        if (item[key] !== undefined) t[key] = item[key];
      }
      items.push(t);
    }
  }
  const dpi = result.dpi || 300;
  const widthCm = Math.round(((result.widthPx / dpi) * 2.54) * 1000) / 1000;
  const heightCm = Math.round(((result.heightPx / dpi) * 2.54) * 1000) / 1000;
  const template = {
    format: 'ptsma-cover', version: 1, name: result.name,
    canvas: { width: result.widthPx, height: result.heightPx },
    album: { pageWidth: widthCm, pageHeight: heightCm, dpi, backgroundColor: '#ffffff' },
    cover: { widthCm, heightCm, dpi },
    items,
  };
  fs.writeFileSync(path.join(dir, 'template.json'), JSON.stringify(template, null, 2));
  return { id: `cover:${path.basename(dir)}`, name: template.name, source: 'cover', dir, template, textsBaked: result.textsBaked || 0, textsDropped: result.textsDropped || 0 };
}

ipcMain.handle('app:list-covers', async () => readTemplateDir(userCoversDir(), 'cover'));
ipcMain.handle('app:import-cover-psd', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Chọn file PSD bìa 1 trang (layer ảnh đặt tên PHOTO_1, PHOTO_2…)',
    filters: [{ name: 'Photoshop', extensions: ['psd'] }],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  return importOneCoverPsd(res.filePaths[0]);
});
ipcMain.handle('app:import-cover-folder', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Chọn thư mục chứa các file PSD bìa',
    properties: ['openDirectory'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const files = fs.readdirSync(res.filePaths[0])
    .filter((f) => /\.psd$/i.test(f))
    .sort((a, b) => a.localeCompare(b, 'vi', { numeric: true }))
    .map((f) => path.join(res.filePaths[0], f));
  const entries = [];
  const errors = [];
  for (const f of files) {
    try { entries.push(await importOneCoverPsd(f)); }
    catch (e) { errors.push(`${path.basename(f)}: ${e.message || e}`); }
  }
  return { entries, errors, total: files.length };
});
ipcMain.handle('app:delete-cover', async (_e, target) => {
  const base = userCoversDir();
  const p = target && (target.dir || target.file);
  if (!p) return { ok: false };
  const resolved = path.resolve(p);
  if (!resolved.startsWith(base + path.sep)) return { ok: false };
  fs.rmSync(resolved, { recursive: true, force: true });
  return { ok: true };
});


// Logo size for the back cover, as % of the page width. Set once and
// kept until the studio changes it.
function coverSettingsPath() { return path.join(app.getPath('userData'), 'cover-settings.json'); }
function logoScalePct() {
  try {
    const s = JSON.parse(fs.readFileSync(coverSettingsPath(), 'utf8'));
    const v = Number(s.logoScalePct);
    if (Number.isFinite(v)) return Math.min(80, Math.max(5, v));
  } catch { /* default */ }
  return 30;
}
ipcMain.handle('app:get-cover-settings', async () => ({ logoScalePct: logoScalePct(), hasLogo: fs.existsSync(studioLogoPath()) }));
ipcMain.handle('app:set-logo-scale', async (_e, pct) => {
  const v = Math.min(80, Math.max(5, Number(pct) || 30));
  fs.writeFileSync(coverSettingsPath(), JSON.stringify({ logoScalePct: v }, null, 2));
  return { logoScalePct: v };
});
// Freeze the current logo into a standalone asset file, so a BÌA
// spread inserted into a project keeps showing THIS logo even after
// the studio later swaps the master logo file.
ipcMain.handle('app:freeze-logo', async () => {
  const lp = studioLogoPath();
  if (!fs.existsSync(lp)) return null;
  const dir = path.join(app.getPath('userData'), 'cover-assets');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `logo-${Date.now()}.png`);
  fs.copyFileSync(lp, file);
  return file;
});

function studioLogoPath() { return path.join(app.getPath('userData'), 'studio-logo.png'); }
async function studioLogoInfo() {
  const p = studioLogoPath();
  if (!fs.existsSync(p)) return { has: false };
  try {
    const buf = await sharp(libPath(p)).resize({ height: 56 }).png().toBuffer();
    return { has: true, dataUrl: 'data:image/png;base64,' + buf.toString('base64') };
  } catch { return { has: false }; }
}
ipcMain.handle('app:logo-info', async () => studioLogoInfo());
ipcMain.handle('app:set-logo', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Chọn logo studio (PNG nền trong suốt là đẹp nhất)',
    filters: [{ name: 'Ảnh', extensions: ['png', 'jpg', 'jpeg'] }],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return studioLogoInfo();
  await sharp(res.filePaths[0]).png().toFile(studioLogoPath());
  libEncryptFile(studioLogoPath());
  return studioLogoInfo();
});

// Build engine-ready layers for a cover front. The cover canvas in
// pixels IS the render canvas: a fake project whose "spread" is
// exactly the single cover page (pageWidth = cover width / 2).
function buildCover(entry, photoPaths) {
  const tpl = entry.template;
  const W = tpl.canvas.width, H = tpl.canvas.height;
  const dpi = (tpl.cover && tpl.cover.dpi) || (tpl.album && tpl.album.dpi) || 300;
  const widthCm = (tpl.cover && tpl.cover.widthCm) || (tpl.album && tpl.album.pageWidth) || (W / dpi) * 2.54;
  const heightCm = (tpl.cover && tpl.cover.heightCm) || (tpl.album && tpl.album.pageHeight) || (H / dpi) * 2.54;
  const pathById = new Map();
  let n = 0;
  const nid = () => `cv-${++n}`;
  const layers = [];
  let slotOrd = 0;
  for (const item of tpl.items || []) {
    if (item.type === 'plate') {
      const id = nid();
      pathById.set(id, path.join(entry.dir, item.file));
      layers.push({ id: nid(), kind: 'image', assetId: id, x: 0, y: 0, width: W, height: H, rotation: 0, opacity: 1, visible: true });
    } else if (item.type === 'slot') {
      const L = {
        id: nid(), kind: 'photo', assetId: null,
        x: item.x, y: item.y, width: item.width, height: item.height,
        rotation: 0, opacity: 1, visible: true,
        imageTransform: { zoom: 1, offsetX: 0, offsetY: 0, rotation: 0, flipX: false, flipY: false },
      };
      const p = (photoPaths || [])[slotOrd++];
      if (p) { const id = nid(); pathById.set(id, p); L.assetId = id; }
      if (item.maskFile) { const mid = nid(); pathById.set(mid, path.join(entry.dir, item.maskFile)); L.maskAssetId = mid; }
      if (item.matte) L.matteColor = item.matte;
      layers.push(L);
    } else if (item.type === 'text') {
      layers.push({
        id: nid(), kind: 'text', name: item.name, text: item.text || '',
        x: item.x, y: item.y, width: item.width, height: item.height,
        rotation: 0, opacity: 1, visible: true, fontFamily: 'Be Vietnam Pro',
        fontSize: Math.max(10, Math.round(item.height * 0.7)), fontWeight: 400, fontStyle: 'normal',
        fillColor: '#222222', fillOpacity: 1, letterSpacing: 0, lineHeight: 1.2, textAlign: 'left', uppercase: false,
      });
    }
  }
  const project = { album: { pageWidth: widthCm / 2, pageHeight: heightCm, dpi, bleed: 0, backgroundColor: '#ffffff' } };
  const spread = { id: 'cover', index: 0, backgroundColor: '#ffffff', layers };
  return { project, spread, resolver: (id) => pathById.get(id) || null, W, H, dpi };
}

async function renderBackCover(W, H, dpi) {
  let img = sharp({ create: { width: W, height: H, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } });
  const lp = studioLogoPath();
  if (fs.existsSync(lp)) {
    const logo = await sharp(libPath(lp)).resize({ width: Math.round(W * (logoScalePct() / 100)) }).png().toBuffer();
    const lm = await sharp(logo).metadata();
    img = img.composite([{ input: logo, left: Math.round((W - (lm.width || 0)) / 2), top: Math.round((H - (lm.height || 0)) / 2) }]);
  }
  return img.flatten({ background: { r: 255, g: 255, b: 255 } })
    .jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
    .withMetadata({ density: dpi || 300 })
    .toBuffer();
}

function findCover(coverId) {
  return readTemplateDir(userCoversDir(), 'cover').find((c) => c.id === coverId) || null;
}
ipcMain.handle('app:cover-preview', async (_e, coverId, photoPaths) => {
  const entry = findCover(coverId);
  if (!entry) return null;
  const { project, spread, resolver, W, H, dpi } = buildCover(entry, photoPaths || []);
  const front = await renderSpread(project, spread, resolver, { outWidth: 1000 });
  const scale = 1000 / W;
  const back = await renderBackCover(1000, Math.max(40, Math.round(H * scale)), dpi);
  return {
    front: 'data:image/jpeg;base64,' + (front.buffer || front).toString('base64'),
    back: 'data:image/jpeg;base64,' + back.toString('base64'),
    hasLogo: fs.existsSync(studioLogoPath()),
  };
});
ipcMain.handle('app:export-cover', async (_e, coverId, photoPaths) => {
  if (await refuseIfLocked()) return null;
  const entry = findCover(coverId);
  if (!entry) return null;
  const res = await dialog.showOpenDialog(win, {
    title: 'Chọn thư mục lưu bìa (trước + sau)',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const outDir = res.filePaths[0];
  const { project, spread, resolver, W, H, dpi } = buildCover(entry, photoPaths || []);
  const front = await renderSpread(project, spread, resolver, {});
  const back = await renderBackCover(W, H, dpi);
  const safe = (entry.name || 'bia').replace(/[\\/:*?"<>|]/g, '_');
  const f1 = path.join(outDir, `Bia-truoc-${safe}.jpg`);
  const f2 = path.join(outDir, `Bia-sau-${safe}.jpg`);
  fs.writeFileSync(f1, front.buffer || front);
  fs.writeFileSync(f2, back);
  return { outDir, files: [f1, f2], hasLogo: fs.existsSync(studioLogoPath()) };
});


// ---------- Google Drive library sync ("Cập nhật") ----------
// The studio keeps one shared Drive folder with PSD / BIA / TYPO
// subfolders. Sync lists the public embedded folder view, downloads
// only files that are not already in the library (tracked by a
// manifest plus existing names) and imports them: PSD -> spread
// templates, BIA -> cover templates, TYPO -> typo library. Existing
// items are never overwritten by sync.
function syncSettingsPath() { return path.join(app.getPath('userData'), 'sync-settings.json'); }
function readSyncSettings() { try { return JSON.parse(fs.readFileSync(syncSettingsPath(), 'utf8')); } catch { return {}; } }
// The saved Drive folder id is stored ENCRYPTED (Electron
// safeStorage: macOS Keychain / Windows DPAPI) and is never shown
// back in the UI once saved. Legacy plain settings are migrated to
// the encrypted form on first read.
function writeSyncFolderId(id) {
  let payload;
  if (safeStorage.isEncryptionAvailable()) {
    payload = { v: 2, enc: safeStorage.encryptString(id).toString('base64') };
  } else {
    payload = { v: 2, plain: id };
  }
  fs.writeFileSync(syncSettingsPath(), JSON.stringify(payload, null, 2));
}
function storedSyncFolderId() {
  const s = readSyncSettings();
  if (s.v === 2 && s.enc) {
    try { return { id: safeStorage.decryptString(Buffer.from(s.enc, 'base64')) }; }
    catch { return { id: null, error: 'Không giải mã được liên kết đã lưu trên máy này — hãy nhập lại liên kết thư mục.' }; }
  }
  if (s.v === 2 && s.plain) return { id: s.plain };
  if (s.driveFolderId) { // legacy plain format -> migrate
    try { writeSyncFolderId(s.driveFolderId); } catch { /* migration is best-effort */ }
    return { id: s.driveFolderId };
  }
  return { id: null };
}
function syncManifestPath() { return path.join(app.getPath('userData'), 'sync-manifest.json'); }
function readSyncManifest() { try { return JSON.parse(fs.readFileSync(syncManifestPath(), 'utf8')); } catch { return {}; } }

function parseDriveFolderId(input) {
  const s = String(input || '').trim();
  const m = s.match(/folders\/([A-Za-z0-9_-]{10,})/) || s.match(/[?&]id=([A-Za-z0-9_-]{10,})/);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{20,}$/.test(s)) return s;
  return null;
}
function normSyncName(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase().trim();
}
// Parse Google Drive's public embedded folder view into entries.
function parseEmbeddedFolder(html) {
  const entries = [];
  const chunks = String(html).split('flip-entry" id="entry-');
  for (let i = 1; i < chunks.length; i++) {
    const chunk = chunks[i];
    const idEnd = chunk.indexOf('"');
    if (idEnd < 0) continue;
    const id = chunk.slice(0, idEnd);
    const seg = chunk.slice(0, 4000);
    const tm = seg.match(/flip-entry-title">([^<]+)</);
    if (!tm) continue;
    const name = tm[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
    const isFolder = /google-apps\.folder|folder/i.test(seg.slice(0, seg.indexOf('flip-entry-title'))) && !/\.[a-z0-9]{2,5}$/i.test(name);
    entries.push({ id, name, isFolder });
  }
  return entries;
}
const DRIVE_UA = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' };
async function listDriveFolder(folderId) {
  const res = await fetch(`https://drive.google.com/embeddedfolderview?id=${folderId}#grid`, { headers: DRIVE_UA });
  if (!res.ok) throw new Error(`Drive trả lỗi ${res.status} khi đọc thư mục`);
  return parseEmbeddedFolder(await res.text());
}
async function downloadDriveFile(fileId, destPath) {
  const res = await fetch(`https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=t`, { headers: DRIVE_UA });
  if (!res.ok) throw new Error(`tải lỗi ${res.status}`);
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('text/html')) throw new Error('Drive không cho tải trực tiếp — hãy kiểm tra thư mục/file đã chia sẻ dạng "Bất kỳ ai có liên kết" chưa');
  const { Readable } = require('stream');
  const { pipeline } = require('stream/promises');
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(destPath));
}

async function runSync(send) {
  const stored = storedSyncFolderId();
  if (stored.error) return { error: stored.error };
  if (!stored.id) return { error: 'Chưa lưu liên kết thư mục Drive.' };
  const manifest = readSyncManifest();
  const summary = { psd: { added: 0, skipped: 0 }, bia: { added: 0, skipped: 0 }, typo: { added: 0, skipped: 0 }, errors: [] };
  send('Đang đọc thư mục Drive tổng…');
  const root = await listDriveFolder(stored.id);
  if (!root.length) {
    return { ...summary, error: 'Không đọc được nội dung thư mục. Hãy kiểm tra: thư mục đã chia sẻ dạng "Bất kỳ ai có đường liên kết đều xem được" chưa, và liên kết có đúng không.' };
  }
  const subs = {};
  for (const e of root) {
    if (/\.[a-z0-9]{2,5}$/i.test(e.name)) continue;
    const n = normSyncName(e.name);
    if (n === 'psd') subs.PSD = e;
    else if (n === 'bia') subs.BIA = e;
    else if (n === 'typo') subs.TYPO = e;
  }
  for (const key of ['PSD', 'BIA', 'TYPO']) {
    if (!subs[key]) send(`Không thấy thư mục con ${key} trong thư mục Drive tổng.`);
  }
  const tmpDir = path.join(app.getPath('userData'), 'sync-tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const category = async (key, label, extRe, existingNames, importer, kind) => {
    const sub = subs[key];
    if (!sub) return;
    let files = [];
    try {
      files = (await listDriveFolder(sub.id)).filter((e) => !e.isFolder && extRe.test(e.name));
    } catch (err) {
      summary.errors.push(`${label}: ${err.message || err}`);
      send(`${label}: không đọc được thư mục — ${err.message || err}`);
      return;
    }
    send(`${label}: có ${files.length} file trên Drive.`);
    for (const f of files) {
      const baseName = f.name.replace(/\.[a-z0-9]+$/i, '');
      const seen = (manifest[key] && manifest[key][f.name]) || existingNames.has(normSyncName(baseName));
      if (seen) { summary[kind].skipped++; continue; }
      // Stage under the EXACT Drive filename: importers take their
      // display name from the file name.
      const staged = path.join(tmpDir, f.name.replace(/[\\/:*?"<>|]/g, '_'));
      try {
        send(`${label}: đang tải “${f.name}”…`);
        await downloadDriveFile(f.id, staged);
        await importer(staged);
        manifest[key] = manifest[key] || {};
        manifest[key][f.name] = { id: f.id, at: new Date().toISOString() };
        fs.writeFileSync(syncManifestPath(), JSON.stringify(manifest, null, 2));
        existingNames.add(normSyncName(baseName));
        summary[kind].added++;
        send(`${label}: ✓ đã thêm mới “${f.name}”`);
      } catch (err) {
        summary.errors.push(`${f.name}: ${err.message || err}`);
        send(`${label}: ✗ lỗi “${f.name}” — ${err.message || err}`);
      } finally {
        try { fs.unlinkSync(staged); } catch { /* ignore */ }
      }
    }
  };
  await category('PSD', 'PSD (template)', /\.psd$/i,
    new Set(readTemplateDir(userTemplatesDir(), 'user').map((t) => normSyncName(t.name))),
    (p) => importOnePsd(p), 'psd');
  await category('BIA', 'BIA (mẫu bìa)', /\.psd$/i,
    new Set(readTemplateDir(userCoversDir(), 'cover').map((t) => normSyncName(t.name))),
    (p) => importOneCoverPsd(p), 'bia');
  await category('TYPO', 'TYPO', /\.png$/i,
    new Set(readTypoIndex().map((t) => normSyncName(t.name))),
    async (p) => { await addTypoFiles([p]); }, 'typo');
  send(`Hoàn tất: PSD +${summary.psd.added} mới (bỏ qua ${summary.psd.skipped} đã có) · BIA +${summary.bia.added} mới (bỏ qua ${summary.bia.skipped}) · TYPO +${summary.typo.added} mới (bỏ qua ${summary.typo.skipped}).`);
  return summary;
}

ipcMain.handle('app:get-sync-settings', async () => {
  // Only whether a folder is configured — the link itself is never
  // sent back to the UI once it has been saved.
  return { configured: !!storedSyncFolderId().id };
});
ipcMain.handle('app:set-sync-folder', async (_e, url) => {
  const id = parseDriveFolderId(url);
  if (!id) return { ok: false, error: 'Không nhận ra liên kết. Hãy dán liên kết thư mục dạng drive.google.com/drive/folders/…' };
  writeSyncFolderId(id);
  return { ok: true };
});
ipcMain.handle('app:run-sync', async () => {
  try {
    return await runSync((line) => { try { win.webContents.send('app:sync-progress', line); } catch { /* window gone */ } });
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
});

ipcMain.handle('app:spread-size', async (_e, project) => spreadSizePx(project || session.project));

app.whenReady().then(() => {
  initLibraryCipher();
  createWindow();
  // Verify the licence in the background; the cached verdict covers
  // the app until this completes.
  setTimeout(() => { license.refreshLicense().catch(() => {}); }, 1500);
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
