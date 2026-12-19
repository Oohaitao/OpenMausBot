"""The first whole second after the empty GBrain snapshot, 2026-12-19 13:15:34.375106 UTC.

Keep the deployment override in sync with the host. Never derive this from a
worker restart, a retry time or the value of a remote serial ID.
"""
import os
from datetime import datetime, timezone

MEMORY_SINCE = max(1797686135, int(os.getenv("OPENMAUSBOT_MEMORY_SINCE", "1797686135")))
MEMORY_START = datetime.fromtimestamp(MEMORY_SINCE, timezone.utc).replace(tzinfo=None)
HISTORICAL_MEMORY = {"status": "HISTORICAL", "reason": "BEFORE_MEMORY_RESET"}
