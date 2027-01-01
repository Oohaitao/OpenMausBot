"""One read-only request at a bound development cutoff, no raw account snapshot or original answers."""
import json
import sys
from decision import unique
from extension_book import point
from extension_tape import STARTS, admitted, load_window, market, prefix, tool
from guard import reading, mandate_file, require, unchanged
from replay import LENGTH


def frame(policy,tape,n):
    view=prefix(tape,n)
    # The static projection matches frame.py. Read the mandate revision directly, not any summary or trade log.
    with reading(mandate_file()) as db:
        rev = db.execute("""SELECT json_extract(value,'$[#-1].version'),
            json_extract(value,'$[#-1].profile.agent'),json_extract(value,'$[#-1].profile.goal'),
            json_extract(value,'$[#-1].profile.constraints'),json_extract(value,'$[#-1].profile.timezone'),
            json_extract(value,'$[#-1].profile.style'),json_extract(value,'$[#-1].profile.market.products'),
            json_extract(value,'$[#-1].profile.market.interval')
            FROM state WHERE name='revisions'""").fetchone()
    revision,agent,goal,limits,zone,style,products,interval=rev
    return dict(revision=revision,profile=dict(agent=agent,goal=goal,constraints=limits,timezone=zone,style=style),
                products=json.loads(products),interval=interval,market=market(view),end=tape.start+LENGTH,
                risk=policy.limits.model_dump(),version=policy.version,state=unchanged())


def run(index,stage,chain=None,n=None,request=None):
    require(stage in ("trade","review","frame","tool"),"BAD_STAGE")
    with admitted(index) as policy:
        tape=load_window(STARTS[index])
        if stage in ("tool","frame"):
            require(chain is None and ((stage=="tool")==bool(request)),"STAGE_MISMATCH")
            return tool(prefix(tape,n),request) if stage=="tool" else frame(policy,tape,n)
        require(n is None and request is None and type(chain) is list,"UNEXPECTED_INPUT")
        packet=point(tape,policy,chain,stage)
        if "error" in packet:
            return packet
        view=frame(policy,tape,240 if stage=="review" else packet["n"])
        return dict(frame=view,packet=packet)



def serve():
    # Only framed internal commands. A malformed line stops the session without an outbound call.
    for line in sys.stdin:
        result=run(**json.loads(line,object_pairs_hook=unique))
        print(json.dumps(result,ensure_ascii=False,separators=(",",":"),allow_nan=False),flush=True)


if __name__=="__main__":
    serve()
