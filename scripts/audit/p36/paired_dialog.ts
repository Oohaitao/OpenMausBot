/** Admission is checked for each inference, including every tool continuation. */
import {frame,ensure,hash,prepare,type Setup} from "./site.ts";
import {invoke,lock,recheck,type Budget} from "./receipt.ts";
import {checkOpen} from "./prospective.ts";
import type {Turn} from "../../../server/agency/review-evidence.ts";

export function guardedDialog(name:string,start:Setup,budget:Budget,signal:AbortSignal){
  const spent={calls:0,tokens:0};
  const attempts:Awaited<ReturnType<typeof invoke>>["summary"][]=[],tools:string[]=[];
  let n=start.n;
  async function ask(s:Setup,key:string,guide:string,packet:Record<string,unknown>){
    checkOpen(signal);
    ensure(start.index===s.index && n<=s.n && lock(start)===lock(s),"Input drift");
    n=s.n;
    let previous:Turn[]|undefined;
    for(;;){
      checkOpen(signal);
      const req=prepare(s,{guide,packet,previous,output:budget.output});
      const {reply,summary}=await invoke(name,key+"-"+spent.calls,s,req,budget,spent);
      attempts.push(summary);
      checkOpen(signal);
      ensure(!reply.error && reply.actualModel===s.site.selected.model && reply.requestId && reply.usage,"Unverified response");
      if(!reply.toolCalls?.length){
        ensure(reply.text.trim() && reply.finishReason==="stop","Incomplete response");
        return {text:reply.text,summary};
      }
      ensure(reply.toolCalls.length<=4 && new Set(reply.toolCalls.map(c=>c.id)).size===reply.toolCalls.length,
        "Duplicate or excess tool calls");
      previous=[...req.messages,{role:"assistant",content:reply.text,tool_calls:reply.toolCalls.map(
        ({id,name,arguments:args})=>({id,type:"function",function:{name,arguments:args}}))}];
      for(const call of reply.toolCalls){
        ensure(call.name==="read_minutes" && call.id,"Invalid tool");
        const out=frame(s.index,s.n,JSON.parse(call.arguments),s.learning);
        ensure(out.asOf===s.frame.market.asOf,"Clock drift");
        tools.push(hash([call,out]));
        previous.push({role:"tool",tool_call_id:call.id,content:JSON.stringify(out)});
      }
    }
  }
  return {ask,spent,evidence(){recheck(start);return {attempts,tools,spent};}};
}
