import {textTokens} from "../drivers/chat-context-room.ts";
import {isEnglishMemory} from "../memory-language.ts";
import { z } from "zod";
import { createSharedMemory, memorySlug, memoryDocument, memorySearchInput, memoryWrite, memoryForget, durableMemoryLayer } from "../shared-memory.ts";
import type { RecallReservation } from "../tool-usage-learning.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const budget=z.number().int().positive().max(9000).optional();
const input=z.discriminatedUnion("action",[
  z.object({action:z.literal("index"),query:z.string().trim().min(1),budget_tokens:budget}).strict(),
  z.object({action:z.literal("expand"),id:z.string().trim().min(1).max(160),level:z.enum(["L1","L2"]).optional(),budget_tokens:budget}).strict(),
  z.object({action:z.literal("personal_history"),query:z.string().trim().min(1),budget_tokens:budget}).strict(),
  z.object({action:z.literal("personal_views"),budget_tokens:budget}).strict(),
  z.object({action:z.literal("personal_read"),query:z.string().optional(),id:z.string().optional(),
    window:z.string().regex(/^(?:(?:day|week)\/\d{4}-\d{2}-\d{2}|month\/\d{4}-\d{2}|quarter\/\d{4}-Q[1-4]|year\/\d{4})$/).optional(),budget_tokens:z.number().int().positive().max(9000).optional()}).strict(),
  z.object({action:z.literal("personal_review"),id:z.string().regex(/^self-[a-f0-9]{32}$/),
    reviewAt:z.iso.datetime({offset:true}).nullable()}).strict(),
  z.object({action:z.literal("personal_withdraw"),id:z.string().regex(/^self-[a-f0-9]{32}$/)}).strict(),
  memorySearchInput.extend({action:z.literal("search"),budget_tokens:z.number().int().min(1).max(9000).optional()}),
  z.object({action:z.literal("list"),layer:durableMemoryLayer.optional()}).strict(),
  z.object({action:z.literal("read"),slug:memorySlug,cursor:z.string().min(1).optional()}).strict(),
  memoryWrite.omit({replaces:true}).extend({action:z.literal("remember")}),
  memoryDocument.extend({action:z.literal("document")}),
  memoryForget.extend({action:z.literal("forget")}),
  z.object({action:z.literal("document_receipt"),requestId:z.uuid(),layer:durableMemoryLayer.optional()}).strict(),
]);
type Memory = ReturnType<typeof createSharedMemory>;

