'use strict';
/**
 * Flip Electron security fuses on a packaged binary (release only).
 * Usage: node tools/flip-fuses.js <path-to-.app-or-.exe>
 * Disables the Node backdoors (run-as-node, NODE_OPTIONS, --inspect),
 * enables embedded asar integrity validation and app-from-asar only.
 *
 * Notes: flipFuses needs the executable itself, so a macOS .app path
 * is resolved to Contents/MacOS/<CFBundleExecutable>. No ad-hoc
 * re-signing is requested: builds here are unsigned anyway and the
 * packaging host cannot run codesign.
 */
const fs = require('fs');
const path = require('path');
const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses');

function resolveBinary(target) {
  if (!fs.statSync(target).isDirectory()) return target;
  const plist = fs.readFileSync(path.join(target, 'Contents', 'Info.plist'), 'utf8');
  const m = plist.match(/CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/);
  if (!m) throw new Error('CFBundleExecutable not found in Info.plist');
  return path.join(target, 'Contents', 'MacOS', m[1]);
}

(async () => {
  const raw = process.argv[2];
  if (!raw) { console.error('usage: flip-fuses <path>'); process.exit(2); }
  const target = resolveBinary(raw);
  await flipFuses(target, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });
  console.log(`FUSES OK: ${target}`);
})().catch((e) => { console.error('FUSES FAILED:', e && e.message); process.exit(1); });
