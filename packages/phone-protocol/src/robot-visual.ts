/** Stable visual identities, independent of provider, runtime state and financial results. */
export const ROBOT_VISUAL_ROLES = ["assistant", "alpha", "market", "risk", "execution", "strategy", "data", "decision", "news", "reflection", "research", "approval", "development", "operations", "creative"] as const;
export type RobotVisualRole = (typeof ROBOT_VISUAL_ROLES)[number];

export const PROFESSIONAL_VISUAL_ROLES = {
  chief: "alpha", analysis: "market", decision: "decision", news: "news",
  reflection: "reflection", research: "research", approval: "approval",
} as const satisfies Record<string, RobotVisualRole>;

export function robotVisualRole(value: unknown): RobotVisualRole | undefined {
  return ROBOT_VISUAL_ROLES.find(role => role === value);
}
