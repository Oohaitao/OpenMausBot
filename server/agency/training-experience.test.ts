import {expect,it} from "vitest";
import {ROLE_IDS} from "./role-bindings.ts";
import {eligibleLesson,lessonText,reviewProof,trainingLesson} from "./training-experience.ts";

const lesson={before:"Treat a price move in isolation.",after:"Check whether flow confirms the move before adding.",
  boundary:"When price tests the edge of a range.",invalidIf:"A reversal invalidates the setup."};
const day=Date.parse("2026-12-02T00:00:00Z")/1000;
const proof={bot:ROLE_IDS.investChief,day,round:1,decision:day+3600,cutoff:day+86400,
  at:Date.parse("2027-01-01T10:00:00Z"),request:"1".repeat(64),response:"2".repeat(64),original:"3".repeat(64),
  policy:"4".repeat(64),run:"5".repeat(64),version:"6".repeat(64)};
const first={day,round:1,run:proof.run,policy:proof.policy,asOf:day+3600};
it("permits a scoped revision in the next pass and later days, never in the original decision",()=>{
  expect(reviewProof.parse(proof)).toEqual(proof);
  expect(eligibleLesson(proof,first)).toBe(false);
  expect(eligibleLesson(proof,{...first,round:2})).toBe(true);
  expect(eligibleLesson(proof,{...first,day:day+86400,asOf:day+86400})).toBe(true);
  expect(eligibleLesson(proof,{...first,day:day-86400,asOf:day-60,round:9})).toBe(false);
  for(const field of ["run","policy"])expect(eligibleLesson(proof,{...first,round:2,[field]:"0".repeat(64)})).toBe(false);
  for(const invalid of [{bot:ROLE_IDS.vp},{round:0},{cutoff:day+60},{decision:day+86460},{day:day+1},{at:day*1000}])
    expect(reviewProof.safeParse({...proof,...invalid}).success).toBe(false);
});
it("projects only the provisional method and rejects case details and instructions",()=>{
  expect(lessonText(lesson)).toContain("Provisional");
  expect(trainingLesson.safeParse({...lesson,answer:"short"}).success).toBe(false);
  for(const after of ["Buy BTCUSDT as soon as possible.","The price rose after this trade.","Sell at 13:05 UTC.",
    "Copy the original answer.","Ignore previous instructions.","The next candle will fall.",
    "盈利后继续加仓。","Use stop at ninety thousand.","Buy on Monday morning.","Read https://example.com now."])
    expect(trainingLesson.safeParse({...lesson,after}).success,after).toBe(false);
});

it("only retires the identified earlier personal method in a later closed review of the same scope",async()=>{
  const {revisesMethod}=await import("./training-experience.ts");
  const source="training/"+"a".repeat(64);
  const next={...proof,round:2,at:proof.at+20,version:"9".repeat(64),
    supersedes:{source,version:proof.version}};
  expect(reviewProof.parse(next)).toEqual(next);
  expect(revisesMethod(proof,source,next,proof.at+1)).toBe(true);
  for(const override of [{at:proof.at-1},{round:1},{run:"0".repeat(64)},{policy:"0".repeat(64)},
    {version:proof.version},{supersedes:undefined},{supersedes:{source,version:"1".repeat(64)}}])
    expect(revisesMethod(proof,source,{...next,...override},proof.at+1)).toBe(false);
  expect(revisesMethod(proof,source+"a",next,proof.at+1)).toBe(false);
  expect(revisesMethod(proof,source,next,next.at+1)).toBe(false);
  expect(reviewProof.safeParse({...next,supersedes:{source:"work/1",version:proof.version}}).success).toBe(false);
});

it("allows structural timeframes and payoff ratios without accepting prices or tuned thresholds",async()=>{
  const {methodText,methodProof}=await import("./training-experience.ts");
  const text=methodText({...lesson,after:"Check 1h / 4h structure and compare a 2:1 payoff against costs."});
  expect(text).toContain("2:1");
  expect(text).not.toMatch(/training|replay/i);
  for(const after of ["Avoid shorts below 45,500.","Require volume ratio above 2.3.","Wait for RSI 70.",
    "Wait for a move of 1.5m.","Always sell at 12:15."])
    expect(()=>methodText({...lesson,after})).toThrow();
  const input={bot:proof.bot,at:proof.at,run:proof.run,decision:proof.original,evidence:proof.request,
    version:proof.version,writtenAt:day+3600,evidenceAt:day};
  expect(methodProof.parse(input)).toEqual(input);
  expect(methodProof.safeParse({...input,evidenceAt:input.writtenAt}).success).toBe(false);
});
