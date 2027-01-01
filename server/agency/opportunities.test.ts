import {expect,it} from "vitest";
import {atDecision,reviewIdeas,quote,makeCase,readIdeas,opportunityContext,promptForIdeas,sourceScope,type IdeaInput} from "./opportunities.ts";
import {frame} from "../../scripts/audit/p35/context.ts";
import {fixedRoute} from "../../scripts/audit/p35/fixed-route.ts";
import type {Observation} from "../../shared/agency.ts";

const site=it.runIf(process.env.OMB_L4_AUDIT_DB&&process.env.GBRAIN_INTERNAL_READ_ONLY==="true");
const b={side:"short" as const,entry:49560,stop:49900,target:49058.1,weight:.08,holdBars:2,
  until:1798137960,condition:{direction:"below" as const,price:49562.2,volumeOver:1,buyerBelow:.47}};
const input:IdeaInput={product:"BTC",id:"new",version:0,decision:"wait",reason:"Breakdown may fail.",
  learn:"Check if aggressive sellers sustain a close below the shelf.",invalidIf:"Reclaim the upper range.",baseline:b};

it("keeps only structured fields and never converts an observation into an order",()=>{
  expect(readIdeas("no trade")).toBeUndefined();
  expect(readIdeas('{"kind":"report","claim":"short, buy, long"}')).toBeUndefined();
  expect(readIdeas(JSON.stringify({kind:"report",opportunities:[input]}))).toEqual([input]);
  expect(quote(b,49560,18).netRewardBps).toBeCloseTo(83.2712,2);
  expect(quote(b,49560,18).lossBps).toBeCloseTo(86.6037,2);
  expect(quote(b,49560,44).ratio).toBeLessThan(quote(b,49560,18).ratio!);
  expect(quote({...b,side:"long",target:49900,stop:49058.1},49560,18).netRewardBps).toBeCloseTo(50.6037,2);
});
site("replays two successive confirmed breakdowns, pricing, unchanged commitments and abandonment",()=>{
  const context=(j:number)=>{
    const f=frame(2,j);
    return makeCase("BTC",f.bars,f.cutoff,900,18,44);
  };
  const opening=context(0),follow=context(1);
  const apply=(prior:ReturnType<typeof reviewIdeas>,answers:unknown,market=follow)=>
    reviewIdeas({namespace:"same",markets:[market],pending:prior.rows},answers);
  const first=reviewIdeas({namespace:"same",markets:[opening],pending:[]},[input]);
  expect(first.errors).toEqual([]);
  const old=first.rows[0];
  expect(old.state).toBe("waiting");
  expect(old.terms?.entry).toBe(b.entry);
  const ref={...input,id:old.id,version:old.version,baseline:undefined};
  const kept=apply(first,[ref]);
  expect(kept.rows[0]).toMatchObject({id:old.id,version:1,gate:"met",terms:b});
  expect(kept.rows[0].pricing?.atClose.netRewardBps).toBeLessThan(old.pricing!.atClose.netRewardBps);
  const updated=apply(first,[{...ref,decision:"update",baseline:{...b,entry:49050,stop:49400,target:48500,
    condition:{...b.condition,price:49058.1}},repricing:"The heavy close consumed most of the old range."}]);
  expect(updated.rows[0]).toMatchObject({id:old.id,version:2,gate:"met",decision:"update"});
  expect(first.rows[0].terms).toEqual(b);
  const ended=apply(updated,[{...ref,version:2,decision:"abandon"}],context(2));
  expect(ended.rows[0]).toMatchObject({gate:"met",state:"closed",decision:"abandon"});
  expect(apply(ended,[]).rows).toEqual([]);
  for(const bad of [[],[{...ref,version:2}],[ref,ref],[{...ref,decision:"update",baseline:b}],
    [{...ref,baseline:{...b,entry:49000}}],[{...ref,decision:"update",baseline:{...b,weight:3},repricing:"bad"}]]){
    const r=apply(first,bad);
    expect(r.rows[0]).toMatchObject({id:old.id,version:1,decision:"unresolved",terms:b});
    expect(r.errors.length).toBeGreaterThan(0);
  }
  const stale=apply(first,[ref],{...follow,asOf:b.until+1});
  expect(stale.rows[0]).toMatchObject({decision:"invalidate",state:"closed",gate:"expired"});
  const empty={namespace:"same",markets:[opening],pending:[]};
  expect(reviewIdeas(empty,[])).toEqual({rows:[],errors:[]});
  expect(reviewIdeas(empty,[{...input,decision:"abandon",baseline:undefined}]).rows[0].state).toBe("closed");
  expect(reviewIdeas(empty,[{...input,decision:"commit"}]).rows[0].state).toBe("committed");
  expect(reviewIdeas(empty,[{...input,baseline:undefined}]).errors.length).toBeGreaterThan(0);
  expect(reviewIdeas(empty,[{...input,baseline:{...b,stop:b.entry-1}}]).rows[0].state).toBe("evaluating");
});
site("excludes private history across mandates, working scopes and future observations",()=>{
  const {book}=fixedRoute(),m=book.m;
  const v=m.views[395],w=m.work.find(w=>w.id===v.work)!,o=book.source.original<Observation>(v.snapshot!);
  const scope=sourceScope(m,w,o);
  expect(scope).toBeTruthy();
  expect(sourceScope(m,{...w,revisit:true},o)).toBeUndefined();
  expect(sourceScope(m,{...w,once:true},o)).toBeUndefined();
  expect(sourceScope(m,{...w,trigger:"paper"},o)).toBeUndefined();
  expect(sourceScope(m,w,{...o,scope:{...o.scope,pool:"other"}})).not.toEqual(scope);
  expect(sourceScope(m,w,{...o,portfolio:{...o.portfolio,accounts:[]}})).not.toEqual(scope);
  const f=frame(2,0);
  expect(makeCase("BTC",f.bars,f.cutoff-120,900,18,44).close).not.toBe(f.bars.at(-1)!.c);
});

