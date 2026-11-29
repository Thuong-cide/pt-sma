'use strict';
/**
 * Minimal sfnt (TTF/OTF) family-name reader: parses the 'name' table
 * and returns the typographic family name (ID 16) or family (ID 1).
 * Works for TTF and OTF (CFF) since both keep a standard name table.
 */
function readU16(buf, off) { return buf.readUInt16BE(off); }
function readU32(buf, off) { return buf.readUInt32BE(off); }

function decodeName(buf, platformId, strOff, length) {
  const slice = buf.subarray(strOff, strOff + length);
  if (platformId === 3 || platformId === 0) {
    // UTF-16BE
    let out = '';
    for (let i = 0; i + 1 < slice.length; i += 2) out += String.fromCharCode((slice[i] << 8) | slice[i + 1]);
    return out;
  }
  return slice.toString('latin1');
}

function fontNames(buffer) {
  try {
    if (!buffer || buffer.length < 12) return null;
    // TTC collections: the first face's offset table starts at the
    // offset stored in the TTC header.
    let base = 0;
    if (buffer.toString('latin1', 0, 4) === 'ttcf') base = readU32(buffer, 12);
    const numTables = readU16(buffer, base + 4);
    let nameOff = -1;
    for (let i = 0; i < numTables; i++) {
      const rec = base + 12 + i * 16;
      const tag = buffer.toString('latin1', rec, rec + 4);
      if (tag === 'name') { nameOff = readU32(buffer, rec + 8); break; }
    }
    if (nameOff < 0) return null;
    const count = readU16(buffer, nameOff + 2);
    const storageOff = nameOff + readU16(buffer, nameOff + 4);
    // Name IDs wanted: 16 typographic family, 1 family, 4 full name,
    // 6 PostScript name (what PSD type layers reference).
    const best = new Map();
    for (let i = 0; i < count; i++) {
      const rec = nameOff + 6 + i * 12;
      const platformId = readU16(buffer, rec);
      const nameId = readU16(buffer, rec + 6);
      if (nameId !== 16 && nameId !== 1 && nameId !== 4 && nameId !== 6) continue;
      const length = readU16(buffer, rec + 8);
      const offset = readU16(buffer, rec + 10);
      const value = decodeName(buffer, platformId, storageOff + offset, length).trim();
      if (!value) continue;
      // Prefer Windows (3) records, then Unicode (0), then Mac (1)
      const rank = platformId === 3 ? 0 : platformId === 0 ? 1 : 2;
      const cur = best.get(nameId);
      if (!cur || rank < cur.rank) best.set(nameId, { value, rank });
    }
    const family = (best.get(16) || best.get(1) || {}).value || null;
    if (!family && !best.has(6)) return null;
    return {
      family,
      fullName: (best.get(4) || {}).value || null,
      postScript: (best.get(6) || {}).value || null,
    };
  } catch {
    return null;
  }
}

function fontFamily(buffer) {
  const names = fontNames(buffer);
  return names ? names.family : null;
}

module.exports = { fontFamily, fontNames };
