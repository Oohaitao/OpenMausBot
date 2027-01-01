import {expect,it} from "vitest";
import {fixedRoute,proveRoute} from "./fixed-route.ts";
import {path,read} from "./partition.ts";
import {run} from "./goal.ts";
import {proofHash} from "../../../server/agency/independence.ts";

it("binds to the original Gemini investment receipt, independent of later page preferences",()=>{
  const {book,b}=fixedRoute(),file=read(path("goal-1.json"));
  expect(b.route).toEqual(file.route);
  expect(proofHash(b.identity)).toBe(b.route.agent);
  expect(book.bot).toBe(b.identity.botId);
  for(const field of ["instance","model","driver","binary","effort","release","agent"]){
    expect(()=>proveRoute({...file.route,[field]:"different"})).toThrow();
  }
});
it("reconstructs the completed goal experiment, including every failed receipt, without sending",async()=>{
  const replay=await run(false);
  expect(replay.rows).toHaveLength(9);
  expect(replay.completed.sessions).toBe(12);
  expect(replay.completed.root).toBe("9c3389abdf2410d523f25c58f1a77775503c8b02021a3b63b2794b676937e50f");
  expect(replay.total.retries).toBe(3);
},45000);

it("keeps the triggered W10 setup separate from a fill and any promotion score",async()=>{
  const {frame}=await import("./context.ts");
  const {apply,parse,advanceTrack}=await import("./decision.ts");
  const {archive}=await import("./partition.ts");
  const d=read(path("goal-1-results.json"));
  const r=d.rows[2];
  expect(r.id).toBe("W10");
  expect(d.rows.filter((x:typeof r)=>x.decision.advance==="new")).toHaveLength(1);
  expect(d.rows.every((x:typeof r)=>x.control.advance==="none"&&x.decision.action==="wait"&&!x.errors.length)).toBe(true);
  const x=parse(read(archive("goal-1-W10-2.0.result")).reply.text,"D2");
  expect(proofHash(x)).toBe(r.answer);
  const a=apply(undefined,x,r.at),f=frame(9,3);
  expect(a.states).toEqual(["pending"]);
  expect(advanceTrack(a.current,f).states).toEqual(["triggered"]);
  expect(f.bars.at(-1)!.c).toBeGreaterThan(x.advance!.entry);
  expect(r.states).toEqual(["pending"]);
  expect(d).not.toHaveProperty("pnl");
});
