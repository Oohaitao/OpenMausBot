import type { createSharedMemory } from "../shared-memory.ts";

/**
 * Withdraw a private fact (agent_private or account_private) natively via
 * GBrain's internal direct API — no docker exec container workaround required.
 */
export async function expirePrivateFact(
  client: ReturnType<typeof createSharedMemory>,
  input: { id: string; requestId: string; reason: string; entity?: string },
) {
  if (input.entity && typeof client.forgetPrivate === "function") {
    return client.forgetPrivate({
      id: input.id,
      requestId: input.requestId,
      reason: input.reason,
      entity: input.entity,
    });
  }
  return client.forget({
    id: input.id,
    requestId: input.requestId,
    reason: input.reason,
    ...(input.entity ? { entity: input.entity } : {}),
  });
}
