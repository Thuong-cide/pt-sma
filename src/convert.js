'use strict';
/**
 * Convert a Snaply Album project (.snaplyalbum, schema v6) into the open
 * PT SMA format (.ptsma.json, schema 1).
 *
 * - Photo and text layers are carried over losslessly (geometry, crop
 *   transform, text properties).
 * - element/typo layers belong to Snaply's encrypted packs; they cannot be
 *   read and are reported in `skipped` so the UI can list them honestly.
 * - Asset paths are rewritten relative to the library root (the share's
 *   "LÀM VIỆC" folder) so a project opens on both Mac and Windows; each
 *   machine maps rootId -> its own local path in settings (M2). The
 *   original absolute path is kept in `sourcePath` for relinking.
 */
const crypto = require('crypto');

function deriveRelPath(originalPath) {
  if (!originalPath) return null;
  const norm = String(originalPath).replace(/\\/g, '/');
  const marker = '/LÀM VIỆC/';
  const idx = norm.indexOf(marker);
  if (idx >= 0) return { rootId: 'network-lib', relPath: norm.slice(idx + marker.length) };
  const parts = norm.split('/').filter(Boolean);
  return { rootId: null, relPath: parts.slice(-3).join('/') };
}

function convertSnaply(proj) {
  const skipped = [];
  const assets = (proj.assets || []).map((a) => {
    const rel = deriveRelPath(a.originalPath);
    return {
      id: a.id,
      rootId: rel ? rel.rootId : null,
      relPath: rel ? rel.relPath : null,
      fileName: a.fileName || null,
      sourcePath: a.originalPath || null,
      width: a.width || null,
      height: a.height || null,
      sizeBytes: a.sizeBytes || null,
      hash: a.hash || null,
    };
  });

  const spreads = [...(proj.spreads || [])]
    .sort((a, b) => (a.index || 0) - (b.index || 0))
    .map((s, i) => {
      const layers = [];
      for (const l of s.layers || []) {
        if (l.kind === 'photo') {
          layers.push({
            id: l.id, kind: 'photo', name: l.name || '',
            x: l.x, y: l.y, width: l.width, height: l.height,
            rotation: l.rotation || 0, opacity: l.opacity == null ? 1 : l.opacity,
            visible: l.visible !== false, locked: !!l.locked,
            assetId: l.assetId,
            imageTransform: l.imageTransform || { zoom: 1, offsetX: 0, offsetY: 0, rotation: 0, flipX: false, flipY: false },
          });
        } else if (l.kind === 'text') {
          layers.push({
            id: l.id, kind: 'text', name: l.name || '',
            x: l.x, y: l.y, width: l.width, height: l.height,
            rotation: l.rotation || 0, opacity: l.opacity == null ? 1 : l.opacity,
            visible: l.visible !== false, locked: !!l.locked,
            text: l.text || '', fontFamily: l.fontFamily || '',
            fontSize: l.fontSize || 32, fontWeight: l.fontWeight || 400,
            fontStyle: l.fontStyle || 'normal',
            fillColor: l.fillColor || '#000000',
            fillOpacity: l.fillOpacity == null ? 1 : l.fillOpacity,
            textAlign: (l.textAlign || 'left').trim(),
            lineHeight: l.lineHeight || 1.2,
            letterSpacing: l.letterSpacing || 0,
            uppercase: !!l.uppercase,
          });
        } else if (l.kind === 'shape') {
          layers.push({
            id: l.id, kind: 'shape', name: l.name || '',
            x: l.x, y: l.y, width: l.width, height: l.height,
            rotation: l.rotation || 0, opacity: l.opacity == null ? 1 : l.opacity,
            visible: l.visible !== false, locked: !!l.locked,
            fillColor: l.fillColor || '#000000',
          });
        } else {
          skipped.push({ spreadIndex: i, kind: l.kind, name: l.name || '' });
        }
      }
      return {
        id: s.id || crypto.randomUUID(),
        index: i,
        name: s.name || `Spread ${i + 1}`,
        backgroundColor: s.backgroundColor || (proj.album && proj.album.backgroundColor) || '#ffffff',
        layers,
      };
    });

  return {
    project: {
      schemaVersion: 1,
      format: 'ptsma',
      id: proj.id || crypto.randomUUID(),
      name: proj.name || 'Album',
      customer: proj.customer || '',
      createdAt: proj.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      source: 'snaply-import',
      album: {
        unit: 'cm',
        pageWidth: proj.album ? proj.album.pageWidth : 30,
        pageHeight: proj.album ? proj.album.pageHeight : 30,
        dpi: proj.album ? proj.album.dpi || 300 : 300,
        bleed: proj.album ? proj.album.bleed || 0 : 0,
        safeZone: proj.album ? proj.album.safeZone || 0.5 : 0.5,
        albumType: 'spread',
        backgroundColor: (proj.album && proj.album.backgroundColor) || '#ffffff',
      },
      assets,
      spreads,
    },
    skipped,
  };
}

module.exports = { convertSnaply, deriveRelPath };
