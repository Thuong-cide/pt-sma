'use strict';
/**
 * Minimal EXIF capture-time reader. Given the EXIF payload of a JPEG /
 * TIFF / WebP (as sharp's metadata returns it in `meta.exif`, possibly
 * still carrying the JPEG "Exif\0\0" preamble), return the capture
 * time as epoch milliseconds, or null when no date tag exists.
 *
 * Looks for DateTimeOriginal (EXIF IFD tag 0x9003) first, then the
 * IFD0 DateTime (0x0132). The naive camera wall-clock is interpreted
 * as UTC purely so values stay mutually comparable for sorting —
 * every photo of a job goes through the same conversion.
 */
function parseExifDate(buf) {
  if (!buf || buf.length < 16) return null;
  let off = 0;
  // JPEG APP1 preamble "Exif\0\0"
  if (buf[0] === 0x45 && buf[1] === 0x78 && buf[2] === 0x69 && buf[3] === 0x66) off = 6;
  // TIFF header: byte order + magic 42 + offset of IFD0.
  const le = buf[off] === 0x49 && buf[off + 1] === 0x49; // 'II'
  const be = buf[off] === 0x4d && buf[off + 1] === 0x4d; // 'MM'
  if (!le && !be) return null;
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  if (u16(off + 2) !== 42) return null;
  const tiff = off;
  const inRange = (o, n) => o >= 0 && o + n <= buf.length;

  function readAscii(valueOff, count) {
    if (!inRange(valueOff, count)) return null;
    let s = '';
    for (let i = 0; i < count; i++) {
      const c = buf[valueOff + i];
      if (c === 0) break;
      s += String.fromCharCode(c);
    }
    return s;
  }

  function parseDateStr(s) {
    if (!s) return null;
    const m = /^(\d{4}):(\d{2}):(\d{2})[ ](\d{2}):(\d{2}):(\d{2})/.exec(s.trim());
    if (!m) return null;
    const [, y, mo, d, h, mi, se] = m.map(Number);
    if (!y || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return Date.UTC(y, mo - 1, d, h, mi, se);
  }

  // Walk one IFD; returns { dateStr?, exifIfdOff? }.
  function scanIfd(ifdOff, wantedTags) {
    const out = {};
    if (!inRange(ifdOff, 2)) return out;
    const count = u16(ifdOff);
    for (let i = 0; i < count; i++) {
      const entry = ifdOff + 2 + i * 12;
      if (!inRange(entry, 12)) break;
      const tag = u16(entry);
      const type = u16(entry + 2);
      const num = u32(entry + 4);
      if (tag === 0x8769) { // ExifIFD pointer (LONG, inline)
        out.exifIfdOff = tiff + u32(entry + 8);
        continue;
      }
      if (!wantedTags.includes(tag)) continue;
      if (type !== 2) continue; // ASCII only
      const total = num;
      const valueOff = total <= 4 ? entry + 8 : tiff + u32(entry + 8);
      const s = readAscii(valueOff, total);
      if (s) out.dateStr = s;
    }
    return out;
  }

  try {
    const ifd0Off = tiff + u32(tiff + 4);
    const ifd0 = scanIfd(ifd0Off, [0x0132]);
    if (ifd0.exifIfdOff) {
      const exif = scanIfd(ifd0.exifIfdOff, [0x9003, 0x9004]);
      const t = parseDateStr(exif.dateStr);
      if (t != null) return t;
    }
    return parseDateStr(ifd0.dateStr);
  } catch {
    return null;
  }
}

module.exports = { parseExifDate };
