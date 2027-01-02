"""Chinese summary for the account owner. Generated only inside the private result directory."""
from datetime import datetime, timezone
import json
import os


def utc(t):
    return datetime.fromtimestamp(t, timezone.utc).strftime("%m-%d %H:%M")


def fmt(v, places=3):
    return "—" if v is None else f"{v:,.{places}f}"


def report(folder):
    bill = json.loads((folder / "bill.json").read_bytes())
    a, q, m, c = (bill[k] for k in ("account", "quality", "memory", "cost"))
    counts = bill["orders"]["counts"]
    trades = q["trades"]
    lines = [f'# P3.7 阶段 {bill["stage"]} 连续回放账单', "",
             f'BTCUSDT-PERP · {utc(bill["start"])} 至 {utc(bill["now"])} UTC · 已推进 {bill["minutes"]:,} 分钟。'
             '所有金额均为虚拟记账单位。', ""]
    if bill["interrupted_at"] is not None:
        with (folder / "requests.jsonl").open() as f:
            last = max(json.loads(line)["t"] for line in f)
        lines += [f'**推理在 {utc(last)} UTC 触顶。** 此后仅推进已有委托、保护、资金费和盯市。'
                  '本轮不能证明全程决策表现。', ""]
        if bill["interrupted_at"] > last:
            lines += [f'首个未响应的唤醒时间为 {utc(bill["interrupted_at"])} UTC。', ""]
    if bill["error"]:
        lines += ["**运行异常，账单仅含已完成部分。**", ""]
    if counts["funding_missing"]:
        lines += ["**存在未结资金费，净值和收益仅反映已知费用。**", ""]
    lines += ["## 账户与基准", "",
              "| 期初净值 | 期末盯市净值 | 扣费收益率 | 最大回撤 | BTC 买入持有 | 手续费 | 资金费净付 |",
              "|---:|---:|---:|---:|---:|---:|---:|",
              f'| {fmt(a["initial"],2)} | {fmt(a["equity"],2)} | {fmt(a["return_pct"])}% | '
              f'{fmt(a["max_drawdown_pct"])}% | {fmt(a["btc_pct"])}% | {fmt(a["fees"])} | {fmt(a["funding_paid"],5)} |',
              "", f'期末持仓{"未平" if a["position"] else "为空"}，'
              f'{"有" if a["pending"] else "无"}在途条件单。缺失分钟按来源统计如下。', "",
              "| K 线 | 资金流 | 盘口 | 衍生品 |", "|---:|---:|---:|---:|",
              "| " + " | ".join(str(bill["missing"].get(k, 0)) for k in ("klines","flow","book","metrics"))+" |",
              "", "## 交易质量", "",
              f'共 {len(trades)} 笔退出，含部分减仓。胜率 {fmt(q["win_pct"],2)}%，'
              f'平均持仓 {fmt(q["average_minutes"],1)} 分钟，双触 {q["ambiguous_bars"]} 根。'
              '多次入场按比例分配给每次退出。滑点单位为 bps，资金费为正表示支付。', "",
              "| 方向 | 入场类型 | 入场 UTC | 退出 UTC | 分钟 | 数量 | 入价 | 出价 | 入场滑点 | 退出滑点 | 毛利 | 开仓费 | 平仓费 | 资金费 | 净盈亏 | 退出原因 |",
              "|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|"]
    for trade in trades:
        legs, out = trade["entries"], trade["exit"]
        fields = ["多" if trade["side"] > 0 else "空", " / ".join(x["kind"] for x in legs),
                  " / ".join(utc(x["t"]) for x in legs), utc(trade["exit_at"]), str(trade["minutes"]),
                  fmt(trade["qty"], 5), " / ".join(fmt(x["price"], 1) for x in legs), fmt(out["price"], 1),
                  " / ".join(fmt(x["bps"], 2)+" "+x["source"] for x in legs), fmt(out["bps"], 2)+" "+out["source"],
                  *(fmt(trade[k], 5) for k in ("gross","entry_fee","exit_fee","funding_paid","net")), trade["reason"]]
        lines.append("| " + " | ".join(fields) + " |")
    for e in bill["orders"]["events"]:
        if e["event"] == "ambiguous_bars":
            lines += ["", f'{utc(e["t"])} 双触，止盈路径参考净盈亏为 {fmt(e["alternative_net"])}。']
    lines += ["", "## 委托与风控", "",
              "| 挂单 | 成交 | 替换 | 到期 | 上破失效 | 下破失效 | 撤单 | 市价入场 | 风控拒单 | 解析错误 | 未结资金费 |",
              "|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
              "| " + " | ".join(str(counts[k]) for k in ("placed","filled","replaced","expired","invalidate_above",
              "invalidate_below","cancelled","market_entry","risk_rejected","format_errors","funding_missing")) + " |"]
    for e in bill["orders"]["events"]:
        if e["event"] in ("funding", "funding_missing"):
            lines += ["", f'{utc(e["t"])} UTC 资金费净付 {fmt(e.get("paid"), 6)}。']
    lines += ["", "## 记忆演化", "", f'已确认写入 {m["writes"]} 条。共 {len(m["trace"])} 条记忆事件。']
    for e in m["trace"]:
        lines += ["", f'- {utc(e["t"])} UTC · {e["event"]} · 决策 {e.get("decision","—")} · '
                  + ", ".join(e.get("refs", [e.get("ref", "—")]))]
    lines += ["", "## 运行成本", "",
              f'{c["calls"]} 次推理，{bill["decisions"]} 次有效决策，总耗时 {fmt(c["seconds"],1)} 秒。'
              f'输入 {c["input"]:,}、输出 {c["output"]:,}、已报告缓存 {c["cachedInput"]:,} Token。', "",
              "| 工具 | 调用次数 |", "|---|---:|"]
    lines.extend(f"| {name} | {count} |" for name, count in c["tools"].items())
    requests = folder / "requests.jsonl"
    tools = folder / "tools.jsonl"
    if requests.exists():
        with requests.open() as f:
            unknown = sum("cachedInput" not in json.loads(line)["reply"].get("usage", {}) for line in f)
        lines += ["", f"有 {unknown} 次推理未单列缓存 Token，表中仅累计服务端已报告的数量。"]
    if tools.exists():
        with tools.open() as f:
            denied = sum("error" in json.loads(line)["output"] for line in f)
        lines += ["", f"工具返回错误 {denied} 次，已计入调用次数，另与决策格式错误分列。"]
    lines += ["", "完整事件、逐笔费用和原始精度见同目录的 [bill.json](bill.json)。"]
    with os.fdopen(os.open(folder/"report.md", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as f:
        f.write("\n".join(lines)+"\n")