site("retains the first hit across a skipped turn and a reversal; refuses same-close repricing",()=>{
  const first=frame(7,0),next=frame(7,1),last=frame(7,2);
  const test={...b,until:last.cutoff+900,condition:{direction:"below" as const,price:49500}};
  const market=(f:typeof first)=>makeCase("BTC",f.bars,f.cutoff,900,18,44);
  const fresh={namespace:"same",markets:[market(first)],pending:[]};
  expect(reviewIdeas(fresh,undefined).errors).toEqual(["missing_list"]);
  expect(reviewIdeas(fresh,null).errors).toEqual(["invalid_list"]);
  const old=reviewIdeas(fresh,[{...input,baseline:test}]).rows[0];
  const ref={...input,id:old.id,version:old.version,baseline:undefined};
  const got=reviewIdeas({...fresh,pending:[old],markets:[market(last)]},[ref]);
  expect(got.rows[0]).toMatchObject({gate:"met",firstHit:{closeAt:next.cutoff-60,close:next.bars.at(-1)!.c}});
  expect(got.rows[0].pricing?.delayCostBps).toBeDefined();
  const change={...ref,decision:"update",baseline:{...test,entry:test.entry-20},repricing:"new estimate"};
  expect(reviewIdeas({...fresh,pending:[old]},[change]).errors).toEqual(["fresh_close_required"]);
  const mid=reviewIdeas({...fresh,pending:[old],markets:[market(next)]},[]);
  expect(mid.rows[0]).toMatchObject({decision:"unresolved",gate:"met"});
  const retry=reviewIdeas({...fresh,pending:mid.rows,markets:[market(last)]},[change]);
  expect(retry.rows[0]).toMatchObject({gate:"met",version:2,previousPricing:{atEntry:{price:test.entry}}});
  expect(retry.rows[0].firstHit).toBeUndefined();
  const late=makeCase("BTC",last.bars.map(row=>row.close_at===next.cutoff-60?{...row,available_at:last.cutoff+1}:row),
    last.cutoff,900,18,44);
  expect(reviewIdeas({...fresh,pending:[old],markets:[late]},[ref]).rows[0].gate).toBe("missing");
});

