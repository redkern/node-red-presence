'use strict';

const { EventEmitter } = require('node:events');
const { init, PublicError } = require('@redkern/node-red-kit');
const state = require('./state');

const PLUGIN_ID = 'redkern-presence';

function usernameFrom(user) {
  return user?.username || user?.name || user?.id || null;
}

function changedTabs(event, previousFlows = []) {
  const flows = event?.config?.flows;
  const diff = event?.diff;
  if (!Array.isArray(flows) || !diff) return [];
  const previousById = new Map(previousFlows.filter((node) => typeof node?.id === 'string').map((node) => [node.id, node]));
  const currentById = new Map(flows.filter((node) => typeof node?.id === 'string').map((node) => [node.id, node]));
  const changed = new Set();
  for (const id of [
    ...(diff.added || []),
    ...(diff.changed || []),
    ...(diff.removed || []),
    ...(diff.rewired || []),
    ...(diff.flowChanged || [])
  ]) {
    if (typeof id !== 'string') continue;
    const previousNode = previousById.get(id);
    if (previousNode?.type === 'tab') changed.add(previousNode.id);
    else if (previousNode?.z) changed.add(previousNode.z);
    const currentNode = currentById.get(id);
    if (currentNode?.type === 'tab') changed.add(currentNode.id);
    else if (currentNode?.z) changed.add(currentNode.z);
  }
  return Array.from(changed);
}

