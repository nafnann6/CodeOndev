import fs from 'node:fs';
import { applyPinnedAcpPatch, PINNED_ARCHIVE } from './acp-patch.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { spawnSync } from 'node:child_process';

// Only these trees come from the BB archive. Native modules belong to Linux.
const distributions = ['app/dist', 'server/dist', 'host-daemon/dist', 'dist'];
function matches(target, inventory) {
  try {
    const names = ['package.json'];
    for (const dir of distributions) {
      for (const entry of fs.readdirSync(path.join(target, dir), { recursive: true, withFileTypes: true })) {
        if (entry.isDirectory()) continue;
        if (!entry.isFile()) return false;
        names.push(path.relative(target, path.join(entry.parentPath, entry.name)));
      }
    }
    return names.length === Object.keys(inventory).length && names.every(name =>
      crypto.createHash('sha256').update(fs.readFileSync(path.join(target, name))).digest('hex') === inventory[name]);
  } catch { return false; }
}

// Upgrade the one installed BB package, retaining its ARM64 native dependencies.
export function installBundledBb({ source = '/opt/ondev', target = '/usr/local/lib/node_modules/bb-app', diagnosticPatch = applyPinnedAcpPatch } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'bb-runtime.json'), 'utf8'));
  if (diagnosticPatch === applyPinnedAcpPatch && manifest.sha256 !== PINNED_ARCHIVE) {
    throw new Error('ACP diagnostic requires the pinned BB archive');
  }
  // APK asset extraction changes timestamps. Source and dist are a single
  // verified bundle, so make its prebuilt frontend current before BB loads it.
  const appBundle = path.join(source, 'vendor/play-review/dist/app.js');
  const now = new Date();
  fs.utimesSync(appBundle, now, now);
  const stamp = path.join(target, '.ondev-build.json');
  let installed;
  try { installed = JSON.parse(fs.readFileSync(stamp, 'utf8')); } catch { /* first bundled update */ }
  const patch = dir => diagnosticPatch({ source, target: dir, manifest });
  if (!fs.existsSync(path.join(target, 'node_modules'))) throw new Error('Installed BB native dependencies are missing');
  // Legacy installations may have no release marker. Check their actual
  // package requirements before reusing the Linux-provided native modules.
  const runtime = JSON.parse(fs.readFileSync(path.join(source, 'linux-runtime.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
  if (pkg.name !== 'bb-app' || Object.entries(runtime.bbPackage).some(([key, value]) => !isDeepStrictEqual(pkg[key], value))) {
    throw new Error('Installed BB Linux runtime dependencies mismatch');
  }
  const archive = path.join(source, 'bb-runtime.tar.gz.bin');
  const digest = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  if (digest !== manifest.sha256) throw new Error('Bundled BB archive checksum mismatch');
  const inventory = JSON.parse(fs.readFileSync(path.join(source, 'bb-files.json'), 'utf8'));
  if (installed?.sha256 === manifest.sha256 && matches(target, inventory)) {
    return { ...patch(target), detail: manifest.sourceCommit };
  }
  // Validate all bytes, including the diagnostic patch, before replacing
  // anything in the installed package. Never unpack over the embedded BB.
  const staging = fs.mkdtempSync(path.join(target, '.ondev-stage-'));
  try {
    const extracted = spawnSync('tar', ['-xzf', archive, '-C', staging], { encoding: 'utf8', timeout: 180000 });
    if (extracted.status !== 0) throw new Error('Bundled BB extraction failed: ' + (extracted.stderr || extracted.error?.message || extracted.status));
    patch(staging);
    if (!matches(staging, inventory)) throw new Error('Installed BB payload mismatch');
    fs.rmSync(stamp, { force: true });
    for (const dir of distributions) {
      const dest = path.join(target, dir);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.rmSync(dest, { recursive: true, force: true });
      fs.renameSync(path.join(staging, dir), dest);
    }
    for (const file of ['package.json', '.ondev-acp-diagnostic.json']) {
      if (fs.existsSync(path.join(staging, file))) fs.renameSync(path.join(staging, file), path.join(target, file));
    }
    fs.writeFileSync(stamp, JSON.stringify(manifest) + '\n');
    return { changed: true, detail: manifest.sourceCommit };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
