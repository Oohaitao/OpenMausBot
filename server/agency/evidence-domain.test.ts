import { expect, it } from "vitest";
import type {Mandate,MemoryEvidence,Report} from "../../shared/agency.ts";
import { combinedEvidenceDomain, evidenceDomainForWork, evidenceReader, liveEvidenceOnly } from "./evidence-domain.ts";

it("keeps paper, reconstructed and mixed roots out of live evidence",()=>{
  expect(evidenceDomainForWork({})).toBe("live");
  expect(evidenceDomainForWork({revisit:true})).toBe("reconstructed");
  expect(evidenceDomainForWork({scenario:{reserve:1}})).toBe("unverified");
  expect(evidenceDomainForWork({},true)).toBe("paper");
  expect(evidenceDomainForWork(undefined)).toBe("unverified");
  expect(liveEvidenceOnly(["live"])).toBe(true);
  expect(liveEvidenceOnly(["live","paper"])).toBe(false);
  expect(liveEvidenceOnly([])).toBe(false);
  expect(combinedEvidenceDomain(["live","paper"])).toBe("unverified");
  expect(evidenceDomainForWork({trigger:"paper"})).toBe("paper");
  expect(evidenceDomainForWork({stage:"nautilus_sim"})).toBe("paper");
  expect(liveEvidenceOnly(["unverified"])).toBe(false);
  expect(liveEvidenceOnly(["reconstructed","live"])).toBe(false);
});

it("does not certify an alias of a revoked world fact or any memory derived from it",()=>{
  const ref="4a78c0b5-c60f-4442-81c8-111111111111";
  const item={ref,remote:"7",source:"shared",at:1,text:"source",
    external:{kind:"fact",slug:"shared",revision:"r",title:"Title"}};
  const snapshot={id:"first",owner:1,domain:"investment",views:[{id:"v",work:"w",uses:[{ref}]}],
    work:[{id:"w",recall:{items:[item]}}],knowledge:[{id:"k1",view:"v",state:"committed"}]} as unknown as Mandate;
  const prior={id:"prior",owner:1,domain:"investment",views:[],knowledge:[],
    work:[{id:"before",recall:{items:[{...item,ref:"alias",invalid:"withdrawn"}]}}]} as unknown as Mandate;
  const classify=evidenceReader(snapshot,[prior]);
  expect(classify(snapshot.views[0])).toBe("unverified");
  expect(classify({work:"w",uses:[{ref:"k1"}]} as Report)).toBe("unverified");
  expect(evidenceReader(snapshot,[{...prior,owner:2}])(snapshot.views[0])).toBe("live");
});

it("requires resolvable work, assessment, method and memory roots, including transitive parents",()=>{
  const book={
    work:[{id:"w"},{id:"other",trigger:"paper"},{id:"job",parent:"w",inputs:{fromMethod:"other"}},
      {id:"a",parent:"b"},{id:"b",parent:"a"},{id:"method",inputs:{sourceMode:"later"}}],
    views:[{id:"prior",work:"other",uses:[]},{id:"base",work:"w",uses:[]},
      {id:"v1",work:"w",uses:[{ref:"v2"}]},{id:"v2",work:"w",uses:[{ref:"v1"}]}],
    questions:[{id:"due",view:"prior"}],
    knowledge:[{id:"parent",view:"prior",state:"committed"},
      {id:"derived",view:"base",state:"committed",evidence:{sources:[],parents:["parent"]}}]
  } as unknown as Mandate;
  const classify=evidenceReader(book);
  const clean=book.views[1];
  const proof=(extra:Partial<MemoryEvidence>):MemoryEvidence=>({domain:"account",layer:"MEDIUM_TERM",sources:[],...extra});
  for(const ref of ["job","derived","v1","history/not-found","work/w/view/prior/v1","outcome:gone","a","method",
    "4a78c0b5-c60f-4442-81c8-111111111111"]){
    expect(classify(clean,proof({sources:[ref]})),ref).toBe("unverified");
  }
  for(const extra of [{work:"gone"},{parents:["gone"]},{parents:["parent"]},{validationSources:["job"]}])
    expect(classify(clean,proof(extra))).toBe("unverified");
  expect(classify({...clean,assessments:[{ref:"due",refs:["0.bars"]}]} as Report)).toBe("unverified");
  expect(classify(clean,proof({work:"w",sources:["base","0.bars","trigger","w","w"]}))).toBe("live");
});
