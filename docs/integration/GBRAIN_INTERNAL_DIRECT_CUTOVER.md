# Phase 1: GBrain Internal Native Direct API Cutover Guide

This guide covers switching trusted intranet OpenMausBot (Node host) and OpenMausBot Quant (5 Python processes: `quant_api`, `news`, `research`, `shadow_cycle`, `memory`) from legacy internal MCP + OAuth + `docker exec` private-forget workarounds to GBrain's dedicated private-network internal direct HTTP/JSON API (`/internal/v1/...`).

## What Changed

1. **Zero internal OAuth / MCP ceremony**: Removed internal `client_credentials` token exchange, dual credential files (`GBRAIN_CREDENTIAL_FILE`, `GBRAIN_OAUTH_*`, `GBRAIN_CLIENT_*`), MCP `initialize`/`tools/list`/`request_tools` handshakes, and text-fence unwrapping.
2. **Native private & account withdrawal**: Removed `docker exec <container> gbrain forget ...` and `OPENMAUSBOT_GBRAIN_CONTAINER` from `server/agency/private-facts.ts`. Private self memories (`agent_private`), account memories (`account_private`), and shared knowledge (`shared_knowledge`) all withdraw natively via `POST /internal/v1/memories/withdraw` with 5-dimension ownership enforcement.
3. **External MCP surface untouched**: Port `30082` (`/mcp` + OAuth 2.1) stays completely unchanged for external agents (Codex, Claude Code, AGY, ChatGPT).
4. **Private-network-wide direct policy (Allow Intranet, Block Public Internet)**: Allows loopback, RFC1918 LAN (`10/8`, `172.16/12`, `192.168/16`), CGNAT/Tailscale (`100.64/10`), IPv6 ULA/link-local (`fc00::/7`, `fe80::/10`), IPv4-mapped IPv6, `*.local`, and internal container hostnames (covering Home-Intel, Home-AMD, Windows 11 LAN, and Docker bridge networks). Public IPs, public domains, and public reverse-proxy headers (`CF-Connecting-IP`, `True-Client-IP`, public `X-Forwarded-For`) are hard-blocked (`403 private_network_only`).

## Environment Templates

### Option A — Docker Bridge Port Mapping + Intranet HTTP on Port `30083` (Recommended Default)

On GBrain Docker container (map port `-p 30083:30083` in addition to existing `30082`):
```bash
GBRAIN_INTERNAL_PORT=30083
GBRAIN_INTERNAL_BIND=0.0.0.0
# Or via CLI:
# gbrain serve --http --port 30082 --bind 0.0.0.0 --internal-port 30083 --internal-bind 0.0.0.0
```

On OpenMausBot Node host & `/etc/openmausbot/gbrain-internal.env` (shared by all 5 OpenMausBot Quant Python systemd units under `/opt/openmausbot/quant`):
```bash
# Same host (Home-Intel):
GBRAIN_INTERNAL_URL=http://127.0.0.1:30083
# Or cross-host LAN caller (e.g., Home-AMD / Windows 11):
# GBRAIN_INTERNAL_URL=http://<Home-Intel内网IP>:30083
GBRAIN_TIMEOUT_SECONDS=120
```

> **CRITICAL SECURITY RULE**: **NEVER expose port `30083` to any public reverse proxy (nginx/Caddy public vhost), Cloudflare Tunnel, or WAN port forwarding.** GBrain rejects inbound public IPs and `CF-Connecting-IP` / `True-Client-IP` / public `X-Forwarded-For` headers with HTTP `403 private_network_only`, and OpenMausBot / OpenMausBot Quant clients refuse public IPs and public domains.

### Option B — Optional Local Unix Domain Socket (Same-Host Alternative)

On GBrain container (host `/app/gbrain/gbrain_data` mounted at container `/data`):
```bash
GBRAIN_INTERNAL_SOCKET=/data/internal.sock
GBRAIN_INTERNAL_SOCKET_MODE=0660
```