export function createGBrainMemoryToolRoute(deps:{
  personal?:()=>{bot:string;task?:string;zone?:string;work?:(ref:string)=>unknown;experiences:import("../agent-experience.ts").AgentExperience}|undefined;
  active:()=>void;allowed:()=>boolean;canWrite:()=>boolean;read:()=>Promise<unknown>;origin?:string; reserveRecall?:(requested:number)=>RecallReservation;
},memory:Memory=createSharedMemory()):RouteHandler {
  return async ({path,method,res,json})=>{
    if(path!=="/api/internal/gbrain-memory"||method!=="POST")return PASS;
    deps.active();
    const subject=deps.personal?.();
    if(!subject && !deps.allowed())return json(res,403,{error:"Shared memory requires an authorized owner conversation."});
    if(!memory.configured)return json(res,503,{error:"GBrain is not configured."});
    const parsed=input.safeParse(await deps.read());
    if(!parsed.success)return json(res,400,{error:"Invalid GBrain memory arguments: "+parsed.error.issues.map(issue=>`${issue.path.join(".")||"arguments"}: ${issue.message}`).join("; ")+". search uses query and optional entity/budget_tokens; list accepts optional layer; read requires slug.",errorKey:"serverError.memory.arguments"});
    const args=parsed.data;
    if("query" in args && args.query && !isEnglishMemory(args.query))
      return json(res,400,{error:"Use concise English retrieval terms. Keep original IDs verbatim."});
    if(args.action==="personal_history" || args.action==="personal_views" || args.action==="index" || args.action==="expand"){
      const privateRead=args.action==="personal_history" || args.action==="personal_views";
      if(privateRead?!subject:!deps.allowed())return json(res,403,{error:"Memory scope unavailable."});
      const requested=privateRead?Math.min(1200,args.budget_tokens??1200):args.budget_tokens??(args.action==="index"?800:7000);
      const reservation=deps.reserveRecall?.(requested),tokens=reservation?.tokens??requested;
      if(tokens<80)return json(res,200,{items:[],status:"budget",taskRecallBudget:reservation?.settle(0)});
      try{
        const value=args.action==="personal_history"?await subject!.experiences.history(subject!.bot,args.query,tokens,subject!.zone??"Asia/Singapore"):
          args.action==="personal_views"?await subject!.experiences.views(subject!.bot,tokens):
          args.action==="index"?await memory.worldIndex(args.query,tokens,Date.now(),true,subject?.zone):
          await memory.expandWorld(args.id,args.level??"L2");
        deps.active();
        if(privateRead && deps.personal?.()?.bot!==subject!.bot)throw new Error("owner_changed");
        const used=value?textTokens(JSON.stringify(value)):0;
        if(!value || used>tokens)return json(res,200,{items:[],status:value?"budget":"unavailable",taskRecallBudget:reservation?.settle(0)});
        const response=json(res,200,{result:value,taskRecallBudget:reservation?.settle(used)});
        if(subject?.task && privateRead){
          const refs=Array.isArray(value)?value.map(i=>i.ref):"timeline" in value?value.items.map(i=>i.ref):[];
          subject.experiences.reportShown(subject.bot,subject.task,refs);
        }
        return response;
      }catch{reservation?.settle(0);return json(res,502,{error:"The requested memory could not be verified."});}
    }
    if(args.action==="personal_read" || args.action==="personal_review" || args.action==="personal_withdraw"){
      if(!subject)return json(res,403,{error:"An owner conversation is required."});
      if(args.action!=="personal_read" && !memory.writable)return json(res,403,{error:"Private memory is read-only."});
      if(args.action==="personal_review"){
        const result=subject.experiences.scheduleReview(subject.bot,args.id,args.reviewAt===null?null:Date.parse(args.reviewAt));
        return result?json(res,200,result):json(res,400,{error:"Use a visible original episode and a future time, or null to cancel."});
      }
      if(args.action==="personal_read" && args.id?.startsWith("work/") && !args.id.includes("/owner/")){
        const ref=args.id.slice(5);
        const work=ref && subject.work?.(ref);
        return work?json(res,200,{work}):json(res,404,{error:"No visible work or decision for this subject and reference."});
      }
      if(args.action==="personal_withdraw"){
        try{return json(res,200,await subject.experiences.withdraw(subject.bot,args.id));}
        catch{return json(res,404,{error:"No personal receipt for that reference."});}
      }
      const reservation=deps.reserveRecall?.(Math.min(1200,args.budget_tokens??1200));
      if((reservation?.tokens??args.budget_tokens??1200)<80)
        return json(res,200,{items:[],status:"budget",taskRecallBudget:reservation?.settle(0)});
      try{
        const result=await subject.experiences.read(subject.bot,reservation?.tokens??Math.min(1200,args.budget_tokens??1200),
          {refs:args.id?[args.id]:undefined,query:args.query,window:args.window,zone:subject.zone});
        deps.active();
        if(deps.personal?.()?.bot!==subject.bot)throw new Error("owner_changed");
        const response=json(res,200,{...result,taskRecallBudget:reservation?.settle(result.used)});
        if(subject.task)subject.experiences.reportShown(subject.bot,subject.task,result.items.map(i=>i.ref));
        return response;
      }catch{reservation?.settle(0);return json(res,502,{error:"Personal history unavailable."});}
    }
    if(!deps.allowed())return json(res,403,{error:"Shared memory requires an authorized owner conversation."});
    const write=args.action==="remember"||args.action==="document"||args.action==="document_receipt"||args.action==="forget";
    if(write&&(!deps.canWrite()||!memory.writable))return json(res,403,{error:"Shared writes are not enabled here. Account-private records belong in quant_memory."});
    deps.active();
    if(args.action==="remember" && !isEnglishMemory(args.fact) || args.action==="document" && !isEnglishMemory(args.content))
      return json(res,400,{error:"Write memory in English and reference originals by ID."});
    const reservation=args.action==="search"?deps.reserveRecall?.(args.budget_tokens??7000):undefined;
    if(args.action==="search" && (reservation?.tokens??args.budget_tokens??7000)<80)
      return json(res,200,{source:"default",items:[],status:"BUDGET_EXHAUSTED",taskRecallBudget:reservation?.settle(0),note:"Reuse recalled evidence; original documents remain accessible by slug."});
    try{
      const result=await (args.action==="search"?memory.search(args.query,args.entity,reservation?.tokens??args.budget_tokens??7000):
        args.action==="list"?memory.list(args.layer):
        args.action==="read"?memory.page(args.slug,args.cursor):
        args.action==="remember"?memory.remember({requestId:args.requestId,entity:args.entity,fact:args.fact,provenance:args.provenance}):
        args.action==="forget"?memory.forget({requestId:args.requestId,id:args.id,reason:args.reason}):
        args.action==="document"?memory.document({requestId:args.requestId,content:args.content,
          ...(args.layer?{layer:args.layer,evidenceRefs:[...new Set([...(args.evidenceRefs??[]),...(deps.origin?[deps.origin]:[])])]}:{})}):memory.documentReceipt(args.requestId,args.layer));
      deps.active();
      if(reservation){const used="budgetUsed" in result && typeof result.budgetUsed==="number" ? result.budgetUsed : reservation.tokens;
        const basis = "budgetBasis" in result && result.budgetBasis ? result.budgetBasis :
          "budgetUsed" in result && typeof result.budgetUsed === "number" ? "GBRAIN_NATIVE" : "REQUEST_RESERVED";
        return json(res,200,{...result,taskRecallBudget:{...reservation.settle(used),basis}});}
      return json(res,200,result);
    }catch{reservation?.settle(0);return json(res,502,{error:"GBrain did not confirm the requested operation."});}
  };
}
