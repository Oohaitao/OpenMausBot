# Personal native X-Brain bridge

The deployed bridge source is `native/bridge/bridge.mjs`. It replaces the old
Docker-only `integration/bridge.mjs` with the native Node.js adapter.
Run it with the existing systemd service. Set `OMB_BRIDGE_DIR` to the local
integration data directory, `OMB_BRIDGE_OMB_URL` to the intended MausBot
endpoint, and `OMB_BRIDGE_BIND` to the intended listener address. The bridge
uses the existing private TLS and client authentication files, bot identity
file and persistent idempotency state under that directory. Keep these files
outside source control. Project, thread and agent scope remain unchanged.

The local Caddyfile, credentials, state, test outputs, compiled release and
Caddy binary are server deployment artifacts; do not commit them. The active
production directory and service are not modified by this source commit.

Pairing now defaults to email when the environment advertises email sign-in;
an explicit pairing code or manually selected mode retains precedence.
