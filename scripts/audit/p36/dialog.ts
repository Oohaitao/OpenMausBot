import {frame,ensure,hash,prepare,type Setup} from "./site.ts";
import {invoke,lock,recheck,type Budget} from "./receipt.ts";
import type {Turn} from "../../../server/agency/review-evidence.ts";

/** One registered, sequential conversation in a single window. Only the sealed
 * history for a tool continuation is forwarded; all other calls start fresh. */
export function dialog(name:string,start:Setup,budget:Budget){
  const spent={calls:0,tokens:0};
  const attempts:Awaited<ReturnType<typeof invoke>>["summary"][]=[],tools:string[]=[];
  let n=start.n;
  async function ask(s:Setup,key:string,guide:string,packet:Record<string,unknown>){
    ensure(start.index===s.index && n<=s.n && lock(start)===lock(s),"Window, binding or clock drift");
    n=s.n;
    let previous:Turn[]|undefined;
    while(spent.calls<budget.calls){
      const r=prepare(s,{guide,packet,previous,output:budget.output});
      const {reply,summary}=await invoke(name,key+"-"+spent.calls,s,r,budget,spent);
      attempts.push(summary);
      ensure(!reply.error && reply.actualModel===s.site.selected.model && reply.requestId && reply.usage,"Unverified response");
      if(!reply.toolCalls?.length){
        ensure(reply.text.trim() && reply.finishReason==="stop","No complete response");
        return {text:reply.text,summary};
      }
      ensure(reply.toolCalls.length<=4 && new Set(reply.toolCalls.map(c=>c.id)).size===reply.toolCalls.length,"Duplicate or excess tools");
      previous=[...r.messages,{role:"assistant",content:reply.text,tool_calls:reply.toolCalls.map(
        ({id,name,arguments:args})=>({id,type:"function",function:{name,arguments:args}}))}];
      for(const call of reply.toolCalls){
        ensure(call.name==="read_minutes" && call.id,"Not a visible source");
        const out=frame(s.index,s.n,JSON.parse(call.arguments),s.learning);
        ensure(out.asOf===s.frame.market.asOf,"Tool cutoff drift");
        tools.push(hash([call,out]));
        previous.push({role:"tool",tool_call_id:call.id,content:JSON.stringify(out)});
      }
    }
    throw Error("Budget exhausted");
  }
  function evidence(){recheck(start);return {attempts,tools,spent};}
  return {ask,evidence,spent};
}
