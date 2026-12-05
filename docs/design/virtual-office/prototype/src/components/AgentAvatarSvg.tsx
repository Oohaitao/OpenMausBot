import React from 'react';
import type { AgentState } from '../officeState';
import { getEffectiveVisualState } from '../officeState';

interface Props {
  agent: AgentState;
  size?: number;
}

function RoleIconPath({ roleId, color }: { roleId: AgentState['roleId']; color: string }) {
  switch (roleId) {
    case 'market':
      return (
        <g
          transform="translate(90 62) scale(1.25)"
          stroke={color}
          strokeWidth="2.1"
          fill="none"
          strokeLinejoin="round"
          strokeLinecap="round"
        >
          <path d="M-10 6 -3-2 2 2 10-7 M4-7H10V-1" />
        </g>
      );
    case 'strategy':
      return (
        <g
          transform="translate(90 62) scale(1.1)"
          stroke={color}
          strokeWidth="2"
          fill="none"
          strokeLinejoin="round"
          strokeLinecap="round"
        >
          <path d="M0-11 C1-4 4-1 11 0 C4 1 1 4 0 11 C-1 4 -4 1 -11 0 C-4-1 -1-4 0-11 Z" />
          <path d="M9-10 L9-6 M7-8 L11-8" strokeWidth="1.6" />
        </g>
      );
    case 'data':
      return (
        <g
          transform="translate(90 62) scale(1.08)"
          stroke={color}
          strokeWidth="2"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <ellipse cx="0" cy="-7" rx="9" ry="3.5" />
          <path d="M-9-7 V0 C-9 2 -5 3.5 0 3.5 C5 3.5 9 2 9 0 V-7" />
          <path d="M-9 0 V7 C-9 9 -5 10.5 0 10.5 C5 10.5 9 9 9 7 V0" />
        </g>
      );
    case 'risk':
      return (
        <g
          transform="translate(90 62) scale(1.08)"
          stroke={color}
          strokeWidth="2"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M0-11 L9-7 V1 C9 6.8 5 10.2 0 12 C-5 10.2 -9 6.8 -9 1 V-7 Z" />
          <path d="M0-3.5 V2.2" />
          <circle cx="0" cy="5.8" r="1" fill={color} stroke="none" />
        </g>
      );
    case 'alpha':
      return (
        <g
          transform="translate(90 62) scale(1.08)"
          stroke={color}
          strokeWidth="2"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M0-11 L10 0 L0 11 L-10 0 Z" />
          <path d="M0-5.5 L5.2 0 L0 5.5 L-5.2 0 Z" />
        </g>
      );
    case 'execution':
      return (
        <g
          transform="translate(90 62) scale(1.1)"
          stroke={color}
          strokeWidth="2.1"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M2-11 L-8 1 H0 L-2 11 L8-1 H0 Z" />
        </g>
      );
  }
}

export const AgentAvatarSvg: React.FC<Props> = ({ agent, size = 44 }) => {
  const vis = getEffectiveVisualState(agent);
  const gradId = `av-body-${agent.agentId}-${size}`;
  const isOffline = !agent.online;
  const isSleep = vis.key === 'sleeping';
  const isLoss = vis.key === 'loss';
  const isWarn = vis.key === 'warning' || vis.key === 'error';
  const isExec = vis.key === 'executing';
  const isThink = vis.key === 'thinking';

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 180 180"
      aria-hidden="true"
      style={{ display: 'block', flexShrink: 0, filter: isOffline ? 'saturate(0.25) opacity(0.75)' : undefined }}
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={agent.color} />
          <stop offset="100%" stopColor={agent.darkColor} />
        </linearGradient>
        <clipPath id={`${gradId}-clip`}>
          <rect width="180" height="180" rx="28" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${gradId}-clip)`}>
        <rect width="180" height="180" rx="28" fill="#070a10" />
        <circle cx="90" cy="76" r="53" fill="none" stroke={vis.ringColor} opacity="0.22" strokeWidth="2" />
        <circle
          cx="90"
          cy="76"
          r="53"
          fill="none"
          stroke={vis.ringColor}
          strokeWidth="3"
          strokeDasharray={isOffline ? '22 18' : '225 333'}
          transform="rotate(-90 90 76)"
          strokeLinecap="round"
        />
        {!isOffline && <circle cx="90" cy="23" r="3.6" fill={vis.ringColor} />}
        <RoleIconPath roleId={agent.roleId} color={agent.color} />
        <circle cx="90" cy="153" r="59" fill={`url(#${gradId})`} />
        <g fill="#fff" opacity="0.18">
          <ellipse cx="55" cy="136" rx="5.5" ry="2.6" />
          <ellipse cx="125" cy="136" rx="5.5" ry="2.6" />
        </g>
        {isSleep || isOffline ? (
          <g stroke="#fff" strokeWidth="2.8" fill="none" strokeLinecap="round">
            <path d="M62 121 Q69 126 76 121" />
            <path d="M104 121 Q111 126 118 121" />
          </g>
        ) : (
          <>
            <g fill="#fff">
              <circle cx="69" cy="120" r={isWarn ? 6.5 : 5.8} />
              <circle cx="111" cy="120" r={isWarn ? 6.5 : 5.8} />
            </g>
            <g fill="#171719">
              <circle cx={isThink ? 72 : 70} cy={isThink ? 119 : 121} r={isWarn ? 2.2 : 2.6} />
              <circle cx={isThink ? 114 : 112} cy={isThink ? 119 : 121} r={isWarn ? 2.2 : 2.6} />
            </g>
          </>
        )}
        {isExec ? (
          <circle cx="90" cy="142" r="5" fill="none" stroke="#fff" strokeWidth="2.6" />
        ) : isThink ? (
          <path d="M80 142 L100 141" stroke="#fff" strokeWidth="2.6" fill="none" strokeLinecap="round" />
        ) : isLoss ? (
          <path d="M78 146 Q90 137 102 146" stroke="#fff" strokeWidth="2.6" fill="none" strokeLinecap="round" />
        ) : isWarn ? (
          <path d="M78 143 Q84 139 90 143 T102 143" stroke="#fff" strokeWidth="2.6" fill="none" strokeLinecap="round" />
        ) : (
          <path d="M77 137 Q90 151 103 137" stroke="#fff" strokeWidth="2.7" fill="none" strokeLinecap="round" />
        )}
      </g>
    </svg>
  );
};
