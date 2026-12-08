'use strict';

const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const errors = [];
const html = fs.readFileSync(path.join(root, 'plugin.html'), 'utf8');
for (const script of Array.from(html.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g)).map((match) => match[1].trim())) {
  if (!/\(function \(\) \{\s*"use strict";/.test(script)) errors.push('plugin script must be an IIFE in strict mode');
  if (/https?:\/\//.test(script) || /cdn\.|unpkg\.com|jsdelivr/.test(script)) errors.push('external resource is not allowed');
  if (/localStorage|sessionStorage/.test(script)) errors.push('browser storage is not used');
}
const en = JSON.parse(fs.readFileSync(path.join(root, 'plugins/locales/en-US/presence.json'), 'utf8'));
const uk = JSON.parse(fs.readFileSync(path.join(root, 'plugins/locales/uk/presence.json'), 'utf8'));
for (const catalog of [en, uk]) {
  if (!catalog.sidebar?.label) errors.push('missing sidebar label');
}
const used = new Set(Array.from(html.matchAll(/\bt\("([A-Za-z0-9_.]+)"/g)).map((match) => match[1]));
function lookup(obj, key) { return key.split('.').reduce((node, part) => node && node[part], obj); }
for (const key of used) if (lookup(en.sidebar, key) === undefined) errors.push(`missing en-US key sidebar.${key}`);
for (const key of used) if (lookup(uk.sidebar, key) === undefined) errors.push(`missing uk key sidebar.${key}`);
if (errors.length) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
} else console.log('editor ok');
