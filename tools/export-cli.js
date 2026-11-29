'use strict';
// CLI: export all spreads of a .ptsma.json project to JPGs.
// Usage: node tools/export-cli.js <project.ptsma.json> <photosDir> <outDir> [outWidth]
const fs = require('fs');
const path = require('path');
const { renderSpread } = require('../src/export-engine');

async function main() {
  const [projPath, photosDir, outDir, outWidthArg] = process.argv.slice(2);
  if (!projPath || !photosDir || !outDir) { console.error('usage: export-cli <project> <photosDir> <outDir> [outWidth]'); process.exit(1); }
  const project = JSON.parse(fs.readFileSync(projPath, 'utf8'));
  fs.mkdirSync(outDir, { recursive: true });
  const byId = new Map(project.assets.map((a) => [a.id, a]));
  const resolve = (assetId) => {
    const direct = path.join(photosDir, `${assetId}.jpg`);
    if (fs.existsSync(direct)) return direct;
    const a = byId.get(assetId);
    if (a && a.fileName) {
      const byName = path.join(photosDir, a.fileName);
      if (fs.existsSync(byName)) return byName;
    }
    return null;
  };
  const outWidth = outWidthArg ? parseInt(outWidthArg, 10) : undefined;
  for (const spread of project.spreads) {
    const t0 = Date.now();
    const { buffer, missing, width, height } = await renderSpread(project, spread, resolve, { outWidth });
    const name = `spread-${String(spread.index + 1).padStart(2, '0')}.jpg`;
    fs.writeFileSync(path.join(outDir, name), buffer);
    console.log('wrote', name, `${width}x${height}`, Math.round(buffer.length / 1024), 'KB', `${Date.now() - t0}ms`, missing.length ? `MISSING: ${missing.join(',')}` : '');
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
