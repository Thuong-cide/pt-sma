'use strict';
/**
 * PT SMA — at-rest encryption for the studio library on user
 * machines (templates, covers, typos, preview samples, thumbs,
 * logo). Files are AES-256-GCM encrypted in place under a per-
 * machine key (the key itself is stored wrapped by the OS keychain
 * via Electron safeStorage — that part lives in main.js). Copying
 * the library folders to another machine yields unusable blobs:
 * the key never leaves the original machine's keychain.
 *
 * The engine and preview code keep reading plain file paths; this
 * module maps an encrypted library path to a decrypted temp file
 * for the duration of the session (temp dir is wiped on quit and
 * on next start).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAGIC = Buffer.from('PTSMAENC1', 'utf8');
const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;

function generateKey() { return crypto.randomBytes(32); }

function encryptBuffer(key, buf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(buf), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), data]);
}
function isEncryptedBuffer(buf) {
  return !!buf && buf.length > MAGIC.length + 28 && buf.subarray(0, MAGIC.length).equals(MAGIC);
}
function decryptBuffer(key, buf) {
  if (!isEncryptedBuffer(buf)) throw new Error('not an encrypted buffer');
  const iv = buf.subarray(MAGIC.length, MAGIC.length + 12);
  const tag = buf.subarray(MAGIC.length + 12, MAGIC.length + 28);
  const data = buf.subarray(MAGIC.length + 28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

function createLibraryCipher({ key, roots, tmpDir }) {
  const dirRoots = roots.filter((r) => !IMAGE_EXT.test(r)).map((r) => path.normalize(r));
  const fileRoots = roots.filter((r) => IMAGE_EXT.test(r)).map((r) => path.normalize(r));
  const cache = new Map();

  function isLibraryPath(p) {
    if (!p) return false;
    const n = path.normalize(String(p));
    if (fileRoots.includes(n)) return true;
    return dirRoots.some((r) => n.startsWith(r + path.sep));
  }
  function isEncryptedFile(p) {
    try {
      const fd = fs.openSync(p, 'r');
      const b = Buffer.alloc(MAGIC.length);
      fs.readSync(fd, b, 0, MAGIC.length, 0);
      fs.closeSync(fd);
      return b.equals(MAGIC);
    } catch { return false; }
  }
  function encryptFileInPlace(p) {
    try {
      if (!fs.existsSync(p) || isEncryptedFile(p)) return false;
      fs.writeFileSync(p, encryptBuffer(key, fs.readFileSync(p)));
      return true;
    } catch { return false; }
  }
  // Encrypt every still-plain image in the library roots (used to
  // migrate libraries created by older versions). Returns count.
  function encryptTree() {
    let n = 0;
    const walk = (d) => {
      let entries = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else if (IMAGE_EXT.test(e.name) && encryptFileInPlace(f)) n += 1;
      }
    };
    for (const r of dirRoots) walk(r);
    for (const f of fileRoots) if (encryptFileInPlace(f)) n += 1;
    return n;
  }
  // Map a (possibly encrypted) library path to a readable path:
  // plain files pass through; encrypted files are decrypted to the
  // session temp dir (cached by path+mtime+size).
  function resolveForRead(p) {
    if (!p || !isLibraryPath(p) || !fs.existsSync(p) || !isEncryptedFile(p)) return p;
    const st = fs.statSync(p);
    const ck = `${p}|${st.mtimeMs}|${st.size}`;
    if (cache.has(ck)) return cache.get(ck);
    let plain;
    try { plain = decryptBuffer(key, fs.readFileSync(p)); } catch { return p; }
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmp = path.join(tmpDir, `${crypto.createHash('sha1').update(ck).digest('hex')}${path.extname(p) || '.bin'}`);
    try { fs.writeFileSync(tmp, plain); } catch { return p; }
    cache.set(ck, tmp);
    return tmp;
  }
  function readDecrypted(p) { return fs.readFileSync(resolveForRead(p)); }
  function clearTmp() {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
    cache.clear();
  }
  return {
    isLibraryPath, isEncryptedFile, encryptFileInPlace, encryptTree,
    resolveForRead, readDecrypted, clearTmp,
    encryptBuffer: (b) => encryptBuffer(key, b),
    decryptBuffer: (b) => decryptBuffer(key, b),
  };
}

module.exports = { MAGIC, IMAGE_EXT, generateKey, encryptBuffer, decryptBuffer, isEncryptedBuffer, createLibraryCipher };
