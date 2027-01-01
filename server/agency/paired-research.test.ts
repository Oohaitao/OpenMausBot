import {expect,it} from "vitest";
import {pairedDefinition,pairedSignal} from "./paired-research.ts";

const rule={feature:"changeBps",bars:5,lag:0,op:"gte",value:0};
const flow={feature:"deltaShare",bars:5,lag:0,op:"lte",value:0};
const spec={horizon:5,long:[rule,flow],short:[]};
const code=(v:unknown)=>"paired/1 "+JSON.stringify(v);

it("confines a method to closed price and taker measurements and signed lookbacks",()=>{
  expect(pairedDefinition(code(spec))).toEqual(spec);
  for(const patch of [{horizon:0},{horizon:1.1},{long:[rule]},{long:[]},{short:[{...flow,lag:-1},rule]},
    {long:[flow,{...rule,feature:"future"}]},{endpoint:"https://example.org"},{long:[rule,{...flow,code:"x"}]}])
    expect(()=>pairedDefinition(code({...spec,...patch}))).toThrow();
  expect(()=>pairedDefinition("print(1)")).toThrow();
});
it("abstains when evidence is incomplete or directions conflict",()=>{
  expect(pairedSignal(null,false)).toBe("insufficient");
  expect(pairedSignal(true,true)).toBe("conflict");
  expect(pairedSignal(true,false)).toBe("long");
  expect(pairedSignal(false,true)).toBe("short");
  expect(pairedSignal(false,false)).toBe("none");
});
