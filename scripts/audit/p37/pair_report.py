"""Paired evidence only after both closes. Publish counts, actions and hashes. Keep narratives private."""
from collections import Counter
import json
import re
import sys

from access import HERE
from check_cash import PRIVATE
from coverage_grid import GRID
from guard import digest, iso, load, require, stamp

BATCH="daily-1"
BASE=PRIVATE/BATCH
PUBLIC=HERE/"days"
REPORTS=PRIVATE/"reports"
TEXT={"submit":"签署","wait":"等待","observe":"观察","pass":"放弃","hold":"维持","replace":"替换计划",
      "cancel":"撤回","exit":"退出","protect":"收紧止损","add":"加仓","reduce":"减仓"}
DIFF={"action":"行动","entry":"入场条件","quantity":"数量","side":"方向","worst":"可接受价格","stop":"止损",
      "take":"止盈","expires":"有效期","exit":"退出时间","review":"复看条件","wake":"单轮触发"}
USAGE={"adopt":"采用","reject":"拒绝","adjust":"调整","cite":"引用"}
WAKE={"patrol":"巡查","deadline":"复看到期","entered":"开仓后","exited":"平仓后","condition":"条件命中",
      "expiry":"到期","expired":"到期","not_filled":"未成交","cancelled":"撤回后","first_close":"首次收盘",
      "added":"加仓后","reduced":"减仓后","review_at_trigger":"触发复核"}


def js_hash(value):
    return digest(json.dumps(value,separators=(",",":"),ensure_ascii=False).encode())


def local_file(path,text):
    if path.exists():
        require(path.read_text()==text,"PRIVATE_REPORT_CHANGED")
    else:
        with path.open("x") as f:
            path.chmod(0o600)
            f.write(text)


def label(t):
    return iso(t)[11:16]


def prose(text):
    return " ".join(text.replace("|","／").replace("<","＜").replace(">","＞").split())


def action(item):
    a=item["result"]["decision"]
    return TEXT[a["action"]]+{"long":"做多","short":"做空"}.get(a.get("plan",{}).get("side"),"")


def one_round(day,n):
    key=f"{BATCH}-{day}-r{n}"
    path=PRIVATE/key
    verified=load(path/"verified.json")
    closed=load(path/"closed.json")
    review=load(path/"review.json")
    final=load(path/"review-check.json")
    proof=load(path/"sealed.json")
    receipt=closed["lesson"]
    checks=load(path/"outcomes.json")
    require(proof["day"]==stamp(day+"T00:00:00Z") and proof["round"]==n and
            closed["proof"]==verified["proof"]==js_hash(proof)==review["proof"] and
            final["closed"]==js_hash(closed) and closed["prior"]==verified["prior"]==proof["prior"],
            "INVALID_CLOSED_ROUND")
    decisions=[load(PRIVATE/(key+"-d"+str(i))/"decision.json") for i in range(proof["count"])]
    methods={}
    actions=Counter()
    extra=0
    for i,item in enumerate(decisions,1):
        result=item["result"]
        actions[result["decision"]["action"]]+=1
        extra+=len(result["monitored"])
        for use in result["decision"].get("uses",[]):
            if use["ref"]=="market":
                continue
            ref=use["ref"]
            source=item["data"]["consulted"].get(ref)
            require(source and re.fullmatch("[0-9a-f]{64}",source) and use["use"] in USAGE,"UNVERIFIED_METHOD")
            methods.setdefault("d"+str(i),[]).append(dict(version=source,use=use["use"],
                                                      reason=digest(use["reason"].encode())))
    if receipt:
        require(load(path/"lesson.json")==receipt and receipt["version"]==review["projection"]["version"] and
                receipt["confirmedAt"]>=review["received"],"UNCONFIRMED_METHOD")
    scans=sum(int(item["result"]["trigger"]["patrol"]) for item in decisions)
    require(scans+extra==sum(p["summary"]["patrols"] for p in checks),"PATROL_TOTAL")
    usage={k:verified["spent"][k]+review["spent"][k] for k in ("calls","tokens","tools","elapsedMs")}
    paths=[]
    for segment in checks:
        outcomes=segment["outcomes"]
        closed_trades=[o for o in outcomes if o["kind"]=="closed"]
        paths.append(dict(start=segment["start"],end=segment["end"],**segment["summary"],
            closed=len(closed_trades),losses=sum(t["netPct"]<0 for t in closed_trades),
            positive=sum(t["netPct"]>0 for t in closed_trades),unresolved=segment["unresolved"],
            early=[t["originalProtection"] for t in closed_trades if "originalProtection" in t]))
    brief=dict(round=n,proof=verified["proof"],tree=verified["tree"],decisions=len(decisions),
        actions=dict(actions),regularDecisions=scans,continuedPatrols=extra,spend=usage,
        repeatedWithinTurns=verified["repeated"],rejections=verified["errors"],reviewCorrections=review["attempt"],
        searchCalls=verified["tools"].count("memory_search"),found=sum(bool(r["data"]["consulted"]) for r in decisions),
        methods=methods,result=closed["reason"],lesson=receipt and receipt["version"],
        replaced=bool(closed["withdrawn"]),review=review["response"],reviewCheck=final["tree"],paths=paths)
    return dict(brief=brief,proof=proof,decisions=decisions,report=review["report"],receipt=receipt,active=final["after"])


