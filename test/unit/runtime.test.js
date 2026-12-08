'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { changedTabs } = require('../../lib/runtime');

test('runtime package exposes plugin entry', () => {
  assert.equal(typeof require('../../plugin'), 'function');
});

test('deploy diff maps added, removed, moved and changed nodes to affected tabs', () => {
  const previous = [
    { id: 'tab-a', type: 'tab' },
    { id: 'tab-b', type: 'tab' },
    { id: 'moved', type: 'inject', z: 'tab-a' },
    { id: 'removed', type: 'debug', z: 'tab-b' }
  ];
  const event = {
    config: {
      flows: [
        { id: 'tab-a', type: 'tab' },
        { id: 'tab-b', type: 'tab' },
        { id: 'moved', type: 'inject', z: 'tab-b' },
        { id: 'changed', type: 'debug', z: 'tab-a' }
      ]
    },
    diff: { added: ['changed'], changed: ['moved'], removed: ['removed', 'tab-b'] }
  };
  assert.deepEqual(new Set(changedTabs(event, previous)), new Set(['tab-a', 'tab-b']));
});
