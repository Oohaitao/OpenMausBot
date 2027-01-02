"""Index sealed P3.7 pairs by UTC patrol, retaining the supporting text only on this machine."""
from collections import Counter, defaultdict
from pathlib import Path
import json
import sys

from access import CADENCE
from coverage_grid import DAY, GRID, periods, registered, segments
from guard import digest, iso, load, require, stamp
from pair_report import (BASE, BATCH, DIFF, PRIVATE, PUBLIC, REPORTS, USAGE, WAKE, action,
                         evidence, js_hash, label, local_file, one_round, prose)

SIDES=("primary","repeat")
NAMES=("首轮","重放")


def at_text(at,day):
    return "次日 00:00" if at==day+DAY else label(at)


def quoted(value):
    # Keep original wording as inert evidence. No raw tool input, credentials or remote IDs.
    return "    "+str(value).replace("\n","\n    ")+"\n"


def index_steps(date,branch,n,methods):
    prefix=PRIVATE/f"{BATCH}-{date}-r{n}"
    lookup={}
    for i,item in enumerate(branch["decisions"],1):
        r=item["result"]
        trigger=r["trigger"]
        key="d"+str(i)
        slot=Path(f"{prefix}-d{i-1}-{item['attempt']}")
        request=load(slot/"call-0.request")
        payload=json.loads(request["body"]["messages"][1]["content"])
        market=payload["market"]
        require(js_hash(request["body"])==request["request"] and
                payload["observedAt"]==trigger["at"]==market["asOf"]==market["last"]["close_at"]
                and r["receipt"]==item["data"]["receipt"] and not payload["liveMode"]["enabled"]
                and payload["liveMode"]["authority"]=="none","REQUEST_OR_CLOCK_DRIFT")
        recalled={}
        queries=[]
        for f in sorted(slot.glob("call-*-tool-*.json")):
            record=load(f)
            if record["job"]["kind"]!="memory_search":
                continue
            require(record["cutoff"]==trigger["at"],"SEARCH_AFTER_CUTOFF")
            versions=[]
            for part in record["result"]:
                version=digest(part["text"].encode())
                methods.setdefault(version,part["text"])
                require(methods[version]==part["text"],"CONFLICTING_LESSON")
                recalled[part["ref"]]=version
                versions.append(version)
            queries.append((record["job"]["query"],versions))
        require(recalled==item["data"]["consulted"],"UNLINKED_RETRIEVAL")
        uses=[(recalled[v["ref"]],v["use"],v["reason"]) for v in r["decision"].get("uses",[])
              if v["ref"]!="market"]
        require(all(u[1] in USAGE and u[2].strip() for u in uses),"UNSUPPORTED_USE")
        lookup[key]=dict(item=item,queries=queries,uses=uses,asOf=trigger["at"],market=js_hash(market["last"]),
                         atPatrol=trigger["patrol"],continued={v["at"] for v in r["monitored"]})
    return lookup


def description(side,key,record):
    item=record["item"]
    r=item["result"]
    d=r["decision"]
    kind=r["trigger"]["kind"]
    lines=[f"**{side} {key} · {action(item)} · {WAKE.get(kind,kind)}**　"+prose(d["claim"])]
    lines.append("原答中的依据、反证、改判条件按此顺序列出。")
    lines.append(quoted("\n".join(d[k] for k in ("thesis","counter","change"))))
    fields={k:d[k] for k in ("plan","quantity","stop","worst","next") if k in d}
    if fields:
        lines.append(quoted(json.dumps(fields,separators=(", ",": "))))
    if not record["queries"]:
        lines.append("本次未检索经验。")
    else:
        for query,versions in record["queries"]:
            text="、".join(v[:12] for v in versions) if versions else "未命中"
            lines.extend(["自主检索所得版本为 "+text+"。",quoted(query)])
        if not record["uses"] and any(v for _,v in record["queries"]):
            lines.append("已找回经验，原答未说明如何使用。")
        for version,use,reason in record["uses"]:
            lines.extend([f"{USAGE[use]} {version[:12]} 的原答理由如下。",quoted(reason)])
    events=[e["type"]+(" ("+e["reason"]+")" if e.get("reason") else "") for e in r["events"]]
    if events:
        lines.append("截至下次唤醒或区间结束的事件为 "+" → ".join(events)+"。")
    return "\n\n".join(lines)


