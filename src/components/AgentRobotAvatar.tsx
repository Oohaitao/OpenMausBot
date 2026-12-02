import { memo, useId } from "react";
import type { MausState } from "@/lib/mascot";
import { avatarMarks } from "@/lib/avatar-marks";
import type { RobotVisualRole } from "../../packages/phone-protocol/src/robot-visual";
import "./agent-robot-avatar.css";

const roles: Record<RobotVisualRole, { color: string; logo: string }> = {
  assistant: { color: "#94B9C9", logo: "M-8-5H8V6H-8Z M-4-1V1 M4-1V1 M-3 3H3 M0-5V-9" },
  alpha: { color: "#EAC65B", logo: "M-9 0 0-9 9 0 0 9Z M-4 0 0-4 4 0 0 4Z" },
  market: { color: "#60C9FF", logo: "M-10 6 -3-2 2 2 10-7 M4-7H10V-1" },
  risk: { color: "#FF9364", logo: "M0-10 8-6V1Q6 7 0 10Q-6 7-8 1V-6Z M0-5V1 M0 5V5.5" },
  execution: { color: "#A3E635", logo: "M2-11-9 2H-1L-2 11 9-2H1Z" },
  strategy: { color: "#B69AF7", logo: "M0-10 2-2 10 0 2 2 0 10-2 2-10 0-2-2Z" },
  data: { color: "#94B9C9", logo: "M-8-6Q0-12 8-6Q0 0-8-6Z M-8-6V5Q0 11 8 5V-6 M-8 0Q0 6 8 0" },
  decision: { color: "#EAC65B", logo: "M0-10V-2 M0-2-8 6 M0-2 8 6 M-8 6V10 M8 6V10 M0-10-3-7 M0-10 3-7" },
  news: { color: "#60C9FF", logo: "M-9-8H9V8H-9Z M-5-4H5 M-5 0H5 M-5 4H1" },
  reflection: { color: "#94B9C9", logo: "M-7-5A9 9 0 1 1-8 5 M-7-5V-10 M-7-5H-2 M0-4V1L4 3" },
  research: { color: "#B69AF7", logo: "M-3-9H3 M-2-9V-1L-8 8H8L2-1V-9 M-5 4H5" },
  approval: { color: "#FF9364", logo: "M0-10 8-6V1Q6 7 0 10Q-6 7-8 1V-6Z M-4 0-1 3 5-3" },
  development: { color: "#60C9FF", logo: "M-4-6-10 0-4 6 M4-6 10 0 4 6 M2-9-2 9" },
  operations: { color: "#A3E635", logo: "M-9 5H9 M-9-1H9 M-9-7H9 M-6-7V-7.1 M-6-1V-1.1 M-6 5V5.1" },
  creative: { color: "#B69AF7", logo: "M-9 9-6 1 4-9 9-4-1 6Z M1-6 6-1" },
};

type Face = "happy" | "think" | "focus" | "sad" | "alert" | "sleep";
type Props = {
  role: RobotVisualRole;
  state?: MausState;
  size?: number;
  label?: string;
  animated?: boolean;
  offline?: boolean;
  risk?: "warning" | "danger";
  pnl?: "profit" | "loss";
  metric?: { value: string; label: string; progress?: number };
};

function faceFor(state: MausState, role: RobotVisualRole): Face {
  if (state === "sleeping" || state === "drowsy" || state === "powering-down") return "sleep";
  if (state === "alerting" || state === "scared" || state === "surprised") return "alert";
  if (state === "sad") return "sad";
  if (state === "thinking" || state === "searching" || state === "curious") return "think";
  if (state === "working" || state === "writing" || state === "sending") return "focus";
  if (state === "idle" && role === "execution") return "focus";
  return "happy";
}

