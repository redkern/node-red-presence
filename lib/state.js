'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');

const TICKET_RE = /^[A-Z][A-Z0-9]+-\d+$/;
const MAX_TAB_ID_LENGTH = 500;
const MAX_DIRTY_TABS = 500;
const MAX_REASON_LENGTH = 500;

function usernameFrom(reqUser) {
  if (!reqUser) return 'Unknown';
  return String(reqUser.username || reqUser.name || reqUser.id || 'Unknown');
}

function displayNameFrom(reqUser) {
  if (!reqUser) return 'Unknown';
  return String(reqUser.displayName || reqUser.fullName || usernameFrom(reqUser));
}

function safeTabId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TAB_ID_LENGTH ? value : null;
}

function normalizeDirtyTabs(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const id of value) {
    const safe = safeTabId(id);
    if (safe && !seen.has(safe)) {
      seen.add(safe);
      out.push(safe);
      if (out.length >= MAX_DIRTY_TABS) break;
    }
  }
  return out;
}

function createPresenceState({ now = Date.now, maxSessions = 200, heartbeatMs = 30000, claimTtlMs = 4 * 60 * 60 * 1000, publish }) {
  const sessions = new Map();
  const claims = new Map();

  let publishTimer = null;
  let publishPending = false;
  let lastPublishedAt = performance.now();
  let sessionExpiryTimer = null;

  function publishIfNeeded() {
    if (typeof publish !== 'function' || publishPending) return;
    publishPending = true;
    publishTimer = setTimeout(() => {
      publishTimer = null;
      const current = snapshot();
      lastPublishedAt = performance.now();
      publishPending = false;
      publish(current);
    }, Math.max(0, Math.ceil(1000 - (performance.now() - lastPublishedAt))));
    publishTimer.unref?.();
  }

  function scheduleSessionExpiry() {
    if (sessionExpiryTimer) clearTimeout(sessionExpiryTimer);
    sessionExpiryTimer = null;
    if (typeof publish !== 'function' || sessions.size === 0) return;
    let earliest = Infinity;
    for (const session of sessions.values()) earliest = Math.min(earliest, session.updatedAt + heartbeatMs);
    sessionExpiryTimer = setTimeout(() => {
      sessionExpiryTimer = null;
      if (evictExpired(now())) publishIfNeeded();
      scheduleSessionExpiry();
    }, Math.max(1, earliest - now()));
    sessionExpiryTimer.unref?.();
  }

  function evictExpired(nowMs) {
    let changed = false;
    for (const [id, session] of sessions) {
      if (nowMs - session.updatedAt >= heartbeatMs) {
        sessions.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  function heartbeat({ sessionId, activeTab = null, dirtyTabs = [], user }) {
    if (typeof sessionId !== 'string' || sessionId.length < 1 || sessionId.length > 128) {
      throw Object.assign(new Error('Invalid sessionId'), { code: 'INVALID_SESSION', status: 400 });
    }
    const nowMs = now();
    if (evictExpired(nowMs)) {
      scheduleSessionExpiry();
      publishIfNeeded();
    }
    const username = usernameFrom(user);
    const previous = sessions.get(sessionId);
    if (previous && previous.username !== username) {
      throw Object.assign(new Error('Session belongs to another user'), { code: 'SESSION_CONFLICT', status: 409 });
    }
    let evicted = null;
    if (!sessions.has(sessionId) && sessions.size >= maxSessions) {
      let oldestId = null;
      let oldestAt = Infinity;
      for (const [id, session] of sessions) {
        if (session.updatedAt < oldestAt) { oldestAt = session.updatedAt; oldestId = id; }
      }
      if (oldestId) {
        evicted = sessions.get(oldestId);
        sessions.delete(oldestId);
      }
    }
    sessions.set(sessionId, {
      id: sessionId,
      user: displayNameFrom(user),
      username,
      activeTab: safeTabId(activeTab),
      dirtyTabs: normalizeDirtyTabs(dirtyTabs),
      updatedAt: nowMs
    });
    scheduleSessionExpiry();
    pruneClaims(nowMs);
    publishIfNeeded();
    return { evicted: evicted ? evicted.id : null, session: sessions.get(sessionId), previous: previous || null };
  }

  function snapshot() {
    const nowMs = now();
    const previousSessionCount = sessions.size;
    evictExpired(nowMs);
    pruneClaims(nowMs);
    if (sessions.size !== previousSessionCount) {
      scheduleSessionExpiry();
      publishIfNeeded();
    }
    return {
      sessions: Array.from(sessions.values(), (session) => ({
        ...session,
        dirtyTabs: session.dirtyTabs.slice()
      })),
      claims: Array.from(claims.values(), (claim) => ({ ...claim }))
    };
  }

  function claim({ tab, reason, ticket, user, ttlHours }) {
    const tabId = safeTabId(tab);
    if (!tabId) throw Object.assign(new Error('Invalid tab'), { code: 'INVALID_TAB', status: 400 });
    if (ticket !== undefined && ticket !== null && ticket !== '' &&
        (typeof ticket !== 'string' || !TICKET_RE.test(ticket))) {
      throw Object.assign(new Error('Invalid ticket'), { code: 'INVALID_TICKET', status: 400 });
    }
    if (ttlHours !== undefined && ttlHours !== null &&
        (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > 24)) {
      throw Object.assign(new Error('Invalid claim TTL'), { code: 'INVALID_TTL', status: 400 });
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
      reason: typeof reason === 'string' ? reason.trim().slice(0, MAX_REASON_LENGTH) : '',
      ticket: ticket || null,
      createdAt: existing?.createdAt ?? nowMs,
      expiresAt: nowMs + (ttlHours == null ? claimTtlMs : ttlHours * 60 * 60 * 1000)
    };
    claims.set(tabId, value);
    publishIfNeeded();
    return { ...value };
  }

  function restoreClaims(savedClaims) {
    if (!Array.isArray(savedClaims)) throw new TypeError('Saved claims must be an array');
    const nowMs = now();
    for (const saved of savedClaims) {
      const tab = safeTabId(saved?.tab);
      if (!tab || typeof saved.ownerUsername !== 'string' || !saved.ownerUsername ||
          !Number.isFinite(saved.expiresAt) || saved.expiresAt <= nowMs) continue;
      claims.set(tab, {
        tab,
        owner: typeof saved.owner === 'string' && saved.owner ? saved.owner : saved.ownerUsername,
        ownerUsername: saved.ownerUsername,
        reason: typeof saved.reason === 'string' ? saved.reason.slice(0, MAX_REASON_LENGTH) : '',
        ticket: typeof saved.ticket === 'string' && TICKET_RE.test(saved.ticket) ? saved.ticket : null,
        createdAt: Number.isFinite(saved.createdAt) ? saved.createdAt : nowMs,
        expiresAt: saved.expiresAt
      });
    }
    if (claims.size) publishIfNeeded();
  }

  function release(tab, user, { admin = false, reason = '' } = {}) {
    const tabId = safeTabId(tab);
    if (!tabId) return false;
    const existing = claims.get(tabId);
    if (!existing) return false;
    const owner = usernameFrom(user);
    const releaseReason = typeof reason === 'string' ? reason.trim().slice(0, MAX_REASON_LENGTH) : '';
    if (existing.ownerUsername !== owner && !admin) {
      throw Object.assign(new Error('Only the claim owner or an admin may release it'), { code: 'FORBIDDEN', status: 403 });
    }
    if (existing.ownerUsername !== owner && admin && !releaseReason) {
      throw Object.assign(new Error('An admin release requires a reason'), { code: 'REASON_REQUIRED', status: 400 });
    }
    claims.delete(tabId);
    publishIfNeeded();
    return { released: { ...existing }, reason: releaseReason };
  }

  function pruneClaims(nowMs = now()) {
    let changed = false;
    for (const [tab, claim] of claims) {
      if (claim.expiresAt <= nowMs) {
        claims.delete(tab);
        changed = true;
      }
    }
    if (changed) publishIfNeeded();
    return changed;
  }

  function releaseByDeploy(tab, deployer) {
    const existing = claims.get(tab);
    if (!existing) return false;
    if (existing.ownerUsername === usernameFrom(deployer)) return release(tab, deployer);
    return false;
  }

  function close() {
    if (publishTimer) clearTimeout(publishTimer);
    if (sessionExpiryTimer) clearTimeout(sessionExpiryTimer);
  }

  return {
    heartbeat, claim, restoreClaims, release, releaseByDeploy, snapshot, close,
    get claims() { return Array.from(claims.values(), (claim) => ({ ...claim })); }
  };
}

async function loadClaims(userDir) {
  const file = path.join(userDir, '.redkern-presence', 'claims.json');
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!parsed || !Array.isArray(parsed.claims)) throw new TypeError('Invalid claims file: expected a claims array');
    return parsed.claims;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function saveClaims(userDir, claims) {
  const dir = path.join(userDir, '.redkern-presence');
  const file = path.join(dir, 'claims.json');
  const temp = path.join(dir, `claims.json.${process.pid}.${randomUUID()}.tmp`);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify({ claims }, null, 2));
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(temp, file);
    return file;
  } catch (error) {
    await fs.unlink(temp).catch((cleanupError) => {
      if (cleanupError.code !== 'ENOENT') throw cleanupError;
    });
    throw error;
  }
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
