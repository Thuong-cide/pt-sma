'use strict';
// CLI: export a .ptsma.json project to a single PDF (one page per spread).
// Usage: node tools/pdf-cli.js <project.ptsma.json> <photosDir> <out.pdf> [bleedCm]
const fs = require('fs');
const path = require('path');
const { exportPdf } = require('../src/pdf-export');

async function main() {
  const [projPath, photosDir, outPdf, bleedArg] = process.argv.slice(2);
  if (!projPath || !photosDir || !outPdf) { console.error('usage: pdf-cli <project> <photosDir> <out.pdf> [bleedCm]'); process.exit(1); }
  const project = JSON.parse(fs.readFileSync(projPath, 'utf8'));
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
  const bleedCm = bleedArg ? parseFloat(bleedArg) : 0;
  const t0 = Date.now();
  const buffer = await exportPdf(project, resolve, {
    bleedCm,
    onProgress: (done, total) => console.log(`rendered spread ${done}/${total}`),
  });
  fs.mkdirSync(path.dirname(path.resolve(outPdf)), { recursive: true });
  fs.writeFileSync(outPdf, buffer);
  console.log('wrote', outPdf, Math.round(buffer.length / 1024), 'KB', `bleed=${bleedCm}cm`, `${Date.now() - t0}ms`);
}
main().catch((e) => { console.error(e); process.exit(1); });
