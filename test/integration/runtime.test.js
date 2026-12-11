'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { start } = require('../../lib/runtime');
const { loadClaims } = require('../../lib/state');

function fakeRED({ adminAuth = true, userDir } = {}) {
  const routes = new Map();
  const middleware = new Map();
  const events = new EventEmitter();
  const logHandlers = new Set();
  const auditEvents = [];
  const log = {
    info() {},
    warn() {},
    error() {},
    addHandler(handler) {
      logHandlers.add(handler);
    },
    removeHandler(handler) {
      logHandlers.delete(handler);
    },
    audit(message) {
      auditEvents.push(message);
      const event = { ...message, level: 98, timestamp: Date.now() };
      for (const handler of logHandlers) handler.emit('log', event);
    }
  };
  const RED = {
    settings: {
      ...(adminAuth ? { adminAuth: { type: 'credentials' } } : {}),
      userDir: userDir || os.tmpdir(),
      'redkern-presence': { enabled: true }
    },
    log,
    auditEvents,
    comms: { publish(topic, data) { RED.published = RED.published || []; RED.published.push({ topic, data }); } },
    auth: { needsPermission(permission) {
      return function (request, response, next) {
        if (permission !== 'redkern.presence.admin') return next();
        const scope = request.authInfo?.scope ?? request.user?.permissions;
        if (scope === '*' || scope === permission || (Array.isArray(scope) && (scope.includes('*') || scope.includes(permission)))) return next();
        response.status(401).send('Unauthorized');
      };
    } },
    plugins: { registerPlugin() {} },
    events,
    httpAdmin: {
      use(route, handler) { middleware.set(route, handler); },
      get(route, ...handlers) { routes.set(`GET ${route}`, handlers); },
      post(route, ...handlers) { routes.set(`POST ${route}`, handlers); },
      delete(route, ...handlers) { routes.set(`DELETE ${route}`, handlers); }
    }
  };
  return { RED, routes, middleware, events, logHandlers };
}

async function invoke(routes, method, path, request, middleware = new Map()) {
  const handlers = routes.get(`${method} ${path}`);
  assert.ok(handlers, `missing ${method} ${path}`);
  const response = new EventEmitter();
  response.statusCode = 200;
  response.headersSent = false;
  response.writableEnded = false;
  response.status = (code) => { response.statusCode = code; return response; };
  response.setHeader = () => {};
  response.type = () => response;
  response.send = (body) => {
    response.body = body;
    response.headersSent = true;
    response.writableEnded = true;
    response.emit('finish');
  };
  response.json = response.send;
  response.destroy = () => { response.destroyed = true; response.emit('close'); };
  response.once = EventEmitter.prototype.once.bind(response);
  response.removeListener = EventEmitter.prototype.removeListener.bind(response);
  const finalHandler = handlers[handlers.length - 1];
  const guard = middleware.get(path);
  let timer;
  const completed = new Promise((resolve, reject) => {
    response.once('finish', resolve);
    response.once('close', () => reject(new Error(`${method} ${path} response was destroyed`)));
    timer = setTimeout(() => reject(new Error(`${method} ${path} did not respond`)), 5000);
  });
  try {
    if (guard) guard(request, response, () => finalHandler(request, response));
    else finalHandler(request, response);
    await completed;
  } finally {
    clearTimeout(timer);
  }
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
    body: { sessionId: 'browser-session', activeTab: 'tab-1', dirtyTabs: ['tab-1'], username: 'forged' },
    user: { username: 'alice', displayName: 'Alice', permissions: ['redkern.presence.write'] }
  });
  assert.equal(heartbeat.statusCode, 200);
  assert.equal(heartbeat.body.ok, true);
  assert.equal(runtime.presence.snapshot().sessions[0].username, 'alice');
  assert.equal(runtime.presence.snapshot().sessions[0].user, 'Alice');

  const invalidHeartbeat = await invoke(first.routes, 'POST', '/redkern/presence/heartbeat', {
    headers: { 'content-type': 'application/json' },
    body: { sessionId: '' },
    user: { username: 'alice', permissions: ['redkern.presence.write'] }
  });
  assert.equal(invalidHeartbeat.statusCode, 400);

  const stolenSession = await invoke(first.routes, 'POST', '/redkern/presence/heartbeat', {
    headers: { 'content-type': 'application/json' },
    body: { sessionId: 'browser-session' },
    user: { username: 'bob', permissions: ['redkern.presence.write'] }
  });
  assert.equal(stolenSession.statusCode, 409);

  const claim = await invoke(first.routes, 'POST', '/redkern/presence/claim', {
    headers: { 'content-type': 'application/json' },
    body: { tab: 'tab-1', reason: 'editing', ticket: 'PROJ-1' },
    user: { username: 'alice', displayName: 'Alice', permissions: ['redkern.presence.write'] }
  });
  assert.equal(claim.statusCode, 200);
  const shortClaim = await invoke(first.routes, 'POST', '/redkern/presence/claim', {
    headers: { 'content-type': 'application/json' },
    body: { tab: 'tab-2', ttlHours: 1 },
    user: { username: 'alice', displayName: 'Alice', permissions: ['redkern.presence.write'] }
  });
  assert.equal(shortClaim.statusCode, 200);
  assert.ok(Math.abs(shortClaim.body.expiresAt - Date.now() - 60 * 60 * 1000) < 1000);
  const invalidClaimTtl = await invoke(first.routes, 'POST', '/redkern/presence/claim', {
    headers: { 'content-type': 'application/json' },
    body: { tab: 'tab-3', ttlHours: 25 },
    user: { username: 'alice', displayName: 'Alice', permissions: ['redkern.presence.write'] }
  });
  assert.equal(invalidClaimTtl.statusCode, 400);
  const conflictingClaim = await invoke(first.routes, 'POST', '/redkern/presence/claim', {
    headers: { 'content-type': 'application/json' },
    body: { tab: 'tab-1' },
    user: { username: 'bob', permissions: ['redkern.presence.write'] }
  });
  assert.equal(conflictingClaim.statusCode, 409);
  assert.match(conflictingClaim.body.error, /Alice/);
  assert.equal((await loadClaims(userDir)).length, 2);
  runtime.close();

  const second = fakeRED({ userDir });
  const restarted = start(second.RED);
  const snapshot = await invoke(second.routes, 'GET', '/redkern/presence/snapshot', {
    user: { username: 'alice', permissions: ['redkern.presence.read'] }
  });
  assert.equal(snapshot.statusCode, 200);
  assert.equal(snapshot.body.claims.length, 2);
  assert.equal(snapshot.body.claims.find((saved) => saved.tab === 'tab-1').ownerUsername, 'alice');
  restarted.close();
});

