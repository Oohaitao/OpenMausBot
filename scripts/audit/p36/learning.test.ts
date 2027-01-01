import {it,expect} from "vitest";
import {parseReview,tradingPacket,tradingGuide,reviewGuide} from "./learning_protocol.ts";

it("isolates a signed trading projection from an observation and the end review",()=>{
  expect(()=>tradingPacket({mode:"observation"},{})).toThrow();
  expect(tradingPacket({mode:"projection"},{}).stage).toBe("development_trade");
  for(const action of ["submit","replace","cancel","hold","protect","add","reduce","exit"])
    expect(tradingGuide).toContain(action);
  expect(reviewGuide).toContain("development_review");
  expect(reviewGuide).toContain("No independent evaluation has begun");
});
it("allows only a referenced English method, never a raw outcome or answer",()=>{
  const lesson={rule:"Control",context:"Engineering check",refute:"Test case",field:"action",source:1};
  const parse=(patch:object)=>parseReview(JSON.stringify({claim:"程序核对",review:"Test",decision:"propose",
    lesson:{...lesson,...patch}}),1);
  expect(parse({})?.lesson).not.toHaveProperty("source");
  for(const bad of [{source:2},{rule:"2026-12-02"},{context:"价格"},{field:"review"},{answer:"private"}])
    expect(()=>parse(bad)).toThrow();
});
