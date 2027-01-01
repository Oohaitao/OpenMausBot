/** Two different questions at one clock. The lead's own reference has no effect on state. */
import {isDeepStrictEqual as same} from "node:util";
import {direct} from "./formation.ts";
import {ensure,hash} from "./site.ts";

export const referenceGuide=direct.replace("development_trade","development_reference")+
  "\nAt this cutoff give your own standalone reference decision under the mandate, using the usual complete decision format. This stage signs only a comparison for later audit. It never advances the trading clock, places a live order or changes the portfolio. Give one decision. Do not predict a later review.";
export const finalGuide=direct+
  "\nThis is the only decision that advances this event. reference is your own precommitted alternative at this exact cutoff. Its outcome is hidden. Independently decide under the same facts. Return the complete final decision, even if identical. Keep your reference choice unless a specific applicable amendment or a concrete error justifies a change. Never copy an invalid choice. Begin thesis with exactly one status and a period: Absent. if there is no amendment, Inapplicable. if its context is missing, Declined. if rejected, Unchanged. if already reflected, or Applied. if using the amendment to change a decision field. Explain why using the visible evidence, including which field actually changed. Never change a choice to show activity or satisfy a test.";
// Keep the last signed state and conditions. Never repeat prior narrative about the
// amendment in a later unamended question. Both stages see the same history.
export function facts(packet:Record<string,unknown>){
  const replay=packet.replay as {previous?:Record<string,unknown>[]};
  if(!replay?.previous)return packet;
  const previous=replay.previous.map(({thesis,counter,information,costOfActing,claim,...decision})=>decision);
  return {...packet,replay:{...replay,previous}};
}
export function stagePacket(packet:Record<string,unknown>){
  const {replay,instrument}=packet;
  ensure(packet.stage==="development_trade" && (replay as {mode?:string})?.mode==="projection","Invalid stage");
  return {stage:"development_reference",replay,instrument};
}

export function answer(raw:string){
  const value=JSON.parse(raw.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g,""));
  ensure(value && typeof value.action==="string" && typeof value.thesis==="string" &&
    typeof value.counter==="string" && typeof value.claim==="string","Incomplete reference");
  return value;
}
type Obj=Record<string,unknown>;
function canonical(v:unknown):unknown{
  if(v==null)return null;
  if(typeof v==="string" && /^-?\d+\.\d+$/.test(v))return v.replace(/0+$/,"").replace(/\.$/,"");
  if(typeof v==="object")return Object.fromEntries(Object.entries(v).filter(([,x])=>x!=null)
    .map(([k,x])=>[k,canonical(x)]));
  return v;
}
export function material(x:Obj){
  const {action,version,plan,next,quantity,worst,stop}=x;
  return canonical({action,version,plan,next,quantity,worst,stop});
}
export function changed(a:Obj,b:Obj,field:string){
  ensure(["action","next","trigger","quantity","worst","stop","take","expires","exit"].includes(field),
    "Not a decision field");
  const read=(x:Obj)=>canonical(x[field]??(x.plan as Obj|undefined)?.[field]);
  return !same(read(a),read(b));
}
export function analysisOf(reference:Obj,final:Obj,field?:string){
  const status=String(final.thesis).match(/^(Absent|Inapplicable|Declined|Unchanged|Applied)\.\s+\S/i)?.[1]
    ?.toLowerCase()??"unverified";
  return {status,changed:!same(material(reference),material(final)),
    linked:!!field && status==="applied" && changed(reference,final,field),
    referenceDigest:hash(material(reference)),finalDigest:hash(material(final))};
}
