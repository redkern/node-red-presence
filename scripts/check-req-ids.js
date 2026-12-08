'use strict';

const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const spec = fs.readFileSync(path.join(root, 'docs/spec.md'), 'utf8');
const ids = new Set(spec.match(/\bPRS-[A-Z]+-\d+\b/g));
const sources = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(js|md|html)$/.test(entry.name)) sources.push(full);
  }
}

walk(root);
const referenced = new Map();
for (const file of sources) {
  for (const id of fs.readFileSync(file, 'utf8').match(/\bPRS-[A-Z]+-\d+\b/g) || []) {
    if (!referenced.has(id)) referenced.set(id, new Set());
    referenced.get(id).add(path.relative(root, file));
  }
}

const unknown = [...referenced.keys()].filter((id) => !ids.has(id));
for (const id of unknown) console.error(`unknown requirement ID: ${id}`);
if (unknown.length) process.exit(1);
console.log(`requirements check: ${ids.size} IDs in spec`);
