import type { TradingTrader } from "../../../shared/quant-trading.ts";

export function RoleMemoryFields({ stored, readLabel, writeLabel, zh }: {
  stored?: TradingTrader["agents"][number]; readLabel: string; writeLabel: string; zh: boolean;
}) {
  const access = stored?.memory_access;
  const reasons = zh ? {
    unsupported: "当前引擎仅支持复盘记忆", role_off: "角色已关闭", service_off: "记忆服务已关闭", account_off: "账户学习已关闭",
  } : {
    unsupported: "Only reflection memory is supported", role_off: "Role disabled", service_off: "Memory service disabled", account_off: "Account learning disabled",
  };
  return <>
    <label className="flex items-center gap-2"><input type="checkbox" name="read" defaultChecked={stored?.memory_read_enabled ?? false} />{readLabel}</label>
    <label className="flex items-center gap-2"><input type="checkbox" name="write" defaultChecked={stored?.memory_write_enabled ?? false} />{writeLabel}</label>
    {access && <p className="text-xs text-muted" role="status">
      {access.reason ? reasons[access.reason] : access.read || access.write
        ? (zh ? "生效中 · " : "Active · ") + [access.read && readLabel, access.write && writeLabel].filter(Boolean).join(" / ")
        : (zh ? "未启用记忆" : "Memory disabled")}
    </p>}
  </>;
}
