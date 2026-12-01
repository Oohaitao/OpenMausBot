# Application Center publish contract

The client requires Node.js 24 and a `tar` executable with ustar support. Set `XBRAIN_APP_PUBLISH_URL` to the X-Brain HTTP(S) origin and `XBRAIN_APP_PUBLISH_TOKEN_FILE` to the scoped release credential supplied to this Bot. The token file and the application build output are separate paths.

```json
{
  "schemaVersion": 1,
  "visibility": "public",
  "key": "btc-flow-dashboard",
  "name": "BTC 资金流分析",
  "description": "使用 Alpha-X 市场数据",
  "version": "1.0.0",
  "entry": "index.html",
  "targets": ["alpha-x"],
  "requestedCapabilities": ["alpha.market.read"],
  "source": { "kind": "openmausbot", "botId": "<real-bot-id>" }
}
```

The targets are `x-brain` and `alpha-x`. Keep the same key to release another version of the same app. The API accepts multipart `manifest` JSON text and `archive` containing a gzipped ustar package. The entry and its assets must be present in that package. JS should load from a separate file so it can run under the application Origin's CSP.

The host sets `hostOrigin` in the iframe URL fragment for an embedded app with granted capabilities. Send requests to that Origin and check the response's Origin and sender window.

```js
const host = new URLSearchParams(location.hash.slice(1)).get('hostOrigin')
const id = crypto.randomUUID()
window.parent.postMessage({
  protocol: 'xbrain.app.v1', type: 'request', id,
  method: 'alpha.market.flow', params: {symbol: 'BTC', exchange: 'hyperliquid', window: '24h'}
}, host)
```

Responses carry `protocol`, `type: "response"`, `id`, and `ok`. Successful responses contain `data.observedAt` and `data.result`. Failures contain `error`. A request can be cancelled with the original ID and `type: "cancel"`.

| Capability | Methods |
|---|---|
| `alpha.market.read` | `alpha.market.snapshot`, `alpha.market.flow` |
| `alpha.research.write` | `alpha.research.submit` with `idempotencyKey`, then `alpha.research.status`, `alpha.research.cancel` or `alpha.research.resume` with `taskId` |
| `xbrain.agents.read` | `xbrain.agents.summary` with empty parameters |
| `xbrain.tasks.write` | `xbrain.task.submit` with `idempotencyKey`, `xbrain.task.status` with `taskId`, `xbrain.task.cancel` with `taskId` and `version`, `xbrain.task.recover` with `taskId`, `version` and a new `idempotencyKey` |

Task and idempotency identifiers are UUIDs. X-Brain analysis requires a project binding and an enabled managed analysis target. Alpha-X research uses the selected host account's saved lab settings. The host asks the user to confirm task changes.

## Verification and memory receipts

Static packages are explicitly public code and assets. Do not include account data, credentials, private snapshots or source workspaces. Keep private Local Apps in OpenMausBot. The server checks the staged entry through the configured HTTPS Origin before registering or activating a version; a failed check leaves the previous version unchanged. The release receipt includes verification.status, observedAt, httpStatus and entrySha256. The client performs an unauthenticated entry readback for an active version. A pending version is not publicly readable until activation; an unconfirmed readback is not proof of failure or rollback. Use the existing application center to inspect the version or explicitly retry verification.

After a verified version is active and bound to a project, X-Brain can queue a single release evidence reference under its existing default memory policy. Do not separately write that receipt to GBrain. Alpha-X owns private research findings and delivers only a bounded completed-job reference through the existing bridge when memory is authorized. Queued is not published; actual readback belongs to the existing memory publisher.
