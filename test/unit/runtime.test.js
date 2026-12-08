'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('runtime package exposes plugin entry', () => {
  assert.equal(typeof require('../../plugin'), 'function');
});