On OpenMausBot Node host & `/etc/openmausbot/gbrain-internal.env`:
```bash
GBRAIN_INTERNAL_SOCKET=/app/gbrain/gbrain_data/internal.sock
GBRAIN_TIMEOUT_SECONDS=120
```

## OpenMausBot Quant Systemd Drop-In Coverage (All 5 Processes)

Repository source lives in `quant/` and deploys to `/opt/openmausbot/quant`. All 5 services have systemd drop-in templates under `deploy/systemd/quant/` loading `EnvironmentFile=-/etc/openmausbot/gbrain-internal.env`:

| Service Unit | Drop-In Template |
| :--- | :--- |
| `openmausbot-quant-api.service` | `openmausbot-quant-api.service.d/gbrain-internal.conf` |
| `openmausbot-quant-worker@news.service` | `openmausbot-quant-worker@news.service.d/quant-memory.conf` |
| `openmausbot-quant-worker@shadow_cycle.service` | `openmausbot-quant-worker@shadow_cycle.service.d/memory.conf` |
| `openmausbot-quant-worker@research.service` | `openmausbot-quant-worker@research.service.d/gbrain-internal.conf` |
| `openmausbot-memory-worker.service` | `openmausbot-memory-worker.service.d/gbrain-internal.conf` |

## Phase 2 Native Cognitive Endpoints

| Endpoint | Purpose |
| :--- | :--- |
| `POST /internal/v1/memories/index` | L0 compact disclosure directory + same-window active skills + Chinese temporal parsing |
| `POST /internal/v1/memories/expand` | L1 anchor context / L2 full original expansion (strict 5D checked) |
| `POST /internal/v1/mental-models/get` | Subject+topic mental model lookup (with optional version history) |
| `POST /internal/v1/mental-models/list` | Scoped mental model listing |
| `POST /internal/v1/mental-models/refresh` | Mental model refresh with causal links & immutable version history |
| `POST /internal/v1/consolidation/run` | Five-scale incremental consolidation (`day`/`week`/`month`/`quarter`/`year`, `Asia/Shanghai`) |
| `POST /internal/v1/consolidation/status` | Watermarks, segments, and authority whitelist status |

## Cutover Steps (After Gemini Phase 1 Acceptance)

1. Deploy the new GBrain binary (backing up `/app/gbrain/cpu/gbrain` first), map Docker bridge port `30083:30083`, and set `GBRAIN_INTERNAL_PORT=30083` + `GBRAIN_INTERNAL_BIND=0.0.0.0` (or optional `GBRAIN_INTERNAL_SOCKET`).
2. Verify private-network health probe:
   - Same-host TCP: `curl -s http://127.0.0.1:30083/internal/v1/health | jq .`
   - LAN peer TCP: `curl -s http://<Home-Intel内网IP>:30083/internal/v1/health | jq .`
   - Optional Unix socket: `curl -s --unix-socket /app/gbrain/gbrain_data/internal.sock http://localhost/internal/v1/health | jq .`
3. Create `/etc/openmausbot/gbrain-internal.env` with `GBRAIN_INTERNAL_URL=http://127.0.0.1:30083` (or `http://<Home-Intel内网IP>:30083` / `GBRAIN_INTERNAL_SOCKET`), install all 5 systemd drop-ins above, and update OpenMausBot Node env (removing legacy `GBRAIN_MCP_URL`, `GBRAIN_OAUTH_*`, `GBRAIN_CLIENT_*`, `GBRAIN_CREDENTIAL_FILE`, `OPENMAUSBOT_GBRAIN_CONTAINER`).
4. Run `systemctl daemon-reload` and restart OpenMausBot + Quant workers (`openmausbot-quant.target`).

## Rollback

1. Restore previous GBrain binary backup and previous OpenMausBot commit/env files.
2. External MCP (`:30082`) and PostgreSQL schema are untouched by Phase 1, so rollback is instant and data-loss-free.