def crosscheck(date,proof,lookups):
    day=stamp(date+"T00:00:00Z")
    grid=next(r for r in load(GRID)["days"] if r["day"][:10]==date)
    expected=grid["minutesPerPatrol"]
    rows=defaultdict(list)
    seen=[set(),set()]
    cover=[Counter(),Counter()]
    patrols=[Counter(),Counter()]
    changes=[Counter(),Counter()]
    signatures=[]
    for row in proof["pairs"]:
        at=row["at"]
        start=at//CADENCE*CADENCE
        require(day<=start<day+DAY and row["only"]==("primary" if not row["repeat"] else
                "repeat" if not row["primary"] else None),"MISALIGNED_PAIR")
        entries=[]
        for n,side in enumerate(SIDES):
            handle=row[side]
            if not handle:
                continue
            ref=handle["ref"]
            entry=lookups[n][ref]
            key=(ref,at)
            is_scan=row["wake"]=="patrol"
            require(key not in seen[n],"DUPLICATED_EVENT")
            seen[n].add(key)
            if handle["continued"]:
                require(at in entry["continued"] and is_scan,"UNLINKED_PATROL")
            else:
                require(at==entry["asOf"] and is_scan==entry["atPatrol"] and
                        (is_scan or entry["item"]["result"]["trigger"]["kind"]==row["wake"]),"MISSING_WAKE")
                entries.append(entry)
                changes[n][start]+=1
            if is_scan:
                patrols[n][start]+=1
        if len(entries)==2:
            require(entries[0]["market"]==entries[1]["market"],"DIFFERENT_CLOSED_BAR")
        rows[start].append(row)
    for n,branch in enumerate(lookups):
        require(seen[n]=={(key,t) for key,r in branch.items() for t in (r["asOf"],*r["continued"])},
                "DECISION_OMISSION")
        for s in proof[SIDES[n]]["paths"]:
            a,b=s["start"],s["end"]
            require(s["minutes"]==(b-a)//60,"PATH_LENGTH")
            cover[n].update(t//CADENCE*CADENCE for t in range(a,b,60))
    ranges=segments(day)
    for i,(start,end) in enumerate(periods(day)):
        minutes=expected[i]
        require(cover[0][start]==cover[1][start]==minutes,"MINUTE_DRIFT")
        # A one-minute exclusion can split a single patrol. Count the interval once,
        # and keep both independent openings, including the check after the gap.
        parts=sum(a<end and b>start for a,b in ranges)
        require(patrols[0][start]==patrols[1][start]==parts and bool(rows[start])==bool(minutes),
                "COVERAGE_MISMATCH")
        signatures.append([minutes,parts,changes[0][start],changes[1][start],len(rows[start])])
    require(sum(x[0] for x in signatures)==proof["minutes"] and len(signatures)==grid["patrols"],
            "INCOMPLETE_DAY")
    return rows,signatures


def report(date):
    proof,_=evidence(date)
    if proof.get("status")=="sealed":
        require(not proof["minutes"],"UNEXPECTED_SEALED_DATA")
        return
    require(load(PUBLIC/(date+".json"))==proof,"PUBLISHED_PAIR_DRIFT")
    day=stamp(date+"T00:00:00Z")
    methods={}
    rounds=[one_round(date,n) for n in (1,2)]
    lookups=[index_steps(date,r,n,methods) for n,r in enumerate(rounds,1)]
    rows,signatures=crosscheck(date,proof,lookups)
    lines=[f"# {date} · 分时段核对",f"交易所时间为 UTC。每日共 {len(signatures)} 个时段，每轮可用 {proof['minutes']} 分钟。"
            "每段所列判断只使用唤醒当时已收盘的行情。两轮只在各自作答结束后对照。"
            "方法编号为正文摘要前 12 位，英文缩进块保留原答。使用经验和交易改变分别列示。"]
    for n,r in enumerate(rounds):
        lines.extend(["## "+NAMES[n]+"日结",prose(r["report"]["claim"])])
        exp=r["report"].get("experience")
        if exp:
            lines.extend(["本轮总结引用 "+"、".join(exp["refs"])+"。",quoted("\n".join(exp[k] for k in
                          ("before","after","boundary","invalidIf")))])
        else:
            lines.append("本轮未新增经验。")
        for p in r["brief"]["paths"]:
            lines.append(f"{label(p['start'])} 至 {at_text(p['end'],day)} 为独立连续区间。"
                         f"计入手续费和滑点后净值变化 {p['netPct']:+.5f}%，最大回撤 {p['drawdownPct']:.5f}%，"
                         f"资金费缺项 {p['unpricedFunding']} 次。")
    for i,(start,end) in enumerate(periods(day)):
        minutes,parts,a,b,_=signatures[i]
        lines.append(f"## {i+1:02} · {label(start)} 至 {at_text(end,day)}")
        if not minutes:
            lines.append("封存时段，无训练和收益记录。")
            continue
        lines.append(f"可用 {minutes} 分钟，按 {parts} 个连续区间核对。首轮新判断 {a} 次，重放 {b} 次。")
        for row in rows[start]:
            notes=[]
            if row["first"]:
                notes.append("全日首次分歧")
            if row["only"]:
                notes.append("仅"+NAMES[SIDES.index(row["only"])]+"触发")
            elif row["changed"]:
                notes.append("、".join(DIFF.get(k,k) for k in row["changed"])+"不同")
            else:
                notes.append("交易指令一致")
            if row["pathDependent"]:
                notes.append("此前交易指令已分歧")
            if row["newMethodAddressed"]:
                notes.append("重放回应了首轮日结经验")
            lines.append("### "+label(row["at"])+" · "+"，".join(notes))
            for n,side in enumerate(SIDES):
                handle=row[side]
                if not handle:
                    continue
                ref=handle["ref"]
                if handle["continued"]:
                    lines.append(f"**{NAMES[n]}**　沿用 {ref} 的条件等待，巡查没有产生新判断。")
                    continue
                lines.append(description(NAMES[n],ref,lookups[n][ref]))
    if methods:
        require(len({v[:12] for v in methods})==len(methods),"AMBIGUOUS_VERSION")
        lines.append("## 当天自主检索到的通用经验")
        for version,text in sorted(methods.items()):
            lines.extend(["### "+version[:12],quoted(text)])
    result="\n\n".join(lines)+"\n"
    local_file(REPORTS/(date+"-periods.md"),result)
    print(date,len(signatures),sum(bool(s[0]) for s in signatures),"patrol slots",
          sum(s[1] for s in signatures),"checks per round",len(methods),"retrieved methods",
          digest(result.encode())[:12])


if __name__=="__main__":
    with registered():
        dates=[r["day"][:10] for r in load(GRID)["days"] if (BASE/(r["day"][:10]+".json")).exists()]
        for date in sys.argv[1:] or dates:
            require(date in dates,"DAY_NOT_CLOSED")
            report(date)
