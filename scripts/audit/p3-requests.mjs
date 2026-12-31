import {isDeepStrictEqual as same} from 'node:util';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {recordedInvestment} from '../../server/testing/investment-experience.ts';
import {proofHash} from '../../server/agency/independence.ts';
import {seal} from './p3/blind.ts';
import {binding,requireProof} from './p3/native.ts';
import {experience,market,method} from './p3/evidence.ts';
import {initialTask,reviewTask,schema,instructions} from './p3/protocol.ts';
// Rebuild the exact request without calling a model. Do not cross the reveal
// boundary before the corresponding phase has been sealed.
const [id,phase]=process.argv.slice(2);
requireProof(/^round-[1-9][0-9]*$/.test(id),'unexpected round');
const root=join('.git/p3-evidence',id);
const read=(file)=>JSON.parse(readFileSync(file,'utf8'));
const ledger=process.env.OMB_L4_AUDIT_DB,book=recordedInvestment(ledger),b=binding(ledger,book.source),reg=read('scripts/audit/p3/'+id+'.json');
requireProof(['initial','review'].includes(phase) && same(b.route,reg.route),'mismatched route or phase');
const summary=read('scripts/audit/p3/'+id+'-results.json');
const iso=ms=>new Date(ms).toISOString();
requireProof(summary.round===id && summary.publishedAt===iso(read(join(root,'published.json')).checked) &&
  summary.revealedAt===iso(read(join(root,'revealed.json')).checked) &&
  summary.registration===summary.phases.initial.registration &&
  ['driver','model','effort'].every(k=>summary[k]===reg.route[k]),'publication mismatch');
requireProof(same(summary.phases[phase],seal(reg,phase)) &&
  same(summary.phases.initial,seal(reg,'initial')),'unsealed or changed response');
const entries=[],receipts=summary.receipts.filter(row=>row.phase===phase);
for(const [i,slot] of reg.order.entries()){
 const p=reg.windows.find(t=>t.window===slot.window),f=join(root,phase+'-'+i+'.json'),r=read(f);
 const extraData=phase==='review'?read(join(root,'initial-'+i+'.json')).answer:null;
 const data=phase==='initial'?market(p.start,p.close,p.cutoff,900):market(p.close,p.reveal,p.reviewCutoff,900);
 const revised=phase==='initial'&&slot.arm==='learned';
 const lesson=revised?await experience(book,p.cutoff):undefined;
 if(revised)requireProof(method(book,p.cutoff)===reg.codeHash,'method');
 let extra;
 for(const [n,ticket] of r.attempts.entries()){
  const task=phase==='initial'?initialTask(data.bars,p.cutoff,lesson,extra):reviewTask(extraData,data.bars[0],p.reviewCutoff);
  const request={model:b.route.model,reasoningEffort:b.route.effort,outputReserveTokens:2048,
    messages:[{role:'system',content:instructions},{role:'user',content:JSON.stringify({identity:b.identity,task})}],
    outputTokenParameter:'max_tokens',responseSchema:schema(phase)};
  requireProof(proofHash(request)===ticket.request && data.digest===r.data,'input hash mismatch');
  requireProof(same(receipts[entries.length],{...slot,phase,attempt:n+1,
    start:iso(ticket.started),end:iso(ticket.ended),inputDigest:ticket.request,responseDigest:ticket.response,
    receiptDigest:ticket.receipt,initDigest:ticket.init,sessionDigest:ticket.session,usage:ticket.usage,
    actualModel:ticket.actualModel,providerTurns:ticket.turns,error:ticket.error,invalid:ticket.invalid,
    steps:ticket.steps,usd:ticket.usd}),'public receipt mismatch');
  const reply=read(f+'.'+n+'.result');if(reply.choice)extra=reply.choice;
  entries.push(ticket.request);
 }
}
requireProof(entries.length===receipts.length,'unmatched receipt');
console.log(phase,entries.length,'rebuilt',proofHash(entries));
