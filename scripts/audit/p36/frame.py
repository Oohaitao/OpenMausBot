"""Send a single sealed development prefix to the local inference adapter on stdout."""
import json
import sys

from guard import reading, mandate_file, require, unchanged
from replay import DEV, Clock, load_window, market, replay_guard, tool


def frame(policy, index, n, request=None):
    require(type(index) is int and 0 <= index < len(DEV) and type(n) is int and 60 <= n <= 240, "OUT_OF_SCOPE")
    t = DEV[index]
    clock = Clock(load_window(t))
    clock.advance(t+n*60)
    v = clock.view()
    if request is not None:
        return tool(v, request)
    # Only the current mandate's static fields. A goal is not evidence of a live grant.
    with reading(mandate_file()) as db:
        rev = db.execute("""SELECT json_extract(value,'$[#-1].version'),
            json_extract(value,'$[#-1].profile.agent'),json_extract(value,'$[#-1].profile.goal'),
            json_extract(value,'$[#-1].profile.constraints'),json_extract(value,'$[#-1].profile.timezone'),
            json_extract(value,'$[#-1].profile.style'),json_extract(value,'$[#-1].profile.market.products'),
            json_extract(value,'$[#-1].profile.market.interval')
            FROM state WHERE name='revisions'""").fetchone()
    revision, agent, goal, limits, zone, style, products, interval = rev
    return dict(revision=revision, profile=dict(agent=agent,goal=goal,constraints=limits,timezone=zone,style=style),
                products=json.loads(products), interval=interval, market=market(v), end=clock.end,
                risk=policy.limits.model_dump(), version=policy.version, state=unchanged())


if __name__ == "__main__":
    with replay_guard(learning=sys.argv[1:]==["--learning"]) as account:
        result = frame(account, **json.load(sys.stdin))
    print(json.dumps(result,ensure_ascii=False,allow_nan=False,separators=(",", ":")))