function start(RED) {
  const palette = init(RED, {
    domain: 'presence',
    settingsType: 'redkern-presence',
    enabledByDefault: true,
    params: {
      claimTtlHours: { type: 'int', min: 1, max: 24, default: 4 },
      mode: { type: 'enum', values: ['warn'], default: 'warn' }
    }
  });
  if (!palette.enabled) {
    RED.log.info('[redkern:presence] disabled');
    return { state: 'disabled', reason: palette.disabledReason?.code };
  }
  if (!palette.config.ok) {
    RED.log.error(`[redkern:presence] invalid configuration: ${JSON.stringify(palette.config.errors)}`);
    return { state: 'disabled', reason: 'CONFIG_INVALID' };
  }
  if (!RED.settings?.adminAuth) {
    RED.log.warn('[redkern:presence] disabled: adminAuth is required');
    return { state: 'disabled', reason: 'ADMIN_AUTH_REQUIRED' };
  }
  const pluginContext = palette.plugin({ id: PLUGIN_ID });

  const { claimTtlHours: claimHours, mode } = palette.config.value;
  const userDir = RED.settings.userDir || process.cwd();
  const claimTtlMs = claimHours * 60 * 60 * 1000;
  const presence = state.createPresenceState({
    claimTtlMs,
    publish(snapshot) {
      RED.comms.publish('redkern/presence', snapshot);
    }
  });

  let claimsLoadError = null;
  const claimsReady = state.loadClaims(userDir)
    .then((saved) => presence.restoreClaims(saved))
    .catch((error) => {
      claimsLoadError = error;
      RED.log.error(`[redkern:presence] CLAIM_LOAD_FAILED: ${error.message}`);
    });

  let persistQueue = Promise.resolve();

  async function persistClaims() {
    const save = persistQueue.then(
      () => state.saveClaims(userDir, presence.claims),
      () => state.saveClaims(userDir, presence.claims)
    );
    persistQueue = save.catch((error) => {
      RED.log.error(`[redkern:presence] CLAIM_SAVE_FAILED: ${error.message}`);
    });
    return save;
  }

  async function ensureClaimsReady() {
    await claimsReady;
    if (claimsLoadError) {
      throw new PublicError(503, 'Presence claims are unavailable', { code: 'CLAIMS_UNAVAILABLE' });
    }
  }

  const snapshotRoute = palette.createRouteRegistry({
    method: 'GET',
    path: '/snapshot',
    permission: palette.names.permRead,
    handler: async (_request, response) => {
      await ensureClaimsReady();
      response.json(presence.snapshot());
    }
  });
  const heartbeatRoute = palette.createRouteRegistry({
    method: 'POST',
    path: '/heartbeat',
    permission: palette.names.permWrite,
    handler: async (request, response) => {
      const user = request.user;
      if (!user) throw new PublicError(401, 'Authentication required', { code: 'UNAUTHENTICATED' });
      const body = request.body || {};
      try {
        const result = presence.heartbeat({
          sessionId: body.sessionId,
          activeTab: body.activeTab,
          dirtyTabs: body.dirtyTabs,
          user
        });
        if (result.evicted && !sessionLimitWarned) {
          sessionLimitWarned = true;
          pluginContext.log.warn('Session evicted because the 200-session limit was reached', { key: 'SESSION_EVICTED' });
        }
        response.status(200).json({ ok: true, evicted: result.evicted });
      } catch (error) {
        if (error?.status === 400) throw new PublicError(400, error.message, { code: error.code });
        if (error?.status === 409) throw new PublicError(409, error.message, { code: error.code });
        throw error;
      }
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
        await ensureClaimsReady();
        const claim = presence.claim({ tab: request.body?.tab, reason: request.body?.reason, ticket: request.body?.ticket, user });
        await persistClaims();
        response.status(200).json(claim);
      } catch (error) {
        if (error?.code === 'CLAIMED') {
          throw new PublicError(409, `Tab is already claimed by ${error.owner}`, { code: 'CLAIMED' });
        }
        if (error?.status === 400) throw new PublicError(400, error.message, { code: error.code });
        if (error?.status === 403) throw new PublicError(403, error.message, { code: error.code });
        if (error instanceof PublicError) throw error;
        throw error;
      }
    }
  });
  function releaseHandler(admin) {
    return async (request, response) => {
      const user = request.user;
      if (!user) throw new PublicError(401, 'Authentication required', { code: 'UNAUTHENTICATED' });
      try {
        await ensureClaimsReady();
        const result = presence.release(request.body?.tab, user, { admin, reason: request.body?.reason });
        if (result) {
          await persistClaims();
          if (admin && result.released.ownerUsername !== usernameFrom(user)) {
            RED.log.warn(`[redkern:presence] CLAIM_ADMIN_RELEASE ${JSON.stringify({
              tab: result.released.tab,
              owner: result.released.owner,
              actor: usernameFrom(user),
              reason: result.reason
            })}`);
          }
        }
        response.status(200).json({ ok: Boolean(result), released: result?.released || null });
      } catch (error) {
        if (error?.status === 403) throw new PublicError(403, error.message, { code: error.code });
        if (error?.status === 400) throw new PublicError(400, error.message, { code: error.code });
        if (error instanceof PublicError) throw error;
        throw error;
      }
    };
  }
  const releaseRoute = palette.createRouteRegistry({
    method: 'DELETE',
    path: '/claim',
    permission: palette.names.permWrite,
    handler: releaseHandler(false)
  });
  // The kit exposes the user but not the token scope, so check the latter with
  // Node-RED's own authorization middleware before entering the kit route.
  RED.httpAdmin.use(`${palette.names.routeBase}/admin-claim`, RED.auth.needsPermission('redkern.presence.admin'));
  const adminReleaseRoute = palette.createRouteRegistry({
    method: 'DELETE',
    path: '/admin-claim',
    permission: palette.names.permWrite,
    handler: releaseHandler(true)
  });
  snapshotRoute.add(PLUGIN_ID, true);
  heartbeatRoute.add(PLUGIN_ID, true);
  claimRoute.add(PLUGIN_ID, true);
  releaseRoute.add(PLUGIN_ID, true);
  adminReleaseRoute.add(PLUGIN_ID, true);

  let sessionLimitWarned = false;
  const sessionTimer = setInterval(() => presence.snapshot(), 10000);
  sessionTimer.unref?.();
  const claimTimer = setInterval(() => {
    const before = presence.claims.length;
    presence.snapshot();
    if (presence.claims.length !== before) {
      void persistClaims().catch((error) => {
        RED.log.error(`[redkern:presence] CLAIM_EXPIRY_PERSIST_FAILED: ${error.message}`);
      });
    }
  }, 60000);
  claimTimer.unref?.();

  const pendingUsers = [];
  const auditHandler = new EventEmitter();
  auditHandler.on('log', (message) => {
    if (message?.level !== 98 || message.event !== 'flows.set') return;
    pendingUsers.push({
      username: usernameFrom(message.user),
      type: message.type,
      at: message.timestamp || Date.now()
    });
    if (pendingUsers.length > 20) pendingUsers.splice(0, pendingUsers.length - 20);
  });
  if (typeof RED.log?.addHandler === 'function') RED.log.addHandler(auditHandler);

  function takeDeployUser(type) {
    const now = Date.now();
    while (pendingUsers.length && now - pendingUsers[0].at > 5000) pendingUsers.shift();
    const index = pendingUsers.findIndex((entry) => entry.type === type);
    return index < 0 ? null : pendingUsers.splice(index, 1)[0];
  }

  let pendingDeploy = null;
  const initialConfig = typeof RED.nodes?.getFlows === 'function' ? RED.nodes.getFlows() : null;
  let previousFlows = Array.isArray(initialConfig?.flows) ? initialConfig.flows : [];
  const flowsStartingHandler = (event) => {
    pendingDeploy = null;
    const audit = takeDeployUser(event?.type);
    if (audit) pendingDeploy = { username: audit.username, at: Date.now() };
  };
  const flowsStartedHandler = async (event) => {
    const deploy = pendingDeploy;
    pendingDeploy = null;
    const tabs = changedTabs(event, previousFlows);
    if (Array.isArray(event?.config?.flows)) previousFlows = event.config.flows;
    if (!deploy || Date.now() - deploy.at > 30000) return;
    for (const tab of tabs) {
      const claim = presence.claims.find((item) => item.tab === tab);
      if (!claim) continue;
      if (deploy.username && claim.ownerUsername === deploy.username) {
        presence.releaseByDeploy(tab, { username: deploy.username });
        continue;
      }
      const eventData = {
        event: 'CLAIM_OVERRIDDEN',
        type: 'CLAIM_OVERRIDDEN',
        tab,
        owner: claim.owner,
        recipientUsername: claim.ownerUsername,
        deployer: deploy.username || 'unknown',
        at: Date.now()
      };
      RED.comms.publish('redkern/presence/deploy', eventData);
      RED.log.warn(`[redkern:presence] CLAIM_OVERRIDDEN ${JSON.stringify({
        tab,
        owner: claim.owner,
        deployer: deploy.username || 'unknown'
      })}`);
      if (typeof RED.log.audit === 'function') RED.log.audit(eventData);
    }
    try {
      await persistClaims();
    } catch (error) {
      RED.log.error(`[redkern:presence] CLAIM_DEPLOY_PERSIST_FAILED: ${error.message}`);
    }
  };
  RED.events?.on?.('flows:starting', flowsStartingHandler);
  RED.events?.on?.('flows:started', flowsStartedHandler);

  RED.log.info(`[redkern:presence] plugin ready; mode=${mode}; claimTtlHours=${claimHours}`);
  return {
    state: 'ready',
    mode,
    claimTtlMs,
    presence,
    close() {
      clearInterval(sessionTimer);
      clearInterval(claimTimer);
      presence.close();
      snapshotRoute.remove(PLUGIN_ID);
      heartbeatRoute.remove(PLUGIN_ID);
      claimRoute.remove(PLUGIN_ID);
      releaseRoute.remove(PLUGIN_ID);
      adminReleaseRoute.remove(PLUGIN_ID);
      if (typeof RED.log?.removeHandler === 'function') RED.log.removeHandler(auditHandler);
      RED.events?.removeListener?.('flows:starting', flowsStartingHandler);
      RED.events?.removeListener?.('flows:started', flowsStartedHandler);
    }
  };
}

module.exports = { start, changedTabs };
