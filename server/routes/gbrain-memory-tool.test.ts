import { describe,expect,it,vi } from "vitest";
import { z } from "zod";
import { callGBrainMemoryTool } from "../drivers/agents-gbrain-memory.ts";
import type { ToolCallContext } from "../drivers/agents-call.ts";
import { createGBrainMemoryToolRoute } from "./gbrain-memory-tool.ts";
import { createSharedMemory } from "../shared-memory.ts";
import type { RouteContext } from "./pass.ts";
import { availableTools,catalogProfileFromEnv } from "../drivers/agents-catalog.ts";

const requestId="afac4aa0-470b-4211-8a61-ad353c302a04";
const content="Complete research record. ".repeat(4000);
function fixture(allowed=true,canWrite=true,personal?:Parameters<typeof createGBrainMemoryToolRoute>[0]["personal"]){
  const memory=createSharedMemory({});
  const search=vi.fn(async()=>({source:"default" as const,items:[],budgetTokens:8192}));
  const document=vi.fn(async()=>({source:"default" as const,slug:"openmausbot/memory/"+requestId,requestId,state:"committed" as const}));
  const forget=vi.fn(async()=>({source:"default" as const,id:"887",state:"committed" as const,expired:true as const,confirmation:"REMOTE_FORGET_COMMITTED"}));
  const native={...memory,configured:true,writable:true,search,document,forget};
  async function call(body:unknown){
    const sent:{status?:number;body?:unknown}={};
    const ctx={path:"/api/internal/gbrain-memory",method:"POST",res:{},json:(_res:unknown,status:number,data:unknown)=>{sent.status=status;sent.body=data}} as unknown as RouteContext;
    await createGBrainMemoryToolRoute({personal,active:()=>{},allowed:()=>allowed,canWrite:()=>canWrite,read:async()=>body,origin:"task:current-thread"},native)(ctx);
    return sent;
  }
  return {call,search,document,forget};
}
describe("GBrain memory agents",()=>{
  it("mounts only when configured, memory enabled and outside rooms",()=>{
    const listed=(env:Record<string,string>)=>availableTools(catalogProfileFromEnv(env)).map(x=>x.name);
    expect(listed({OMB_GBRAIN_MEMORY:"1"})).toContain("gbrain_memory");
    expect(listed({})).not.toContain("gbrain_memory");
    expect(listed({OMB_GBRAIN_MEMORY:"1",OMB_MEMORY_ENABLED:"0"})).not.toContain("gbrain_memory");
    expect(listed({OMB_GBRAIN_MEMORY:"1",OMB_ROOM:"1"})).not.toContain("gbrain_memory");
  });
  it("limits active work and personal review to the current private subject",async()=>{
    const id="self-"+"3".repeat(32);
    const scheduleReview=vi.fn(()=>({ref:id,reviewAt:null}));
    const body={action:"personal_review",id,reviewAt:null};
    expect((await fixture().call(body)).status).toBe(403);
    const subject=fixture(false,false,()=>({bot:"i",experiences:{scheduleReview} as never,
      work:ref=>ref==="open"?[{id:ref}]:undefined}));
    expect((await subject.call(body)).status).toBe(200);
    expect(scheduleReview).toHaveBeenCalledWith("i",id,null);
    expect((await subject.call({action:"personal_read",id:"work/closed"})).status).toBe(404);
    expect((await subject.call({action:"personal_read",id:"work/open"})).body).toEqual({work:[{id:"open"}]});
  });
  it("uses confirmed personal receipts to read original quotes, never a general work lookup",async()=>{
    const read=vi.fn(async()=>({items:[],used:0,status:"ready"})),work=vi.fn(()=>["unrelated"]);
    const subject=fixture(false,false,()=>({bot:"i",experiences:{read} as never,work}));
    for(const id of ["work/ask/owner/v1","chat/thread/turn/fingerprint"]){
      await subject.call({action:"personal_read",id});
      expect(read).toHaveBeenCalledWith("i",1200,expect.objectContaining({refs:[id]}));
    }
    expect(work).not.toHaveBeenCalled();
  });
  it("prevents budget overdrafts and sends only English retrieval terms",async()=>{
    const f=fixture();
    expect((await f.call({action:"search",query:"风险"})).status).toBe(400);
    expect((await f.call({action:"search",query:"risk",budget_tokens:79})).body).toMatchObject({status:"BUDGET_EXHAUSTED"});
    expect((await f.call({action:"index",query:"risk",budget_tokens:79})).body).toMatchObject({status:"budget"});
    expect(f.search).not.toHaveBeenCalled();
  });
  it("passes complete text and stable request identity",async()=>{
    const f=fixture();
    expect((await f.call({action:"search",query:content})).status).toBe(200);
    expect(f.search).toHaveBeenCalledWith(content,undefined,7000);
    expect((await f.call({action:"document",requestId,content})).status).toBe(200);
    expect(f.document).toHaveBeenCalledWith({requestId,content});
    expect((await f.call({action:"document",requestId,content:"只写中文的记忆"})).status).toBe(400);
    expect(f.document).toHaveBeenCalledOnce();
  });
  it("links the actual originating task to layered writes",async()=>{
    const f=fixture();
    expect((await f.call({action:"document",requestId,content,layer:"MEDIUM_TERM"})).status).toBe(200);
    expect(f.document).toHaveBeenCalledWith({requestId,content,layer:"MEDIUM_TERM",evidenceRefs:["task:current-thread"]});
  });
  it("expires an exact shared fact through the existing write gate",async()=>{
    const args={action:"forget",requestId,id:"887",reason:"explicit expiry acceptance"};
    const f=fixture();
    expect((await f.call(args)).status).toBe(200);
    expect(f.forget).toHaveBeenCalledWith({requestId,id:"887",reason:args.reason});
    const quant=fixture(true,false);
    expect((await quant.call(args)).status).toBe(403);
    expect(quant.forget).not.toHaveBeenCalled();
  });
  it("does not call GBrain for unauthorized turns or shared writes from quant bots",async()=>{
    const guest=fixture(false);
    expect((await guest.call({action:"search",query:content})).status).toBe(403);
    expect(guest.search).not.toHaveBeenCalled();
    const quant=fixture(true,false);
    expect((await quant.call({action:"document",requestId,content})).status).toBe(403);
    expect(quant.document).not.toHaveBeenCalled();
    expect((await quant.call({action:"search",query:content})).status).toBe(200);
  });
});

 it("derives stable task-scoped write IDs without changing receipt lookups or server authorization", async()=>{
  const seen: Record<string,unknown>[]=[];
  const context={botId:"a",threadId:"t1",client:{apiResponse:async (_path:string,options:{body:string})=>{const body=JSON.parse(options.body);seen.push(body);return {ok:true,body:{requestId:body.requestId}};}}} as unknown as ToolCallContext;
  const doc={action:"document",content:"verified method",layer:"MEDIUM_TERM",evidenceRefs:["task:t1"]};
  await callGBrainMemoryTool({...doc,requestId:"not-a-uuid"},context);
  await callGBrainMemoryTool(doc,context);
  expect(z.uuid().safeParse(seen[0]!.requestId).success).toBe(true);
  expect(seen[1]!.requestId).toBe(seen[0]!.requestId);
  await callGBrainMemoryTool(doc,{...context,threadId:"t2"});
  expect(seen[2]!.requestId).not.toBe(seen[0]!.requestId);
  await callGBrainMemoryTool({...doc,requestId},context);
  expect(seen[3]!.requestId).toBe(requestId);
  await callGBrainMemoryTool({action:"document_receipt",requestId,layer:"MEDIUM_TERM"},context);
  expect(seen[4]!.requestId).toBe(requestId);
  expect((await fixture(true,false).call(seen[0])).status).toBe(403);
 });