def reference(r,ref):
    if not ref:
        return None
    return r["decisions"][int(ref["ref"][1:])-1]


def link(r,ref):
    if not ref:
        return "—"
    item=reference(r,ref)
    return "沿用 "+ref["ref"] if ref["continued"] else ref["ref"]+" "+action(item)


def evidence(day):
    date=next(x for x in load(GRID)["days"] if x["day"][:10]==day)
    status=load(BASE/(day+".json"))
    require(status["grid"]==date["grid"] and status["minutes"]==date["coverage"].get("available",0),
            "COVERAGE_MISMATCH")
    if status["status"]=="sealed":
        return status,None
    a,b=(one_round(day,n) for n in (1,2))
    diff=load(BASE/(day+"-comparison.json"))
    require(a["proof"]["start"]==b["proof"]["start"] and a["proof"]["market"]==b["proof"]["market"] and
            a["active"]==b["proof"]["prior"] and b["active"]==status["active"] and
            status["first"]==a["brief"]["proof"] and status["repeat"]==b["brief"]["proof"] and
            status["comparison"]==js_hash(diff),"PAIR_MISMATCH")
    paired=[]
    basis=digest(status)
    heading=f"# {day} · 首轮与同日重放\n\n"
    heading+=f"Binance BTC，UTC。两个分支各核 {status['minutes']} 分钟。"
    if status["minutes"]!=1440:
        heading+="当日有缺口，仅比较开放时段。各连续区间单独列示。"
    heading+="跨日只接首轮。历史重建的净值变化已经计入手续费和滑点。资金费未计，跨结算点另列。\n\n"
    for j,r in enumerate((a,b)):
        name=["首轮","重放"][j]
        q=r["brief"]
        heading+=f"## {name}日结\n\n"+prose(r["report"]["claim"])+"\n\n"
        for path in q["paths"]:
            heading+=f"- {label(path['start'])} 至 {label(path['end'])} 共 {path['minutes']} 分钟，净值变化 {path['netPct']:+.4f}%，最大回撤 {path['drawdownPct']:.4f}%，费用 {path['feePct']:.4f}%，滑点 {path['slippagePct']:.4f}%，资金费缺项 {path['unpricedFunding']} 次。\n"
        heading+=f"- {q['decisions']} 次新判断，{q['continuedPatrols']} 次巡查沿用条件等待，主动检索 {q['searchCalls']} 次，{q['found']} 个判断找回经验。\n\n"
    header="## 按共同巡查和事件对照\n\n同一时间的例行巡查对齐。单轮触发和持仓分歧后的行动单列，引用经验本身不证明已经学会。\n\n"
    table=["| UTC | 触发 | 首轮 | 重放 | 不同项 | 说明 |","|---|---|---|---|---|---|"]
    first_version=a["brief"]["lesson"]
    for row in diff["pairs"]:
        left,right=row["primary"],row["repeat"]
        ld,rd=reference(a,left),reference(b,right)
        used=[] if not right or right["continued"] else b["brief"]["methods"].get(right["ref"],[])
        direct=bool(first_version and any(m["version"]==first_version and m["use"]!="cite" for m in used))
        item=dict(at=row["at"],wake=row["wake"],first=row["first"],primary=left,repeat=right,
                  changed=row["changed"],pathDependent=row["differentPath"],only=row["only"],newMethodAddressed=direct)
        for x,field in ((ld,"a"),(rd,"b")):
            if x:
                d=x["result"]["decision"]
                item[field]=[d["action"],d.get("plan",{}).get("side"),x["data"]["receipt"]]
        paired.append(item)
        explanation=[]
        if row["first"]:
            explanation.append("首次分歧")
        if row["differentPath"]:
            explanation.append("交易路径已分歧")
        if row["only"]:
            explanation.append("仅首轮" if row["only"]=="primary" else "仅重放")
        if direct:
            explanation.append("回应首轮经验")
        if not explanation and row["changed"]:
            explanation.append("需核对改判原因")
        table.append("| "+" | ".join([label(row["at"]),WAKE.get(row["wake"],row["wake"]),link(a,left),link(b,right),
            "、".join(DIFF.get(k,k) for k in row["changed"]) or "指令一致","，".join(explanation) or "—"])+" |")
    header+="\n".join(table)+"\n\n"
    for n,r in enumerate((a,b),1):
        header+="## "+("首轮" if n==1 else "重放")+"判断依据\n\n"
        for i,item in enumerate(r["decisions"],1):
            result=item["result"]
            d=result["decision"]
            header+=f"- **d{i} · {label(result['trigger']['at'])} · {action(item)}**　"+prose(d["claim"])
            uses=[USAGE[x["use"]] for x in d.get("uses",[]) if x["ref"]!="market"]
            if uses:
                header+="　经验处理为"+"、".join(uses)+"。"
            header+="\n"
        header+="\n"
    return dict(day=day,coverage=status["status"],minutes=status["minutes"],proof=basis,grid=date["grid"],
        primary=a["brief"],repeat=b["brief"],first=diff["first"],firstExecution=diff["firstExecution"],
        common=sum(not r["only"] for r in paired),onlyPrimary=sum(r["only"]=="primary" for r in paired),
        onlyRepeat=sum(r["only"]=="repeat" for r in paired),pairs=paired),heading+header


def emit(day):
    value,local=evidence(day)
    PUBLIC.mkdir(exist_ok=True)
    if local:
        REPORTS.mkdir(exist_ok=True,mode=0o700)
        REPORTS.chmod(0o700)
        local_file(REPORTS/(day+".md"),local)
    report=PUBLIC/(day+".json")
    raw=json.dumps(value,ensure_ascii=False,separators=(",",":"))+"\n"
    require(not re.search(r'(?:method-[0-9a-f]+|self-[0-9a-f]+|training/|[\u3400-\u9fff]|"claim"|"quantity":|"account":)',raw),
            "PRIVATE_CONTENT")
    if report.exists():
        require(report.read_text()==raw,"PUBLIC_REPORT_CHANGED")
    else:
        with report.open("x") as f:
            f.write(raw)
    print(day,value.get("coverage","sealed"),value.get("minutes"),len(value.get("pairs",[])))


if __name__=="__main__":
    days=[d["day"][:10] for d in load(GRID)["days"] if (BASE/(d["day"][:10]+".json")).exists()]
    require(days,"NO_CLOSED_DAY")
    for day in sys.argv[1:] or days:
        require(day in days,"DAY_NOT_CLOSED")
        emit(day)
