import {expect,it} from "vitest";
import {businessScore,pairBusinessTrials,unitCost} from "./business-score.ts";

it("keeps dispatches, passive events, rejections and unknowns separate",()=>{
  const rows=[
    {key:"d",kind:"dispatch" as const,work:"w",status:"EXECUTED",at:1,elapsedMs:4},
    {key:"d",kind:"dispatch" as const,work:"w",status:"EXECUTED",at:1},
    {key:"n",kind:"passive_event" as const,work:"w",status:"confirmed",at:2,noticeKey:"n"},
    {key:"r",kind:"rejection" as const,work:"w",status:"rejected",at:3},
    {key:"u",kind:"unknown" as const,work:"w",status:"unknown",at:4},
  ];
  const result=businessScore(rows,[]);
  expect(result.counts).toEqual({dispatch:1,passive_event:1,rejection:1,confirmed:0,unknown:1});
  expect(result.unresolved).toBe(1);
  expect(result.verdict).toBe("rejected");
});

it("pairs the first independent complete trial without reuse",()=>{
  const trial=(id:string,fromMs:number,costTokens:number):Parameters<typeof pairBusinessTrials>[0][number]=>({
    id,method:"m",signature:"s",work:id,fromMs,untilMs:fromMs+10,knownMs:fromMs+10,quality:"supported",costTokens,
  });
  expect(pairBusinessTrials([trial("a",0,100),trial("b",20,80),trial("c",40,60),trial("d",60,40)]))
    .toEqual([{first:"a",second:"b",method:"m",costDelta:20},{first:"c",second:"d",method:"m",costDelta:20}]);
  expect(pairBusinessTrials([trial("a",0,100),{...trial("b",20,80),quality:"inconclusive"}])).toEqual([]);
});

it("does not report unit cost for missing denominator or incomplete evidence",()=>{
  expect(unitCost(1200,0,true)).toBeNull();
  expect(unitCost(1200,2,false)).toBeNull();
  expect(unitCost(1200,2,true)).toBe(600);
});
