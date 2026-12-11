# @redkern/node-red-presence

Shared editor presence, undeployed-change visibility, and soft tab claims for Node-RED 4.1 and 5.x.

## Requirements

- Node.js `^22`, `^24`, or `>=26`
- Node-RED `>=4.1.0 <6.0.0`
- `adminAuth` enabled in Node-RED

The plugin registers no routes if `adminAuth` is not configured. Users need the
`redkern.presence.read` permission to view snapshots and
`redkern.presence.write` to send heartbeats or manage their own claims.
Users with `redkern.presence.admin` can release another user's claim, with a
required reason. Administrative release uses Node-RED's permission middleware
to check both the user's permissions and the token's scope.

## Configuration

| Environment variable | Default | Description |
| --- | --- | --- |
| `REDKERN_PRESENCE_ENABLED` | `true` | Set to `false` or `0` to disable the plugin |
| `REDKERN_PRESENCE_CLAIM_TTL_HOURS` | `4` | Claim lifetime, from 1 to 24 hours |
| `REDKERN_PRESENCE_MODE` | `warn` | v1 supports `warn`; enforcement is not available |

The same values can be set in Node-RED settings using the `redkernPresence`
prefix, for example `redkernPresenceClaimTtlHours`.

## Behavior and privacy

- Each authenticated editor tab sends a heartbeat every 10 seconds, including
  its active tab and IDs of tabs with undeployed changes.
- Sessions expire after 30 seconds without a heartbeat and are held in memory
  only. The coalesced snapshot reaches other editors up to one second later,
  plus network and browser scheduling delay. At most 200 sessions are retained.
- The runtime publishes coalesced full snapshots on `redkern/presence`.
- The sidebar shows active users, undeployed changes, and claims. It warns when
  opening or first editing a tab with another user's undeployed changes or claim.
- Claims are soft coordination signals: they do not block deploys. The editor
  offers claim lifetimes of 1, 4, 8, or 24 hours; API requests without a
  lifetime use the configured TTL. A claim can be released by its owner and
  is released after its owner's deploy changes that tab.
- A deploy that changes another user's claimed tab is logged as
  `CLAIM_OVERRIDDEN` and notifies the claim owner in the editor.
- Only usernames, tab IDs, claim metadata, and timestamps are shared. Flow
  contents and node configuration are not sent or persisted.
- Claims survive restarts in
  `<userDir>/.redkern-presence/claims.json`; presence sessions do not.

When `@redkern/node-red-flow-folders` has a version 1 layout, the sidebar groups
users, changes, and claims by its folder paths. Without folder metadata, the
sidebar remains ungrouped.

## Development

```sh
npm ci
npm run check
```

The check includes unit and integration tests, localization and requirement
checks, package checks, and `node-red-dev validate`.
