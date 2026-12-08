'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { start } = require('../../lib/runtime');

function fakeRED({ adminAuth = true, userDir } = {}) {
  const routes = new Map();
  const events = new Map();
  const log = {
    info() {},
    warn() {},
    error() {},
    addHandler(handler) {
      this.handler = handler;
    }
  };
  const RED = {
    settings: {
      ...(adminAuth ? { adminAuth: { type: 'credentials' } } : {}),
      userDir: userDir || os.tmpdir(),
      'redkern-presence': { enabled: true }
    },
    log,
    comms: { publish(topic, data) { RED.published = RED.published || []; RED.published.push({ topic, data }); } },
    auth: { needsPermission(permission) { return function (request, response, next) { next(); }; } },
    plugins: { registerPlugin() {} },
    events: {
      on(name, handler) { events.set(name, handler); },
      emit(name, value) { events.get(name)?.(value); }
    },
    httpAdmin: {
      get(route, ...handlers) { routes.set(`GET ${route}`, handlers); },
      post(route, ...handlers) { routes.set(`POST ${route}`, handlers); },
      delete(route, ...handlers) { routes.set(`DELETE ${route}`, handlers); }
    }
  };
  return { RED, routes, events };
}

async function invoke(routes, method, path, request) {
  const handlers = routes.get(`${method} ${path}`);
  assert.ok(handlers, `missing ${method} ${path}`);
  const response = new EventEmitter();
  response.statusCode = 200;
  response.headersSent = false;
  response.writableEnded = false;
  response.status = (code) => { response.statusCode = code; return response; };
  response.setHeader = () => {};
  response.type = () => response;
  response.send = (body) => { response.body = body; response.headersSent = true; response.writableEnded = true; };
  response.json = (body) => { response.body = body; response.headersSent = true; response.writableEnded = true; };
  response.destroy = () => { response.destroyed = true; };
  response.once = EventEmitter.prototype.once.bind(response);
  response.removeListener = EventEmitter.prototype.removeListener.bind(response);
  const finalHandler = handlers[handlers.length - 1];
  finalHandler(request, response);
  await new Promise((resolve) => setTimeout(resolve, 20));
  return response;
}

test('adminAuth absent disables plugin and registers no routes', () => {
  const { RED, routes } = fakeRED({ adminAuth: false });
  const runtime = start(RED);
  assert.equal(runtime.state, 'disabled');
  assert.equal(routes.size, 0);
});

test('heartbeat uses server user and claim persists across runtime restart', async () => {
  const userDir = await fs.mkdtemp(path.join(os.tmpdir(), 'presence-integration-'));
  const first = fakeRED({ userDir });
  const runtime = start(first.RED);
  assert.equal(runtime.state, 'ready');

  const heartbeat = await invoke(first.routes, 'POST', '/redkern/presence/heartbeat', {
    headers: { 'content-type': 'application/json' },
    body: { sessionId: 'browser-session', activeTab: 'tab-1', dirtyTabs: ['tab-1'] },
    user: { username: 'alice', displayName: 'Alice', permissions: ['redkern.presence.write'] }
  });
  assert.equal(heartbeat.statusCode, 200);
  assert.equal(heartbeat.body.ok, true);
  assert.equal(runtime.presence.snapshot().sessions[0].username, 'alice');
  assert.equal(runtime.presence.snapshot().sessions[0].user, 'Alice');

  const claim = await invoke(first.routes, 'POST', '/redkern/presence/claim', {
    headers: { 'content-type': 'application/json' },
    body: { tab: 'tab-1', reason: 'editing', ticket: 'PROJ-1' },
    user: { username: 'alice', displayName: 'Alice', permissions: ['redkern.presence.write'] }
  });
  assert.equal(claim.statusCode, 200);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const second = fakeRED({ userDir });
  const restarted = start(second.RED);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(restarted.presence.claims.length, 1);
  assert.equal(restarted.presence.claims[0].ownerUsername, 'alice');
  runtime.close();
  restarted.close();
});