export const AgentRobotAvatar = memo(function AgentRobotAvatar({
  role, state = "idle", size = 44, label, animated, offline = false, risk, pnl, metric,
}: Props) {
  const id = useId();
  const identity = roles[role];
  const runtimeFace = faceFor(state, role);
  const face = offline ? "sleep" : risk ? "alert" : state === "idle" && pnl ? (pnl === "loss" ? "sad" : "happy") : runtimeFace;
  const active = !offline && face !== "sleep" && (animated ?? (face === "think" || face === "focus" && state !== "idle" || state === "uploading" || state === "loading"));
  const ringColor = offline ? "#71717A" : risk === "danger" || state === "alerting" ? "#EF4444" : risk === "warning" ? "#FBBF24" : pnl === "loss" ? "#FB7185" : pnl === "profit" ? "#A3E635" : identity.color;
  const small = size <= 40;
  const progress = metric?.progress === undefined ? undefined : Math.max(0, Math.min(100, metric.progress));
  const title = label;
  return (
    <span {...avatarMarks("bot", "mascot")} className="agent-robot-avatar inline-flex shrink-0" data-bot-state={state} data-robot-role={role} data-robot-active={active} data-robot-risk={risk ?? (state === "alerting" ? "danger" : undefined)}>
      <svg width={size} height={size} viewBox="0 0 180 180" role={title ? "img" : undefined} aria-label={title} aria-hidden={title ? undefined : true}>
        <defs>
          <clipPath id={id + "-clip"}><rect width="180" height="180" rx="28" /></clipPath>
          <linearGradient id={id + "-fill"} x1="0" y1="0" x2="0" y2="1"><stop stopColor={identity.color} /><stop offset="1" stopColor={identity.color} stopOpacity=".72" /></linearGradient>
        </defs>
        <g clipPath={`url(#${id}-clip)`} opacity={offline ? .55 : 1}>
          <rect width="180" height="180" fill="#050506" />
          <circle cx="90" cy="76" r="53" stroke={ringColor} strokeOpacity=".24" strokeWidth={small ? 4 : 2} fill="none" />
          <g className={progress === undefined ? "agent-robot-orbit" : undefined}>
            <circle cx="90" cy="76" r="53" fill="none" stroke={ringColor} strokeWidth={small ? 5 : 2.8} strokeDasharray={`${progress === undefined ? 93 : progress * 3.33} 333`} transform="rotate(-90 90 76)" strokeLinecap="round" />
            {progress === undefined && <circle cx="90" cy="23" r={small ? 4.8 : 3.2} fill={ringColor} />}
          </g>
          <g transform={metric ? "translate(90 39) scale(.85)" : "translate(90 62) scale(1.65)"} fill="none" stroke={identity.color} strokeWidth={small ? 2.8 : 2} strokeLinecap="round" strokeLinejoin="round"><path d={identity.logo} /></g>
          {metric && <><text x="90" y="65" textAnchor="middle" fill="white" fontSize="20" fontWeight="600">{metric.value}</text><text x="90" y="81" textAnchor="middle" fill="#a1a1aa" fontSize="7.5">{metric.label}</text></>}
          <g className="agent-robot-face">
            <circle cx="90" cy="153" r="59" fill={`url(#${id}-fill)`} />
            <ellipse cx="55" cy="136" rx="5" ry="2.5" fill="white" opacity=".18" />
            <ellipse cx="125" cy="136" rx="5" ry="2.5" fill="white" opacity=".18" />
            <g stroke="white" strokeWidth={small ? 4 : 2.8} strokeLinecap="round" fill="none">
              {face === "sleep" || face === "sad" ? <path d="M62 119Q69 126 76 119 M104 119Q111 126 118 119" /> :
                face === "focus" ? <path d="M62 116 75 121 M105 121 118 116" /> :
                <g className="agent-robot-eyes" stroke="none">
                  <circle cx="69" cy="120" r={small || face === "alert" ? 8 : 5.8} fill="white" /><circle cx="111" cy="120" r={small || face === "alert" ? 8 : 5.8} fill="white" />
                  <circle cx={face === "think" ? 73 : 70} cy="121" r={small ? 3.4 : 2.5} fill="#171719" /><circle cx={face === "think" ? 115 : 112} cy="121" r={small ? 3.4 : 2.5} fill="#171719" />
                </g>}
              {face === "focus" || face === "alert" ? <circle cx="90" cy="140" r="5.5" fill="white" /> : face === "think" ? <path d="M85 140H95" /> : face === "sad" ? <path d="M79 143Q90 132 101 143" /> : <path d="M77 137Q90 151 103 137" />}
            </g>
          </g>
        </g>
      </svg>
    </span>
  );
});
