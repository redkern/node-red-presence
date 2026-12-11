'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const {
  normalizeDirtyTabs,
  createPresenceState,
  loadClaims,
  saveClaims
} = require('../../lib/state');

test('heartbeat ignores supplied name and normalizes dirty tabs', () => {
  let time = 1000;
  const published = [];
  const state = createPresenceState({ now: () => time, publish: (value) => published.push(value) });
  const user = { username: 'alice', displayName: 'Alice', name: 'forged-name' };
  const result = state.heartbeat({
    sessionId: 's1',
    activeTab: 'tab-1',
    dirtyTabs: ['tab-1', 'tab-1', 'tab-2', ''],
    user
  });
  assert.equal(result.session.user, 'Alice');
  assert.equal(result.session.username, 'alice');
  assert.deepEqual(result.session.dirtyTabs, ['tab-1', 'tab-2']);
  assert.deepEqual(normalizeDirtyTabs(['a', 'a']).sort(), ['a']);
});

test('heartbeat rejects session ID reuse by another authenticated user', () => {
  const state = createPresenceState({ now: () => 1000 });
  state.heartbeat({ sessionId: 's1', user: { username: 'alice' } });
  assert.throws(
    () => state.heartbeat({ sessionId: 's1', user: { username: 'bob' } }),
    (error) => error.code === 'SESSION_CONFLICT' && error.status === 409
  );
  assert.equal(state.snapshot().sessions[0].username, 'alice');
});

test('claim owner may renew, other owner gets CLAIMED', () => {
  const state = createPresenceState({ now: () => 1000, claimTtlMs: 1000 });
  const owner = { username: 'alice', displayName: 'Alice' };
  state.claim({ tab: 'tab-1', reason: 'work', ticket: 'ABC-12', user: owner });
  assert.equal(state.claim({ tab: 'tab-1', reason: 'again', user: owner }).owner, 'Alice');
  assert.throws(
    () => state.claim({ tab: 'tab-1', reason: 'steal', user: { username: 'bob', displayName: 'Bob' } }),
    (error) => error.code === 'CLAIMED' && error.status === 409
  );
  assert.throws(
    () => state.claim({ tab: 'tab-2', ticket: 'bad', user: owner }),
    (error) => error.code === 'INVALID_TICKET'
  );
});

test('claims accept a bounded per-claim TTL and retain configured default when omitted', () => {
  const now = 1000;
  const state = createPresenceState({ now: () => now, claimTtlMs: 6 * 60 * 60 * 1000 });
  const user = { username: 'alice' };
  assert.equal(state.claim({ tab: 'tab-1', ttlHours: 1, user }).expiresAt, now + 60 * 60 * 1000);
  assert.equal(state.claim({ tab: 'tab-2', user }).expiresAt, now + 6 * 60 * 60 * 1000);
  for (const ttlHours of [0, 25, 1.5, '4']) {
    assert.throws(
      () => state.claim({ tab: `tab-${ttlHours}`, ttlHours, user }),
      (error) => error.code === 'INVALID_TTL' && error.status === 400
    );
  }
});

test('expired sessions disappear and oldest session is evicted', () => {
  let time = 0;
  const state = createPresenceState({ now: () => time, heartbeatMs: 30, maxSessions: 2 });
  state.heartbeat({ sessionId: 'old', activeTab: null, dirtyTabs: [], user: { username: 'a' } });
  time = 10;
  state.heartbeat({ sessionId: 'new', activeTab: null, dirtyTabs: [], user: { username: 'b' } });
  time = 20;
  state.heartbeat({ sessionId: 'fresh', activeTab: null, dirtyTabs: [], user: { username: 'c' } });
  assert.equal(state.snapshot().sessions.length, 2);
  assert.equal(state.snapshot().sessions.some((session) => session.id === 'old'), false);
  time = 51;
  assert.equal(state.snapshot().sessions.length, 0);
});

test('claims persist atomically outside project', async () => {
  const userDir = await fs.mkdtemp(path.join(os.tmpdir(), 'presence-'));
  const claims = [{ tab: 'tab-1', owner: 'Alice', ownerUsername: 'alice', expiresAt: Date.now() + 1000 }];
  await saveClaims(userDir, claims);
  assert.deepEqual(await loadClaims(userDir), claims);
});

test('release requires owner unless admin', () => {
  const state = createPresenceState({ now: () => 1000 });
  state.claim({ tab: 'tab-1', reason: 'work', user: { username: 'alice', displayName: 'Alice' } });
  assert.throws(
    () => state.release('tab-1', { username: 'bob' }),
    (error) => error.code === 'FORBIDDEN' && error.status === 403
  );
  assert.throws(
    () => state.release('tab-1', { username: 'bob' }, { admin: true }),
    (error) => error.code === 'REASON_REQUIRED' && error.status === 400
  );
  assert.equal(
    state.release('tab-1', { username: 'bob' }, { admin: true, reason: 'incident response' }).released.ownerUsername,
    'alice'
  );
});

