'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const lock = require('../package-lock.json');
const out = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8' }));
const files = out[0].files.map((file) => file.path);
const errors = [];
const allowed = [
  /^lib\//,
  /^locales\/(?:en-US|uk)\//,
  /^docs\/spec\.md$/,
  /^(README|CHANGELOG)\.md$/,
  /^LICENSE$/,
  /^SECURITY\.md$/,
  /^package\.json$/,
  /^plugin\.js$/,
  /^plugin\.html$/,
  /^scripts\/(?:check-editor|check-req-ids|check-pack|check-release)\.js$/
];
for (const file of files) {
  if (!allowed.some((pattern) => pattern.test(file))) errors.push(`file not allowed in tarball: ${file}`);
  if (/(^|\/)(node_modules|\.git|coverage|reports)(\/|$)|\.env/.test(file)) errors.push(`forbidden file: ${file}`);
}
for (const required of ['plugin.js', 'plugin.html', 'lib/runtime.js', 'lib/state.js', 'locales/en-US/plugin.json', 'locales/uk/plugin.json', 'LICENSE', 'package.json']) {
  if (!files.includes(required)) errors.push(`missing ${required}`);
}
if (pkg.name !== '@redkern/node-red-presence') errors.push('wrong package name');
if (pkg.version !== lock.version || pkg.version !== lock.packages?.['']?.version) errors.push('package and lockfile versions differ');
if (pkg['node-red']?.nodes) errors.push('presence must not register node types');
if (pkg['node-red']?.version !== '>=4.1.0 <6.0.0') errors.push('wrong Node-RED version range');
if (pkg.engines?.node !== '^22 || ^24 || >=26') errors.push('wrong Node.js range');
if (!pkg.keywords?.includes('node-red')) errors.push('missing node-red keyword');
if (pkg.license !== 'Apache-2.0' || pkg.publishConfig?.access !== 'public') errors.push('package metadata');
if (pkg.repository?.url !== 'git+https://github.com/redkern/node-red-presence.git') errors.push('repository URL');
if (pkg.peerDependencies || pkg.optionalDependencies) errors.push('peer and optional dependencies are not allowed');
if (pkg.dependencies['@redkern/node-red-kit'] !== '^1.5.1') errors.push('kit dependency must be ^1.5.1');
if (pkg.scripts?.install || pkg.scripts?.preinstall || pkg.scripts?.postinstall) errors.push('install hooks are not allowed');
if (!fs.existsSync(path.join(root, 'LICENSE'))) errors.push('missing LICENSE');

if (errors.length) {
  process.stderr.write(`${errors.join('\n')}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`pack ok: ${files.length} files\n`);
}