test('foreign deploy notifies only the claim owner and owner deploy releases claim', async () => {
  const userDir = await fs.mkdtemp(path.join(os.tmpdir(), 'presence-deploy-'));
  const { RED, events } = fakeRED({ userDir });
  const runtime = start(RED);
  const alice = { username: 'alice', displayName: 'Alice', permissions: ['redkern.presence.write'] };
  const bob = { username: 'bob', displayName: 'Bob', permissions: ['redkern.presence.write'] };
  runtime.presence.claim({ tab: 'tab-1', reason: 'work', user: alice });

  RED.log.audit({ event: 'flows.set', type: 'full', user: bob });
  events.emit('flows:starting', { type: 'full' });
  events.emit('flows:started', {
    type: 'full',
    config: { flows: [{ id: 'tab-1', type: 'tab' }, { id: 'node-1', type: 'inject', z: 'tab-1' }] },
    diff: { changed: ['node-1'], added: [], removed: [], rewired: [], flowChanged: [] }
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const notice = RED.published.find((item) => item.topic === 'redkern/presence/deploy');
  assert.equal(notice.data.recipientUsername, 'alice');
  assert.equal(notice.data.deployer, 'bob');
  assert.equal(RED.auditEvents.some((entry) => entry.event === 'CLAIM_OVERRIDDEN'), true);
  assert.equal(runtime.presence.claims.length, 1);

  RED.log.audit({ event: 'flows.set', type: 'full', user: alice });
  events.emit('flows:starting', { type: 'full' });
  events.emit('flows:started', {
    type: 'full',
    config: { flows: [{ id: 'tab-1', type: 'tab' }] },
    diff: { changed: ['tab-1'], added: [], removed: [], rewired: [], flowChanged: [] }
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(runtime.presence.claims.length, 0);
  runtime.close();
});

test('admin can release a foreign claim only with a reason', async () => {
  const userDir = await fs.mkdtemp(path.join(os.tmpdir(), 'presence-admin-'));
  const { RED, routes, middleware } = fakeRED({ userDir });
  const runtime = start(RED);
  const claim = await invoke(routes, 'POST', '/redkern/presence/claim', {
    headers: { 'content-type': 'application/json' },
    body: { tab: 'tab-1' },
    user: { username: 'alice', displayName: 'Alice', permissions: ['redkern.presence.write'] }
  });
  assert.equal(claim.statusCode, 200);

  const admin = { username: 'lead', permissions: ['redkern.presence.write', 'redkern.presence.admin'] };
  const limitedScope = await invoke(routes, 'DELETE', '/redkern/presence/admin-claim', {
    headers: { 'content-type': 'application/json' },
    body: { tab: 'tab-1', reason: 'incident response' },
    user: admin,
    authInfo: { scope: 'redkern.presence.write' }
  }, middleware);
  assert.equal(limitedScope.statusCode, 401);
  assert.equal(runtime.presence.claims.length, 1);

  const rejected = await invoke(routes, 'DELETE', '/redkern/presence/admin-claim', {
    headers: { 'content-type': 'application/json' },
    body: { tab: 'tab-1' },
    user: admin
  }, middleware);
  assert.equal(rejected.statusCode, 400);
  assert.equal(runtime.presence.claims.length, 1);

  const released = await invoke(routes, 'DELETE', '/redkern/presence/admin-claim', {
    headers: { 'content-type': 'application/json' },
    body: { tab: 'tab-1', reason: 'incident response' },
    user: admin
  }, middleware);
  assert.equal(released.statusCode, 200);
  assert.equal(runtime.presence.claims.length, 0);
  runtime.close();
});

test('environment settings are validated and applied by the kit', () => {
  const oldTtl = process.env.REDKERN_PRESENCE_CLAIM_TTL_HOURS;
  const oldMode = process.env.REDKERN_PRESENCE_MODE;
  try {
    process.env.REDKERN_PRESENCE_CLAIM_TTL_HOURS = '2';
    process.env.REDKERN_PRESENCE_MODE = 'warn';
    const configured = start(fakeRED().RED);
    assert.equal(configured.claimTtlMs, 2 * 60 * 60 * 1000);
    configured.close();

    process.env.REDKERN_PRESENCE_MODE = 'enforce';
    const unsupported = fakeRED();
    assert.equal(start(unsupported.RED).state, 'disabled');
    assert.equal(unsupported.routes.size, 0);
  } finally {
    if (oldTtl === undefined) delete process.env.REDKERN_PRESENCE_CLAIM_TTL_HOURS;
    else process.env.REDKERN_PRESENCE_CLAIM_TTL_HOURS = oldTtl;
    if (oldMode === undefined) delete process.env.REDKERN_PRESENCE_MODE;
    else process.env.REDKERN_PRESENCE_MODE = oldMode;
  }
});
