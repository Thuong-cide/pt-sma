'use strict';
// CLI: convert a .snaplyalbum project to .ptsma.json
// Usage: node tools/convert-cli.js <in.snaplyalbum> <out.ptsma.json>
const fs = require('fs');
const { convertSnaply } = require('../src/convert');

const [inp, outp] = process.argv.slice(2);
if (!inp || !outp) { console.error('usage: convert-cli <in> <out>'); process.exit(1); }
const proj = JSON.parse(fs.readFileSync(inp, 'utf8'));
const { project, skipped } = convertSnaply(proj);
fs.writeFileSync(outp, JSON.stringify(project, null, 2));
console.log('wrote', outp, '| spreads:', project.spreads.length, '| assets:', project.assets.length, '| skipped pack layers:', skipped.length);
for (const s of skipped) console.log('  skipped spread', s.spreadIndex + 1, s.kind, s.name);
