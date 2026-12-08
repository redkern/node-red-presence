'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const errors = [];
const prerelease = /^\d+\.\d+\.\d+-(alpha|beta|rc)\.\d+$/.test(pkg.version);
if (!prerelease || process.env.ALLOW_PRERELEASE !== '1') {
  if (!prerelease) errors.push(`release version must be stable semver: ${pkg.version}`);
  else errors.push('pre-release versions require ALLOW_PRERELEASE=1');
}
const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
if (!changelog.includes(`## ${pkg.version} - `)) errors.push(`CHANGELOG.md has no entry for ${pkg.version}`);
for (const script of ['check-req-ids.js', 'check-editor.js', 'check-pack.js']) {
  try {
    execFileSync(process.execPath, [path.join(__dirname, script)], { stdio: 'pipe' });
  } catch (error) {
    errors.push(`${script}: ${String(error.stderr || error.message).trim()}`);
  }
}
try {
  execFileSync('npm', ['whoami'], { stdio: 'pipe' });
} catch {
  errors.push('npm login is unavailable');
}

if (errors.length) {
  process.stderr.write(`${errors.join('\n')}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`release ${pkg.version} ready for npm publish\n`);
}
