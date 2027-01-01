import {describe,it,expect} from "vitest";
import {fixedRoute} from "./fixed-route.ts";
import {schema} from "./decision.ts";
import {jsonSchema} from "./blind-attempt.ts";
import {windows} from "./partition.ts";
import {goalAt,actualGoal,form,previousControl,eligible,sourceEvidence} from "./goal.ts";
import {proofHash} from "../../../server/agency/independence.ts";

describe("time-bound investment goal",()=>{
  it("does not inject an owner instruction into an earlier window or change the answer shape",()=>{
    const {book,system}=fixedRoute();
    const source=actualGoal(book);
    expect(system.includes(source.goal)).toBe(false);
    expect(()=>goalAt(book,Math.floor(source.at/1000))).toThrow();
    expect(goalAt(book,Math.ceil(source.at/1000))).toEqual(source.goal);
    expect(()=>goalAt(book,windows[8].steps[0])).toThrow();
    expect(eligible(book)).toEqual([9,10,11]);
    expect(jsonSchema(form)).toEqual(schema("D2"));
    expect(proofHash(goalAt(book,windows[10].steps[0]))).toBe(source.hash);
  });
  it("verifies original sealed D2 controls and no missing answers are replaced",()=>{
    for(const i of [9,10,11])for(const j of [0,1,2]){
      const c=previousControl(i,j);
      expect(c.meta.id).toBe(windows[i].id);
      expect(c.meta.arm).toBe("D2");
      expect(c.meta.at).toBe(windows[i].steps[j]);
      expect(c.answer?.action).toBe("wait");
    }
    expect(()=>previousControl(8,2)).toThrow();
    expect(()=>previousControl(9,3)).toThrow();
  });
  it("distinguishes system from the owner goal in the actual user-role packet",()=>{
    const {book}=fixedRoute(),audit=sourceEvidence(book);
    expect(audit.n).toBe(83);
    expect(audit.sameGoal).toBe(audit.n);
    expect(audit.gemini).toMatchObject({n:27,eligible:0,wait:27});
    expect(JSON.stringify(audit)).not.toContain(actualGoal(book).goal.slice(0,14));
  });
});