test('only owner deploy releases claim; foreign deploy leaves it', () => {
  const state = createPresenceState({ now: () => 1000 });
  state.claim({ tab: 'tab-1', user: { username: 'alice', displayName: 'Alice' } });
  assert.equal(state.releaseByDeploy('tab-1', { username: 'bob' }), false);
  assert.equal(state.claims.length, 1);
  assert.equal(state.releaseByDeploy('tab-1', { username: 'alice' }).released.ownerUsername, 'alice');
  assert.equal(state.claims.length, 0);
});

test('claims expire and expired sessions are excluded', () => {
  let time = 0;
  const state = createPresenceState({ now: () => time, claimTtlMs: 100, heartbeatMs: 30 });
  state.claim({ tab: 'tab-1', user: { username: 'alice' } });
  state.heartbeat({ sessionId: 's1', activeTab: 'tab-1', dirtyTabs: [], user: { username: 'alice' } });
  time = 100;
  assert.equal(state.snapshot().claims.length, 0);
  assert.equal(state.snapshot().sessions.length, 0);
});

test('restored claims preserve their persisted expiration', () => {
  let time = 100;
  const state = createPresenceState({ now: () => time, claimTtlMs: 1000 });
  state.restoreClaims([{
    tab: 'tab-1',
    owner: 'Alice',
    ownerUsername: 'alice',
    createdAt: 50,
    expiresAt: 150
  }]);
  assert.equal(state.claims[0].expiresAt, 150);
  time = 150;
  assert.equal(state.snapshot().claims.length, 0);
});

test('state changes coalesce into one full snapshot per second', async () => {
  const published = [];
  const state = createPresenceState({ publish: (snapshot) => published.push(snapshot) });
  state.heartbeat({ sessionId: 's1', activeTab: 'tab-1', user: { username: 'alice' } });
  state.heartbeat({ sessionId: 's2', activeTab: 'tab-2', user: { username: 'bob' } });
  await new Promise((resolve) => setTimeout(resolve, 1050));
  assert.equal(published.length, 1);
  assert.equal(published[0].sessions.length, 2);
  state.close();
});

test('session expiry is published promptly after the most recent heartbeat', async () => {
  const published = [];
  const state = createPresenceState({ heartbeatMs: 1200, publish: (snapshot) => published.push({ at: Date.now(), monotonic: performance.now(), snapshot }) });
  try {
    state.heartbeat({ sessionId: 's1', user: { username: 'alice' } });
    await new Promise((resolve) => setTimeout(resolve, 600));
    const renewedAt = Date.now();
    state.heartbeat({ sessionId: 's1', user: { username: 'alice' } });
    await new Promise((resolve) => setTimeout(resolve, 2200));
    assert.equal(published[0].snapshot.sessions.length, 1);
    const expired = published.find((entry) => entry.snapshot.sessions.length === 0);
    assert.ok(expired, 'an expiration snapshot was published without a subsequent request');
    assert.ok(expired.at - renewedAt >= 1200, 'renewed session expired too early');
    assert.ok(expired.at - renewedAt < 2200, 'expiration was not published promptly');
    assert.ok(expired.monotonic - published[0].monotonic >= 990, 'snapshots were not rate-limited');
  } finally {
    state.close();
  }
});

test('max sessions evicts oldest and normalizes 500 dirty IDs', () => {
  let time = 0;
  const state = createPresenceState({ now: () => time, maxSessions: 200, heartbeatMs: 30000 });
  for (let i = 0; i < 201; i++) {
    time++;
    state.heartbeat({ sessionId: `session-${i}`, activeTab: `tab-${i}`, dirtyTabs: Array.from({ length: 501 }, (_, n) => `dirty-${n}`), user: { username: `u${i}` } });
  }
  assert.equal(state.snapshot().sessions.length, 200);
  assert.equal(state.snapshot().sessions[0].dirtyTabs.length, 500);
});

test('missing claims file is empty and invalid JSON fails clearly', async () => {
  const userDir = await fs.mkdtemp(path.join(os.tmpdir(), 'presence-missing-'));
  assert.deepEqual(await loadClaims(userDir), []);
  await fs.mkdir(path.join(userDir, '.redkern-presence'), { recursive: true });
  await fs.writeFile(path.join(userDir, '.redkern-presence', 'claims.json'), '{bad');
  await assert.rejects(loadClaims(userDir), SyntaxError);
  await fs.writeFile(path.join(userDir, '.redkern-presence', 'claims.json'), '{"claims":{}}');
  await assert.rejects(loadClaims(userDir), /claims array/);
});
