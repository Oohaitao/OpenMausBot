// A research record. No order, position or authority.
export type Baseline = {
  side:"long"|"short"; entry:number; stop:number; target:number; weight:number;
  until:number; holdBars:number;
  condition:{direction:"above"|"below";price:number;volumeOver?:number;buyerAbove?:number;buyerBelow?:number};
};
export type Payoff = {
  price:number;costBps:number;netRewardBps:number;lossBps:number;ratio:number|null;
  riskOnEquityBps:number;breakEvenProbability:number|null;
};
export type Pricing = {atClose:Payoff;atEntry:Payoff;stress:Payoff;delayCostBps:number;costBasis:string};
export type CloseEvidence = {closeAt:number;close:number;volume:number|null;buyer:number|null;visibleAt:number};
export type Opportunity = {
  id:string;version:number;product:string;namespace:string;asOf:number;
  decision:"wait"|"commit"|"act"|"update"|"abandon"|"invalidate"|"unresolved";
  state:"evaluating"|"waiting"|"committed"|"closed";
  gate:"new"|"met"|"missed"|"missing"|"expired"|"unchanged";
  reason:string;learn:string;invalidIf:string;repricing?:string;
  terms?:Baseline;previousVersion?:number;
  firstHit?:CloseEvidence;previousHit?:CloseEvidence;frozenAt?:number;
  pricing?:Pricing;previousPricing?:Pricing;
  issue?:string;
};
