'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const TICKET_RE = /^[A-Z][A-Z0-9]+-\d+$/;

function usernameFrom(reqUser) {
  if (!reqUser) return 'Unknown';
  return reqUser.username || reqUser.name || reqUser.id || 'Unknown';
}

function displayNameFrom(reqUser) {
  if (!reqUser) return 'Unknown';
  return reqUser.displayName || reqUser.fullName || usernameFrom(reqUser);
}

function safeTabId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 500 ? value : null;
}

function normalizeDirtyTabs(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const id of value) {
    const safe = safeTabId(id);
    if (safe && !seen.has(safe)) seen.add(safe);
    if (seen.size >= 500) break;
  }
  return Array.from(seen);
}

function createPresenceState({ now = Date.now, maxSessions = 200, heartbeatMs = 30000, claimTtlMs = 4 * 60 * 60 * 1000, publish }) {
  const sessions = new Map();
  const claims = new Map();

  function evictExpired(nowMs) {
    for (const [id, session] of sessions) if (nowMs - session.updatedAt >= heartbeatMs) sessions.delete(id);
  }

  function heartbeat({ sessionId, activeTab = null, dirtyTabs = [], user }) {
    if (typeof sessionId !== 'string' || sessionId.length < 1 || sessionId.length > 128) {
      throw Object.assign(new Error('Invalid sessionId'), { code: 'INVALID_SESSION' });
    }
    const nowMs = now();
    evictExpired(nowMs);
    let evicted = null;
    if (!sessions.has(sessionId) && sessions.size >= maxSessions) {
      let oldestId = null;
      let oldestAt = Infinity;
      for (const [id, session] of sessions) {
        if (session.updatedAt < oldestAt) { oldestAt = session.updatedAt; oldestId = id; }
      }
      oldestId && (evicted = sessions.get(oldestId));
      oldestId && sessions.delete(oldestId);
    }
    const previous = sessions.get(sessionId);
    sessions.set(sessionId, {
      id: sessionId,
      user: displayNameFrom(user),
      username: usernameFrom(user),
      activeTab: safeTabId(activeTab),
      dirtyTabs: normalizeDirtyTabs(dirtyTabs),
      updatedAt: nowMs
    });
    pruneClaims(nowMs);
    publishIfNeeded();
    return { evicted: evicted ? evicted.id : null, session: sessions.get(sessionId), previous: previous || null };
  }

  let publishTimer = null;
  let publishPending = false;
  function publishIfNeeded() {
    if (typeof publish !== 'function') return;
    if (!publishPending) {
      publishPending = true;
      publishTimer = setTimeout(() => {
        publishTimer = null;
        publishPending = false;
        publish(snapshot());
      }, 1000);
    }
  }

  function snapshot() {
    const nowMs = now();
    const sessionCount = sessions.size;
    const claimCount = claims.size;
    evictExpired(nowMs);
    pruneClaims(nowMs);
    if (sessions.size !== sessionCount || claims.size !== claimCount) publishIfNeeded();
    return {
      sessions: Array.from(sessions.values()).map(({ id, user, username, activeTab, dirtyTabs, updatedAt }) => ({
        id, user, username, activeTab, dirtyTabs, updatedAt
      })),
      claims: Array.from(claims.values())
    };
  }

  function claim({ tab, reason, ticket, user }) {
    const tabId = safeTabId(tab);
    if (!tabId) throw Object.assign(new Error('Invalid tab'), { code: 'INVALID_TAB', status: 400 });
    if (ticket !== undefined && ticket !== null && ticket !== '' && !TICKET_RE.test(ticket)) {
      throw Object.assign(new Error('Invalid ticket'), { code: 'INVALID_TICKET', status: 400 });
    }
    const nowMs = now();
    pruneClaims(nowMs);
    const owner = displayNameFrom(user);
    const ownerUsername = usernameFrom(user);
    const existing = claims.get(tabId);
    if (existing && existing.ownerUsername !== ownerUsername) {
      throw Object.assign(new Error('Tab is already claimed'), { code: 'CLAIMED', status: 409, owner: existing.owner });
    }
    const value = {
      tab: tabId,
      owner,
      ownerUsername,
      reason: typeof reason === 'string' ? reason.slice(0, 500) : '',
      ticket: ticket || null,
      expiresAt: nowMs + claimTtlMs
    };
    claims.set(tabId, value);
    publishIfNeeded();
    return value;
  }

  function release(tab, user, { admin = false, reason = '' } = {}) {
    const tabId = safeTabId(tab);
    if (!tabId) return false;
    const existing = claims.get(tabId);
    if (!existing) return false;
    if (!admin && existing.ownerUsername !== usernameFrom(user)) {
      throw Object.assign(new Error('Only the claim owner or an admin may release it'), { code: 'FORBIDDEN', status: 403 });
    }
    claims.delete(tabId);
    publishIfNeeded();
    return { released: existing, reason };
  }

  function pruneClaims(nowMs = now()) {
    for (const [tab, claim] of claims) if (claim.expiresAt <= nowMs) claims.delete(tab);
  }

  function releaseByDeploy(tab, deployer) {
    const existing = claims.get(tab);
    if (!existing) return false;
    if (existing.ownerUsername === usernameFrom(deployer)) return release(tab, deployer);
    return false;
  }

  function close() {
    if (publishTimer) clearTimeout(publishTimer);
  }

  return {
    heartbeat, claim, release, releaseByDeploy, snapshot, close,
    get claims() { return Array.from(claims.values()); }
  };
}

async function loadClaims(userDir) {
  const file = path.join(userDir, '.redkern-presence', 'claims.json');
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    return Array.isArray(parsed.claims) ? parsed.claims : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function saveClaims(userDir, claims) {
  const dir = path.join(userDir, '.redkern-presence');
  const file = path.join(dir, 'claims.json');
  const temp = path.join(dir, `claims.json.${process.pid}.${Date.now()}.tmp`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(temp, JSON.stringify({ claims }, null, 2), { mode: 0o600 });
  await fs.rename(temp, file);
  return file;
}

module.exports = {
  TICKET_RE,
  usernameFrom,
  displayNameFrom,
  normalizeDirtyTabs,
  createPresenceState,
  loadClaims,
  saveClaims
};
