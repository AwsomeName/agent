#!/usr/bin/env node
'use strict';
// Vendors a pinned node-pty build into src/vendor/node-pty, keeping only the
// Unix prebuilds (Windows has no persistent terminal and its binaries are huge).
// Usage: node scripts/vendor-node-pty.js [path/to/node-pty-<version>.tgz]
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const VERSION = '1.2.0-beta.15';
const INTEGRITY = 'sha512-vORSzHXi4Ofl7HemVWpuudLqCPdaQb4LfpRCUpE5HPxhp4JYscl8zZwxh11p26v2wvW24WMwnMfLjhRLixrfxA==';
const PLATFORMS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];
const DEST = path.resolve(__dirname, '..', 'src', 'vendor', 'node-pty');

function copyJs(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    if (entry.isDirectory()) copyJs(src, path.join(to, entry.name));
    else if (entry.name.endsWith('.js')) fs.copyFileSync(src, path.join(to, entry.name));
  }
}

function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vendor-node-pty-'));
  let tarball = process.argv[2] && path.resolve(process.argv[2]);
  if (!tarball) {
    execFileSync('npm', ['pack', `node-pty@${VERSION}`, '--pack-destination', work], { stdio: 'inherit' });
    tarball = path.join(work, `node-pty-${VERSION}.tgz`);
  }
  const digest = `sha512-${crypto.createHash('sha512').update(fs.readFileSync(tarball)).digest('base64')}`;
  if (digest !== INTEGRITY) throw new Error(`integrity mismatch for ${tarball}: ${digest}`);

  const extract = path.join(work, 'x');
  fs.mkdirSync(extract);
  execFileSync('tar', ['xzf', tarball, '-C', extract]);
  const pkg = path.join(extract, 'package');

  fs.rmSync(DEST, { recursive: true, force: true });
  copyJs(path.join(pkg, 'lib'), path.join(DEST, 'lib'));
  for (const file of ['package.json', 'LICENSE']) {
    fs.copyFileSync(path.join(pkg, file), path.join(DEST, file));
  }
  for (const platform of PLATFORMS) {
    const out = path.join(DEST, 'prebuilds', platform);
    fs.mkdirSync(out, { recursive: true });
    for (const file of ['pty.node', 'spawn-helper']) {
      const src = path.join(pkg, 'prebuilds', platform, file);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(out, file);
      fs.copyFileSync(src, dst);
      fs.chmodSync(dst, 0o755);
    }
  }
  fs.rmSync(work, { recursive: true, force: true });
  console.log(`vendored node-pty@${VERSION} -> ${path.relative(process.cwd(), DEST)}`);
}

main();
