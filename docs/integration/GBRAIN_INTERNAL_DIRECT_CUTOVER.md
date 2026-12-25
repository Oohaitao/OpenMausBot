# Phase 1: GBrain Internal Native Direct API Cutover Guide

This guide covers switching co-located OpenMausBot (Node host) and Alpha-X (5 Python processes: `quant_api`, `news`, `research`, `shadow_cycle`, `memory`) from legacy internal MCP + OAuth + `docker exec` private-forget workarounds to GBrain's dedicated local internal direct HTTP/JSON API (`/internal/v1/...`).

## What Changed

1. **Zero internal OAuth / MCP ceremony**: Removed internal `client_credentials` token exchange, dual credential files (`GBRAIN_CREDENTIAL_FILE`, `GBRAIN_OAUTH_*`, `GBRAIN_CLIENT_*`), MCP `initialize`/`tools/list`/`request_tools` handshakes, and text-fence unwrapping.
2. **Native private & account withdrawal**: Removed `docker exec <container> gbrain forget ...` and `OPENMAUSBOT_GBRAIN_CONTAINER` from `server/agency/private-facts.ts`. Private self memories (`agent_private`), account memories (`account_private`), and shared knowledge (`shared_knowledge`) all withdraw natively via `POST /internal/v1/memories/withdraw` with 5-dimension ownership enforcement.
3. **External MCP surface untouched**: Port `30082` (`/mcp` + OAuth 2.1) stays completely unchanged for external agents (Codex, Claude Code, AGY, ChatGPT).

## Environment Templates

### Option A — Shared Unix Domain Socket (Recommended for Docker bridge containers)

On GBrain container (sharing mounted `/app/gbrain/gbrain_data` with host):
```bash
GBRAIN_INTERNAL_SOCKET=/app/gbrain/gbrain_data/internal.sock
GBRAIN_INTERNAL_SOCKET_MODE=0660
```

On OpenMausBot Node host & `/etc/openmausbot/gbrain-internal.env` (shared by all 5 Alpha-X Python systemd units):
```bash
GBRAIN_INTERNAL_SOCKET=/app/gbrain/gbrain_data/internal.sock
GBRAIN_TIMEOUT_SECONDS=120
```

### Option B — Loopback TCP (Host-networked container or bare-metal)

On GBrain:
```bash
gbrain serve --http --port 30082 --bind 0.0.0.0 --internal-port 30083 --internal-bind 127.0.0.1
```

On OpenMausBot Node host & `/etc/openmausbot/gbrain-internal.env`:
```bash
GBRAIN_INTERNAL_URL=http://127.0.0.1:30083
GBRAIN_TIMEOUT_SECONDS=120
```

> **Security invariant**: Both GBrain server and OpenMausBot/Alpha-X clients strictly refuse any non-loopback `GBRAIN_INTERNAL_URL` (e.g., `0.0.0.0`, LAN IPs, or public domains). Never expose the internal port or socket to any reverse proxy or tunnel.

## Cutover Steps (After Gemini Phase 1 Acceptance)

1. Deploy the new GBrain binary (backing up `/app/gbrain/cpu/gbrain` first) and enable `GBRAIN_INTERNAL_SOCKET` (or `GBRAIN_INTERNAL_PORT=30083`).
2. Verify local health probe:
   - TCP: `curl -s http://127.0.0.1:30083/internal/v1/health | jq .`
   - Unix socket: `curl -s --unix-socket /app/gbrain/gbrain_data/internal.sock http://localhost/internal/v1/health | jq .`
3. Create `/etc/openmausbot/gbrain-internal.env` with `GBRAIN_INTERNAL_URL` or `GBRAIN_INTERNAL_SOCKET` and update OpenMausBot Node env (removing legacy `GBRAIN_MCP_URL`, `GBRAIN_OAUTH_*`, `GBRAIN_CLIENT_*`, `GBRAIN_CREDENTIAL_FILE`, `OPENMAUSBOT_GBRAIN_CONTAINER`).
4. Reload systemd units and restart OpenMausBot + Alpha-X workers (`openmausbot-quant.target`).

## Rollback

1. Restore previous GBrain binary backup and previous OpenMausBot commit/env files.
2. External MCP (`:30082`) and PostgreSQL schema are untouched by Phase 1, so rollback is instant and data-loss-free.
