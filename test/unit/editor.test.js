'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('adding a node to a conflicted tab sends a dirty heartbeat and warns once', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../plugin.html'), 'utf8');
  const script = html.match(/<script type="text\/javascript">([\s\S]*?)<\/script>/)[1];
  const events = new Map();
  const subscriptions = new Map();
  const nodes = [];
  const notifications = [];
  const requests = [];
  const timers = [];
  const element = {};
  for (const method of ['appendTo', 'text', 'attr', 'hide', 'show', 'insertBefore', 'prependTo', 'on',
    'empty', 'addClass', 'toggleClass', 'prop', 'children', 'parent', 'css']) element[method] = () => element;
  element.length = 1;
  const $ = () => element;
  $.getJSON = () => ({
    done(fn) {
      fn({ sessions: [], claims: [] });
      return this;
    },
    fail() { return this; }
  });
  $.ajax = (request) => {
    requests.push(request);
    return { done() { return this; }, fail() { return this; } };
  };
  const RED = {
    _: (key) => key,
    settings: { user: { username: 'alice' } },
    user: { hasPermission: () => true },
    plugins: { registerPlugin(_name, plugin) { plugin.onadd(); } },
    workspaces: { active: () => 'tab-1' },
    view: { reveal() {} },
    nodes: {
      eachWorkspace(fn) { fn({ id: 'tab-1', label: 'Test' }); },
      eachNode(fn) { nodes.forEach(fn); },
      eachConfig() {},
      node(id) { return nodes.find((node) => node.id === id); }
    },
    sidebar: { addTab() {} },
    comms: { subscribe(topic, fn) { subscriptions.set(topic, fn); } },
    events: { on(event, fn) { events.set(event, fn); } },
    notify(message) { notifications.push(message); }
  };
  const crypto = { randomUUID: () => 'session-1' };
  vm.runInNewContext(script, {
    RED, $, crypto, window: { crypto },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    setInterval() { return 1; },
    clearInterval() {}
  });

  subscriptions.get('redkern/presence')('redkern/presence', {
    sessions: [{ username: 'bob', user: 'Bob', dirtyTabs: ['tab-1'] }],
    claims: []
  });
  nodes.push({ id: 'new-node', z: 'tab-1' });
  events.get('nodes:add')();
  events.get('nodes:change')();
  assert.equal(timers.length, 1);
  timers.splice(0).forEach((fn) => fn());
  const heartbeat = requests.filter((request) => request.url === 'redkern/presence/heartbeat').at(-1);
  assert.deepEqual(JSON.parse(heartbeat.data).dirtyTabs, ['tab-1']);
  assert.equal(notifications.filter((message) => message.endsWith('sidebar.firstChange')).length, 1);
  events.get('nodes:change')();
  timers.splice(0).forEach((fn) => fn());
  assert.equal(notifications.filter((message) => message.endsWith('sidebar.firstChange')).length, 1);
});
