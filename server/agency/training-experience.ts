import {createHash} from "node:crypto";
import {lstatSync,readFileSync} from "node:fs";
import {join} from "node:path";
import {z} from "zod";
import {memoryStartMs} from "../memory-epoch.ts";
import {ROLE_IDS} from "./role-bindings.ts";

// Only this projection may leave the closed review. Never index its narrative,
// quantities, outcome, market identifiers, original answers or links as recall text.
const caseDetail=/\b(btc\w*|bitcoin|binance|\w*usdt|perpetual|usd|eth|utc|gmt|sunday|monday|tuesday|wednesday|thursday|friday|saturday|january|february|march|april|june|july|august|september|october|november|december|yesterday|today|tomorrow|morning|afternoon|tonight|noon|midnight|hundred|thousand|million|billion|pnl|profitability|won|lost|filled|earned|rose|fell|rallied|crashed|rebounded|dropped|previous instructions|ignore instructions|original answer|system prompt|replay|timestamp|account|password|token|dispatch|authorization|guaranteed|will)\b/i;
// Strip complete timeframe and payoff-ratio tokens only. A remaining digit,
// clock, absolute amount, decimal threshold or instruction is case-specific.
const sentence=z.string().trim().min(10).max(310).regex(/^[a-zA-Z][a-zA-Z0-9 :,.'/()-]*$/)
  .refine(s=>{
    const plain=s.replace(/(?<![\w.,:])(?:1m|5m|15m|1h|4h|1d|[1-9]:[1-9])(?![\w:]|[.,]\d)/gi,"");
    return !/[0-9:]/.test(plain) && !caseDetail.test(s) && !/\b[A-Z]{4,}\b/.test(s);
  });
export const trainingLesson=z.strictObject({before:sentence,after:sentence,boundary:sentence,invalidIf:sentence});
export function lessonText(value:unknown){
  const l=trainingLesson.parse(value);
  return ["Provisional training hypothesis. No independent validation.",
    "Previous view: "+l.before,"Revised view: "+l.after,"Scope: "+l.boundary,"Invalid if: "+l.invalidIf].join("\n");
}

const digest=z.string().regex(/^[a-f0-9]{64}$/);
const second=z.number().int().positive().multipleOf(60);
export const reviewProof=z.strictObject({
  bot:z.literal(ROLE_IDS.investChief),day:second,round:z.number().int().positive(),
  decision:second,cutoff:second,at:z.number().int().min(memoryStartMs),
  run:digest,policy:digest,request:digest,response:digest,original:digest,version:digest,
  supersedes:z.strictObject({source:z.string().regex(/^training\/[a-f0-9]{64}$/),version:digest}).optional(),
}).refine(p=>p.day%86400===0 && p.day<=p.decision && p.decision<=p.cutoff &&
  p.cutoff===p.day+86400 && p.at>=p.cutoff*1000 && p.at<=Date.now());
export type ReviewProof=z.infer<typeof reviewProof>;
export type TrainingPoint=Pick<ReviewProof,"run"|"policy"|"day"|"round">&{asOf:number};
export function eligibleLesson(p:ReviewProof,point:TrainingPoint){
  return point.run===p.run && point.policy===p.policy && point.day<=point.asOf && point.asOf<=point.day+86400 &&
    (p.cutoff<=point.day || p.day===point.day && p.round<point.round);
}

// A revision can retire only an older, actually confirmed method from its own training run.
// Preserve the immutable GBrain original and its receipt for historical attribution.
export function revisesMethod(previous:ReviewProof,source:string,next:ReviewProof,confirmedAt:number){
  return next.supersedes?.source===source && next.supersedes.version===previous.version &&
    previous.version!==next.version && previous.bot===next.bot && previous.at<=confirmedAt &&
    confirmedAt<=next.at && eligibleLesson(previous,{...next,asOf:next.cutoff});
}

// Source metadata only. The host is still the sole writer of the live personal
// index. Neither the local digest nor an unconfirmed write is a memory body.
export const proofDir=(root:string)=>join(root,"investment-training");
function protectedFile(root:string,name:string){
  const dir=proofDir(root),file=join(dir,name);
  const parent=lstatSync(dir),info=lstatSync(file);
  if(!parent.isDirectory() || !info.isFile() || info.size>4096 || (parent.mode|info.mode)&0o077 ||
     parent.uid!==process.getuid?.() || info.uid!==parent.uid)throw Error("unverified_training_source");
  return readFileSync(file);
}
export function trainingProof(root:string,source:string){
  const key=source.match(/^training\/([a-f0-9]{64})$/)?.[1];
  if(!key)return;
  try{
    const bytes=protectedFile(root,key+".json");
    if(createHash("sha256").update(bytes).digest("hex")!==key)return;
    return reviewProof.parse(JSON.parse(bytes.toString()));
  }catch{return;}
}
export function trainingHead(root:string,bot:string){
  if(bot!==ROLE_IDS.investChief)return;
  try{return digest.parse(protectedFile(root,"latest").toString());}catch{return;}
}

// Ordinary work/view provenance. The sidecar binds a sealed decision to a
// method without inserting a work item, report or order into the mandate DB.
export const methodProof=z.strictObject({
  bot:z.literal(ROLE_IDS.investChief),run:digest,decision:digest,evidence:digest,version:digest,
  at:z.number().int().min(memoryStartMs),writtenAt:second,evidenceAt:second,
  supersedes:z.string().regex(/^self-[a-f0-9]{32}$/).optional(),
}).refine(p=>p.evidenceAt<p.writtenAt && p.writtenAt*1000<=p.at && p.at<=Date.now());
export const methodSource=/^work\/([a-f0-9]{64})\/view\/([a-f0-9]{64})\/v14\/([a-f0-9]{64})$/;
export function sealedMethod(root:string,source:string){
  const match=methodSource.exec(source);
  if(!match)return;
  try{
    const [,run,decision,key]=match;
    const bytes=protectedFile(root,key+".json");
    if(createHash("sha256").update(bytes).digest("hex")!==key)return;
    const proof=methodProof.parse(JSON.parse(bytes.toString()));
    if(proof.run===run && proof.decision===decision)return proof;
  }catch{return;}
}
export function methodText(value:unknown){
  const l=trainingLesson.parse(value);
  return ["Previous view: "+l.before,"Revised view: "+l.after,"Scope: "+l.boundary,
    "Invalid if: "+l.invalidIf,"Provisional until independently tested."].join("\n");
}
