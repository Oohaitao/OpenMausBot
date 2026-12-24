import {afterEach, expect, it, vi} from "vitest";
import type {Mandate} from "../../shared/agency.ts";
import {macroConsumption} from "../agency/continuity.ts";
import {createQuantWorkbenchToolRoute} from "./quant.ts";
import {createQuantNewsSignalToolRoute} from "./quant-news-signal-tool.ts";
import type {RouteHandler} from "./pass.ts";

afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});

it("requests a shared publication only from the bound lead, and checks that job rather than the latest digest", async()=>{
  vi.stubEnv("QUANT_ENGINE_URL","https://engine.invalid");
  vi.stubEnv("QUANT_ENGINE_TOKEN","test");
  vi.stubEnv("QUANT_ENGINE_ACCOUNT_BINDINGS",'{"local":7}');
  const id="aaff7189-0a95-4e66-a605-8b6cac95ec23", digest="080c6fe2-2987-4c47-a02c-73782a6db414";
  const fetcher=vi.fn().mockResolvedValueOnce(Response.json({id,state:"REQUESTED"}))
    .mockResolvedValueOnce(Response.json({items:[{id,state:"COMPLETED",digest_id:digest}]}))
    .mockResolvedValueOnce(Response.json({items:[{id,state:"COMPLETED",digest_id:digest,published_at:100}]}));
  vi.stubGlobal("fetch",fetcher);
  const common={identity:()=>"local",signal:new AbortController().signal,active:()=>{},allowed:()=>true};
  const consumption=vi.fn(()=>({received:1,assessed:0,grouped:0}));
  async function call(name:string, route:RouteHandler) {
    const reply=vi.fn();
    await route({path:"/api/internal/quant/"+name,method:"POST",json:reply} as unknown as Parameters<RouteHandler>[0]);
    return reply.mock.calls[0]!.slice(1);
  }
  const submit=(allowed:boolean,extra={})=>call("workbench",createQuantWorkbenchToolRoute({
    ...common,read:async()=>({action:"macro_publish",...extra}),canPublishMacro:()=>allowed,
    canManageResearch:()=>false,origin:{bot_id:"lead",thread_id:"private"},
    linkedResearch:()=>[],linkResearch:()=>{},linkedBusiness:()=>[],linkBusiness:()=>{},professionalReference:()=>undefined,
  }));
  const check=(key:object)=>call("news-signals",createQuantNewsSignalToolRoute({
    ...common,consumption,read:async()=>({action:"macro_status",...key}),
  }));
  expect((await submit(false))[0]).toBe(403);
  expect((await submit(true,{account_id:1}))[0]).toBe(400);
  expect(fetcher).not.toHaveBeenCalled();
  expect(await submit(true)).toEqual([200,{id,state:"REQUESTED"}]);
  expect(JSON.parse(fetcher.mock.calls[0]![1].body)).toEqual({hours:24});
  expect((await check({job_id:id}))[1]).toMatchObject({published:false});
  expect(consumption).not.toHaveBeenCalled();
  expect((await check({digest_id:digest}))[1]).toMatchObject({published:true,downstream:{received:1,assessed:0}});
  expect(fetcher.mock.calls[1]![0].searchParams.get("job_id")).toBe(id);
  expect(fetcher.mock.calls[2]![0].searchParams.get("digest_id")).toBe(digest);
  expect(consumption).toHaveBeenCalledWith(7,digest);
});

it("exposes source coverage separately from publication to the intelligence lead",async()=>{
  vi.stubEnv("QUANT_ENGINE_URL","https://engine.invalid");
  vi.stubEnv("QUANT_ENGINE_TOKEN","test");
  vi.stubEnv("QUANT_ENGINE_ACCOUNT_BINDINGS",'{"local":7}');
  const sample={collector:"openmausbot",sources:[{source:"rss",checked:100,received:5,inserted:0,coverage:{eligible:4,stored:3}}]};
  const fetcher=vi.fn().mockResolvedValue(Response.json(sample));
  vi.stubGlobal("fetch",fetcher);
  const call=async(identity:string)=>{
    const reply=vi.fn();
    await createQuantNewsSignalToolRoute({identity:()=>identity,allowed:()=>true,active:()=>{},
      signal:new AbortController().signal,read:async()=>({action:"source_status"})})({
      path:"/api/internal/quant/news-signals",method:"POST",json:reply} as unknown as Parameters<RouteHandler>[0]);
    return reply.mock.calls[0].slice(1);
  };
  expect((await call("unknown"))[0]).toBe(403);
  expect(await call("local")).toEqual([200,sample]);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls[0][0].pathname).toBe("/news/health");
});

it("separates individual, group and unassessed receipts without leaking other accounts or replay",()=>{
  const event={source:"情报负责人",kind:"news",ref:"R"};
  const work=["one","many","waiting","replay"].map(id=>({id,revisit:id==="replay",
    scanEvents:id==="many"?[event,{...event,ref:"S"}]:[event]}));
  const views=["one","many","waiting"].map(work=>({work,uses:[{ref:"trigger.news"}],withdrawn:work==="waiting"}));
  const m={owner:1,domain:"investment",work,views} as unknown as Mandate;
  expect(macroConsumption([m,{...m,owner:2}],1,"R")).toEqual({received:3,assessed:1,grouped:1});
});
