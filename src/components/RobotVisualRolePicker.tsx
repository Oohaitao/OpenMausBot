import { AgentRobotAvatar } from "./AgentRobotAvatar";
import { ROBOT_VISUAL_ROLES, robotVisualRole, type RobotVisualRole } from "../../packages/phone-protocol/src/robot-visual";
import type { MausState } from "@/lib/mascot";
import { t } from "@/lib/i18n";

export function RobotVisualRolePicker({ role, locked, state, onChange }: {
  role: RobotVisualRole;
  locked?: boolean;
  state: MausState;
  onChange: (role: RobotVisualRole) => void;
}) {
  return (
    <div className="flex flex-col items-center gap-3 p-3">
      <AgentRobotAvatar role={role} state={state} size={112} animated={false} label={role} />
      {locked ? <span className="text-sm font-medium text-ink">{role.toUpperCase()}</span> :
        <label className="flex w-full items-center gap-2 text-sm text-ink-secondary">
          <span>{t("botIdentity.avatar")}</span>
          <select aria-label={t("botIdentity.avatar")} value={role} onChange={event => { const next = robotVisualRole(event.currentTarget.value); if (next) onChange(next); }} className="min-w-0 flex-1 rounded-lg border border-hairline bg-card px-2 py-2 text-ink">
            {ROBOT_VISUAL_ROLES.map(value => <option key={value} value={value}>{value.toUpperCase()}</option>)}
          </select>
        </label>}
    </div>
  );
}
