'use strict';
/**
 * PT SMA — RELEASE build pipeline (distribution builds only).
 *
 * Golden rule: the source in this folder stays CLEAN and readable —
 * it is the only source used for future upgrades. Hardening happens
 * exclusively on a throwaway copy in ../ptsma-release-stage/:
 *
 *   node tools/release-build.js <arm64|x64|win>
 *
 * Steps: stage a copy -> obfuscate the app's own JS -> package with
 * electron-builder (dir target) -> flip Electron fuses on the binary
 * -> archive into dist-release/. The sharp platform dance runs inside
 * the staged copy, so the dev node_modules is never touched.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const APP = path.resolve(__dirname, '..');
const STAGE = path.resolve(APP, '..', 'ptsma-release-stage');
// Release tooling (obfuscator, fuses, electron-builder) lives in its
// OWN prefix, never inside the staged tree: the app's package.json
// does not declare electron / electron-builder (normal builds run
// through npx), so an `npm install` inside the stage prunes them and
// their deps out of the copied node_modules as "extraneous" — that
// broke the pipeline on 2026-11-15 (builder bin missing, then
// "Cannot compute electron version"). Tools-prefix binaries are run
// by absolute path with the stage as cwd instead.
const TOOLS = path.resolve(APP, '..', 'ptsma-release-tools');
const OUT = path.join(APP, 'dist-release');
const VER = JSON.parse(fs.readFileSync(path.join(APP, 'package.json'), 'utf8')).version;

const TARGETS = {
  arm64: { cfg: 'build-release-arm64.json', args: ['--mac', '--arm64'], bundleDir: 'mac-arm64', exe: path.join('PT SMA.app'), keep: ['sharp-darwin-arm64', 'sharp-libvips-darwin-arm64'], archive: `PT-SMA-${VER}-release-arm64-mac.7z`, archiveKind: '7z-app' },
  x64: { cfg: 'build-release-x64.json', args: ['--mac', '--x64'], bundleDir: 'mac', exe: path.join('PT SMA.app'), keep: ['sharp-darwin-x64', 'sharp-libvips-darwin-x64'], archive: `PT-SMA-${VER}-release-x64-mac.7z`, archiveKind: '7z-app' },
  // fuses:false for win — CONFIRMED 2026-11-15 on the user's Windows
  // machine: the fuse-flipped exe never opens (SmartScreen, then
  // silence), the identical build without the flip opens fine.
  // Windows releases rely on obfuscation + Sheet licensing + the
  // encrypted library instead.
  win: { cfg: 'build-release-win.json', args: ['--win', '--x64'], bundleDir: 'win-unpacked', exe: 'PT SMA.exe', keep: ['sharp-win32-x64'], archive: `PT-SMA-${VER}-release-win.7z`, archiveKind: '7z-dir', fuses: false },
};

const OBFUSCATE_FILES = [
  'main.js', 'preload.js',
  'src/convert.js', 'src/export-engine.js', 'src/pdf-export.js', 'src/psd-import.js',
  'src/autodesign.js', 'src/font-name.js', 'src/license.js', 'src/libcrypto.js', 'src/renderer/app.js',
  'src/exif.js', 'src/focus.js', 'src/bgsig.js', 'src/spacing.js',
];

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited ${r.status}`);
}

function stage() {
  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(STAGE, { recursive: true });
  run('rsync', ['-a', '--exclude', 'node_modules', '--exclude', 'dist', '--exclude', 'dist-release',
    '--exclude', '.img-stash', '--exclude', 'tools', `${APP}/`, `${STAGE}/`], APP);
  console.log('copying node_modules (686 MB, takes a moment)...');
  // -r, not -a: this filesystem refuses ownership preservation.
  run('cp', ['-r', path.join(APP, 'node_modules'), path.join(STAGE, 'node_modules')], APP);
  run('chmod', ['-R', 'u+w', path.join(STAGE, 'node_modules')], APP);
  // Release-only tooling lives in the TOOLS prefix, never in the
  // staged tree and never in the clean source (see TOOLS note above).
  const builderBin = path.join(TOOLS, 'node_modules', '.bin', 'electron-builder');
  if (!fs.existsSync(builderBin)) {
    fs.mkdirSync(TOOLS, { recursive: true });
    run('npm', ['install', '--prefix', TOOLS, '--ignore-scripts',
      'javascript-obfuscator@4', '@electron/fuses@1', 'electron-builder@25.1.8'], APP);
  }
}

function obfuscate() {
  const bin = path.join(TOOLS, 'node_modules', '.bin', 'javascript-obfuscator');
  for (const rel of OBFUSCATE_FILES) {
    const file = path.join(STAGE, rel);
    if (!fs.existsSync(file)) { console.log(`skip (missing): ${rel}`); continue; }
    const tmp = `${file}.obf.js`;
    run(bin, [file, '--output', tmp,
      '--compact', 'true',
      '--string-array', 'true', '--string-array-encoding', 'base64', '--string-array-threshold', '0.75',
      '--identifier-names-generator', 'hexadecimal',
      '--rename-globals', 'false',
      '--control-flow-flattening', 'false',
      '--dead-code-injection', 'false',
      '--self-defending', 'false',
      '--numbers-to-expressions', 'false',
      '--transform-object-keys', 'false',
    ], STAGE);
    fs.renameSync(tmp, file);
    console.log(`obfuscated: ${rel}`);
  }
}

function stashSharp(keep) {
  const imgDir = path.join(STAGE, 'node_modules', '@img');
  const stash = path.join(STAGE, '.img-stash');
  fs.mkdirSync(stash, { recursive: true });
  for (const name of fs.readdirSync(imgDir)) {
    if (name !== 'colour' && !keep.includes(name)) {
      fs.renameSync(path.join(imgDir, name), path.join(stash, name));
    }
  }
}
function unstashSharp() {
  const imgDir = path.join(STAGE, 'node_modules', '@img');
  const stash = path.join(STAGE, '.img-stash');
  if (!fs.existsSync(stash)) return;
  for (const name of fs.readdirSync(stash)) fs.renameSync(path.join(stash, name), path.join(imgDir, name));
  fs.rmdirSync(stash);
}

function main() {
  const key = process.argv[2];
  const t = TARGETS[key];
  if (!t) { console.error('usage: release-build <arm64|x64|win>'); process.exit(2); }
  fs.mkdirSync(OUT, { recursive: true });
  stage();
  obfuscate();
  try {
    stashSharp(t.keep);
    run(path.join(TOOLS, 'node_modules', '.bin', 'electron-builder'),
      ['--config', t.cfg, ...t.args], STAGE);
  } finally { unstashSharp(); }
  const bundle = path.join(STAGE, 'dist', t.bundleDir);
  const exePath = path.join(bundle, t.exe);
  if (!fs.existsSync(exePath)) throw new Error(`packaged binary not found: ${exePath}`);
  // Targets with fuses:false (Windows, see TARGETS) never flip and
  // keep the standard archive name. RELEASE_NO_FUSES=1 forces an
  // obfuscation-only variant of a fused target, archived with a
  // -nofuse suffix for side-by-side testing.
  const forcedVariant = process.env.RELEASE_NO_FUSES === '1' && t.fuses !== false;
  const noFuses = forcedVariant || t.fuses === false;
  if (noFuses) {
    console.log(`SKIP fuse flip (${forcedVariant ? 'RELEASE_NO_FUSES=1' : 'target default'})`);
  } else {
    // flip-fuses.js resolves @electron/fuses from the TOOLS prefix
    // via NODE_PATH (the stage tree intentionally carries no tooling).
    fs.copyFileSync(path.join(APP, 'tools', 'flip-fuses.js'), path.join(STAGE, 'flip-fuses.js'));
    process.env.NODE_PATH = path.join(TOOLS, 'node_modules');
    run('node', [path.join(STAGE, 'flip-fuses.js'), exePath], STAGE);
    delete process.env.NODE_PATH;
  }
  const dest = path.join(OUT, forcedVariant ? t.archive.replace(/\.7z$/, '-nofuse.7z') : t.archive);
  fs.rmSync(dest, { force: true });
  const sevenZip = path.join(TOOLS, 'node_modules', '7zip-bin', 'linux', 'x64', '7za');
  if (t.archiveKind === '7z-app') {
    run(sevenZip, ['a', '-t7z', '-mx=7', dest, 'PT SMA.app'], bundle);
  } else {
    run(sevenZip, ['a', '-t7z', '-mx=7', dest, '.'], bundle);
  }
  console.log(`RELEASE READY: ${dest} (${(fs.statSync(dest).size / 1048576).toFixed(1)} MB)`);
}

main();
