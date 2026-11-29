'use strict';
// CLI: import a PSD album design as a PT SMA template folder.
// Usage: node tools/psd-cli.js <file.psd> <outDir> [OldName=PHOTO_1 ...]
// Writes plate-N.png / mask-N.png and a template.json into outDir.
const fs = require('fs');
const path = require('path');
const { importPsd } = require('../src/psd-import');

async function main() {
  const [psdPath, outDir, ...pairs] = process.argv.slice(2);
  if (!psdPath || !outDir) {
    console.error('usage: node tools/psd-cli.js <file.psd> <outDir> [OldName=PHOTO_1 ...]');
    process.exit(1);
  }
  const rename = {};
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq <= 0) { console.error('bad rename pair (expected Old=New):', pair); process.exit(1); }
    rename[pair.slice(0, eq)] = pair.slice(eq + 1);
  }

  const result = await importPsd(psdPath, { rename });
  fs.mkdirSync(outDir, { recursive: true });

  let plateCount = 0;
  const items = result.items.map((item) => {
    if (item.type === 'plate') {
      plateCount += 1;
      const file = `plate-${plateCount}.png`;
      fs.writeFileSync(path.join(outDir, file), item.png);
      return { type: 'plate', file };
    }
    if (item.type === 'slot') {
      let mask = null;
      if (item.maskPng) {
        mask = `mask-${item.index}.png`;
        fs.writeFileSync(path.join(outDir, mask), item.maskPng);
      }
      return {
        type: 'slot', index: item.index,
        x: item.x, y: item.y, width: item.width, height: item.height, maskFile: mask,
      };
    }
    return {
      type: 'text', name: item.name, text: item.text,
      x: item.x, y: item.y, width: item.width, height: item.height,
    };
  });

  const template = {
    format: 'ptsma-template',
    version: 1,
    name: result.name,
    canvas: { width: result.widthPx, height: result.heightPx },
    album: {
      pageWidth: result.pageWidthCm,
      pageHeight: result.pageHeightCm,
      dpi: result.dpi,
      backgroundColor: '#ffffff',
    },
    items,
  };
  fs.writeFileSync(path.join(outDir, 'template.json'), JSON.stringify(template, null, 2));

  console.log(`canvas ${result.widthPx}x${result.heightPx} @ ${result.dpi} dpi` +
    ` -> page ${result.pageWidthCm}x${result.pageHeightCm} cm`);
  for (const item of items) {
    if (item.type === 'plate') console.log('  plate', item.file);
    else if (item.type === 'slot') console.log(`  slot PHOTO_${item.index} x=${item.x} y=${item.y} ${item.width}x${item.height} mask=${item.maskFile || 'none'}`);
    else console.log(`  text ${item.name} ${JSON.stringify(item.text.slice(0, 40))}`);
  }
  console.log('wrote', path.join(outDir, 'template.json'));
}

main().catch((e) => { console.error(e); process.exit(1); });