site("rebuilds the open obligation from original snapshots, hides withdrawn history and protects working orders",()=>{
  const {book}=fixedRoute(),m=book.m;
  const [before,after]=m.views.slice(395,397);
  const load=(v:typeof before)=>book.source.original<Observation>(v.snapshot!);
  const work=(v:typeof before)=>m.work.find(w=>w.id===v.work)!;
  const at=load(before),o=load(after);
  const prior=opportunityContext(m,work(before),at)!;
  const product=prior.markets[0].product;
  const row=reviewIdeas(prior,[{...input,product,baseline:{...b,until:o.as_of+3600}}]).rows[0];
  expect(row.state).toBe("waiting");
  const views=m.views.map(v=>v===before?{...v,opportunities:[row]}:v);
  const rebuilt=opportunityContext({...m,views},work(after),o)!;
  expect(rebuilt.pending.map(r=>r.id)).toEqual([row.id]);
  expect(promptForIdeas(rebuilt).pending[0].id).toBe(row.id);
  expect(opportunityContext({...m,views},work(before),at)!.pending).toEqual([]);
  expect(opportunityContext({...m,views:views.map(v=>v.id===before.id?{...v,withdrawn:v.at+1}:v)},work(after),o)!.pending).toEqual([]);
  const pending={...o,portfolio:{...o.portfolio,orders:[{venue_symbol:o.instruments[0].product.symbol,reduce_only:false}]}};
  const ongoing=opportunityContext({...m,views},work(after),pending)!;
  const keep={...input,id:row.id,product,version:1,baseline:undefined};
  expect(reviewIdeas(ongoing,[keep]).rows[0].terms).toEqual(row.terms);
  expect(reviewIdeas(ongoing,[{...keep,decision:"update",baseline:{...row.terms,entry:b.entry-20},
    repricing:"new low"}]).errors).toEqual(["reuse_working_plan"]);
  const absent=opportunityContext({...m,views},work(after),{...o,instruments:[]})!;
  expect(reviewIdeas(absent,[]).rows[0]).toMatchObject({decision:"unresolved",gate:"missing",terms:row.terms});
});

site("starts a real commitment at decision time, not at the earlier snapshot, and scopes the selected account",()=>{
  const {book}=fixedRoute(),m=book.m;
  const [before,after]=m.views.slice(449,451);
  const at=book.source.original<Observation>(before.snapshot!),o=book.source.original<Observation>(after.snapshot!);
  const work=(v:typeof before)=>m.work.find(w=>w.id===v.work)!;
  expect(at.as_of*1000).toBeLessThan(Date.parse("2026-12-31T07:00Z"));
  expect(before.at).toBeGreaterThan(Date.parse("2026-12-31T07:00Z"));
  const prev=opportunityContext(m,work(before),at)!;
  const product=prev.markets[0].product;
  const row=reviewIdeas(prev,[{...input,product,baseline:{...b,entry:50980,stop:51235,target:50665,
    until:o.as_of+900,condition:{direction:"below",price:51000}}}]).rows[0];
  expect(row.state).toBe("waiting");
  const views=m.views.map(v=>v===before?{...v,opportunities:[row]}:v);
  const ctx=opportunityContext({...m,views},work(after),o)!;
  const obligation=promptForIdeas(ctx).pending[0];
  expect(obligation.firstHit?.closeAt).toBe(Date.parse("2026-12-31T07:15Z")/1000);
  expect(obligation.frozenAt).toBe(Math.floor(before.at/1000));
  const other=o.portfolio.accounts.find(a=>a.id!==o.portfolio.execution_account_id)!;
  const changed={...o,accountGrant:{...o.accountGrant!,account_id:other.id},
    portfolio:{...o.portfolio,execution_account_id:other.id}};
  expect(opportunityContext({...m,views},work(after),changed)?.pending).toEqual([]);
  expect(sourceScope(m,work(after),{...changed,accountGrant:o.accountGrant})).toBeUndefined();
});

site("does not reopen a research commitment whose validity ended before the lead finished",()=>{
  const f=frame(2,0);
  const draft=reviewIdeas({namespace:"research",markets:[makeCase("BTC",f.bars,f.cutoff,900,18,44)],pending:[]},
    [{...input,decision:"commit"}]).rows[0];
  expect(atDecision(draft,(f.cutoff+95)*1000)).toMatchObject({state:"committed",frozenAt:f.cutoff+95});
  expect(atDecision(draft,b.until*1000)).toMatchObject({state:"closed",decision:"invalidate",gate:"expired"});
  expect(draft.state).toBe("committed");
});
