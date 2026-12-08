'use strict';

const { EventEmitter } = require('node:events');
const { init, PublicError } = require('@redkern/node-red-kit');
const state = require('./state');

const PLUGIN_ID = 'redkern-presence';

function envValue(name, fallback) {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}

function parseClaimHours(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= 24 ? number : 4;
}

function hasPermission(user, permission) {
  if (!user) return false;
  if (typeof user.hasPermission === 'function') return user.hasPermission(permission);
  if (Array.isArray(user.permissions)) return user.permissions.includes(permission);
  if (typeof user.permissions === 'object' && user.permissions !== null) {
    if (Array.isArray(user.permissions[permission])) return true;
  }
  return false;
}

function start(RED) {
  const enabledSetting = envValue('REDKERN_PRESENCE_ENABLED', RED.settings?.['redkern-presence']?.enabled ?? true);
  if (!/^(true|1)$/i.test(String(enabledSetting))) {
    RED.log.info('[redkern:presence] disabled');
    return { state: 'disabled' };
  }
  if (!RED.settings?.adminAuth) {
    RED.log.warn('[redkern:presence] disabled: adminAuth is required');
    return { state: 'disabled', reason: 'ADMIN_AUTH_REQUIRED' };
  }

  const palette = init(RED, {
    domain: 'presence',
    settingsType: 'redkern-presence',
    enabledByDefault: true,
    params: {
      claimTtlHours: { type: 'int', min: 1, max: 24, default: 4 },
      mode: { type: 'enum', values: ['warn', 'enforce'], default: 'warn' }
    }
  });
  if (!palette.enabled) {
    RED.log.info('[redkern:presence] disabled');
    return { state: 'disabled', reason: palette.disabledReason?.code };
  }
  const pluginContext = palette.plugin({ id: PLUGIN_ID });

  const claimHours = palette.config.ok
    ? palette.config.value.claimTtlHours
    : parseClaimHours(envValue('REDKERN_PRESENCE_CLAIM_TTL_HOURS', 4));
  const mode = palette.config.ok ? palette.config.value.mode : envValue('REDKERN_PRESENCE_MODE', 'warn');
  const userDir = RED.settings.userDir || process.cwd();
  const claimTtlMs = claimHours * 60 * 60 * 1000;
  const presence = state.createPresenceState({
    claimTtlMs,
    publish(snapshot) {
      RED.comms.publish('redkern/presence', snapshot);
    }
  });

  (async () => {
    try {
      const saved = await state.loadClaims(userDir);
      const now = Date.now();
      for (const claim of saved) {
        if (claim?.tab && claim?.ownerUsername && claim.expiresAt > now) {
          presence.claim({
            tab: claim.tab,
            reason: claim.reason,
            ticket: claim.ticket,
            user: { username: claim.ownerUsername, displayName: claim.owner }
          });
          const restored = presence.claims.find((item) => item.tab === claim.tab);
          if (restored) restored.expiresAt = claim.expiresAt;
        }
      }
    } catch (error) {
      RED.log.error(`[redkern:presence] CLAIM_LOAD_FAILED: ${error.message}`);
    }
  })();

  async function persistClaims() {
    try { await state.saveClaims(userDir, presence.claims); }
    catch (error) { RED.log.error(`[redkern:presence] CLAIM_SAVE_FAILED: ${error.message}`); }
  }

  const snapshotRoute = palette.createRouteRegistry({
    method: 'GET',
    path: '/snapshot',
    permission: palette.names.permRead,
    handler: async (_request, response) => response.json(presence.snapshot())
  });
  const heartbeatRoute = palette.createRouteRegistry({
    method: 'POST',
    path: '/heartbeat',
    permission: palette.names.permWrite,
    handler: async (request, response) => {
      const user = request.user;
      if (!user) throw new PublicError(401, 'Authentication required', { code: 'UNAUTHENTICATED' });
      const body = request.body || {};
      const result = presence.heartbeat({
        sessionId: body.sessionId,
        activeTab: body.activeTab,
        dirtyTabs: body.dirtyTabs,
        user
      });
      if (result.evicted) pluginContext.log.warn('Session evicted because the 200-session limit was reached', { key: 'SESSION_EVICTED' });
      await persistClaims();
      response.status(200).json({ ok: true, evicted: result.evicted });
    }
  });
  const claimRoute = palette.createRouteRegistry({
    method: 'POST',
    path: '/claim',
    permission: palette.names.permWrite,
    handler: async (request, response) => {
      const user = request.user;
      if (!user) throw new PublicError(401, 'Authentication required', { code: 'UNAUTHENTICATED' });
      try {
        const claim = presence.claim({ tab: request.body?.tab, reason: request.body?.reason, ticket: request.body?.ticket, user });
        await persistClaims();
        response.status(200).json(claim);
      } catch (error) {
        if (error?.code === 'CLAIMED') throw new PublicError(409, 'Tab is already claimed', { code: 'CLAIMED' });
        if (error?.status === 400) throw new PublicError(400, error.message, { code: error.code });
        if (error?.status === 403) throw new PublicError(403, error.message, { code: error.code });
        throw error;
      }
    }
  });
  const releaseRoute = palette.createRouteRegistry({
    method: 'DELETE',
    path: '/claim',
    permission: palette.names.permWrite,
    handler: async (request, response) => {
      const user = request.user;
      if (!user) throw new PublicError(401, 'Authentication required', { code: 'UNAUTHENTICATED' });
      try {
        const admin = hasPermission(user, 'redkern.presence.admin');
        const result = presence.release(request.body?.tab, user, { admin, reason: request.body?.reason });
        await persistClaims();
        response.status(200).json({ ok: Boolean(result), released: result?.released || null });
      } catch (error) {
        if (error?.status === 403) throw new PublicError(403, error.message, { code: error.code });
        throw error;
      }
    }
  });
  snapshotRoute.add(PLUGIN_ID, true);
  heartbeatRoute.add(PLUGIN_ID, true);
  claimRoute.add(PLUGIN_ID, true);
  releaseRoute.add(PLUGIN_ID, true);

  const sessionTimer = setInterval(() => presence.snapshot(), 10000);
  sessionTimer.unref?.();

  const pendingUsers = [];
  const auditHandler = new EventEmitter();
  auditHandler.on('log', (message) => {
    if (message?.level !== 98 || message.event !== 'flows.set') return;
    pendingUsers.push({
      username: message.user?.username || message.user?.name || message.user?.id || null,
      at: Date.now()
    });
    if (pendingUsers.length > 20) pendingUsers.shift();
  });
  if (typeof RED.log?.addHandler === 'function') RED.log.addHandler(auditHandler);

  function takeDeployUser() {
    const now = Date.now();
    while (pendingUsers.length && now - pendingUsers[0].at > 60000) pendingUsers.shift();
    return pendingUsers.shift()?.username || null;
  }

  let previousFlows = null;
  function tabChangedTabs(event) {
    const flows = event?.config?.flows;
    if (!Array.isArray(flows)) return [];
    if (!previousFlows) {
      previousFlows = flows;
      return [];
    }
    const mapTab = (nodes) => {
      const tabs = new Map();
      for (const node of nodes || []) {
        if (node?.type === 'tab') tabs.set(node.id, node);
        else if (node?.z) tabs.set(node.id, { id: node.z });
      }
      return tabs;
    };
    const previous = mapTab(previousFlows);
    const current = mapTab(flows);
    const ids = new Set();
    for (const [id, node] of current) {
      if (node.type === 'tab') {
        if (JSON.stringify(node) !== JSON.stringify(previous.get(id))) ids.add(id);
      } else if (previous.get(id)?.id !== node.id) ids.add(node.id);
    }
    for (const [id, node] of previous) {
      if (!current.has(id) && node.type === 'tab') ids.add(id);
      if (!current.has(id) && node.z) ids.add(node.z);
    }
    for (const id of event?.diff?.added || []) if (current.has(id)) ids.add(current.get(id).type === 'tab' ? id : current.get(id).id);
    for (const id of event?.diff?.changed || []) if (current.has(id)) ids.add(current.get(id).type === 'tab' ? id : current.get(id).id);
    for (const id of event?.diff?.removed || []) if (previous.has(id)) ids.add(previous.get(id).type === 'tab' ? id : previous.get(id).id);
    previousFlows = flows;
    return Array.from(ids).filter((id) => typeof id === 'string');
  }

  const flowsStartedHandler = (event) => {
    const tabs = tabChangedTabs(event);
    const deployerUsername = takeDeployUser();
    for (const tab of tabs) {
      const claim = presence.claims.find((item) => item.tab === tab);
      if (!claim) continue;
      if (deployerUsername && claim.ownerUsername === deployerUsername) {
        presence.release(tab, { username: claim.ownerUsername }, { admin: true });
        persistClaims();
        continue;
      }
      RED.comms.publish('redkern/presence/deploy', { type: 'CLAIM_OVERRIDDEN', tab, owner: claim.owner, at: Date.now() });
      RED.log.warn(`[redkern:presence] CLAIM_OVERRIDDEN tab=${tab} owner=${claim.owner} deployer=${deployerUsername || 'unknown'}`);
    }
    persistClaims();
  };
  RED.events?.on?.('flows:started', flowsStartedHandler);

  RED.log.info(`[redkern:presence] plugin ready; mode=${mode}; claimTtlHours=${claimHours}`);
  return {
    state: 'ready',
    mode,
    claimTtlMs,
    presence,
    close() {
      clearInterval(sessionTimer);
      presence.close();
      snapshotRoute.remove(PLUGIN_ID);
      heartbeatRoute.remove(PLUGIN_ID);
      claimRoute.remove(PLUGIN_ID);
      releaseRoute.remove(PLUGIN_ID);
      if (typeof RED.log?.removeHandler === 'function') RED.log.removeHandler(auditHandler);
      RED.events?.removeListener?.('flows:started', flowsStartedHandler);
    }
  };
}

module.exports = { start };
