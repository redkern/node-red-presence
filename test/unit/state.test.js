'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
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
  assert.equal(state.release('tab-1', { username: 'bob' }, { admin: true }).released.ownerUsername, 'alice');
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
});
