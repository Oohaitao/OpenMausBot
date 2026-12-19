/** First whole second after verifying zero facts, pages and chunks at 2026-12-19 13:15:34.375106 UTC.
 * Use the same OPENMAUSBOT_MEMORY_SINCE (UTC seconds) as services/memory_epoch.py for later resets. */
export const memoryEpoch = Math.max(1797686135, Number(process.env.OPENMAUSBOT_MEMORY_SINCE ?? 1797686135));
export const memoryStartMs = memoryEpoch * 1000;
