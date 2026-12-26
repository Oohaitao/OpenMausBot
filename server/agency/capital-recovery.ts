import type { Observation } from "../../shared/agency.ts";
import type { RepairChange } from "../../shared/telegram.ts";

type Balance=Observation["portfolio"];
type Market={status?:string;coverage_complete?:boolean;missing_scopes?:string[];observed_scopes?:string[]};
type Reading={status?:string;observed_at?:number;received_at?:number;count?:number};
type Coverage={
  pool_markets?:string[];
  pool_market_coverage?:Record<string,Market>;
  market_coverage?:Record<string,Reading>;
};
const equityFields=new Set(["venue_reported_equity","venue_reported_actual_equity","venue_reported_available",
  "venue_reported_margin","venue_reported_maintenance_margin","venue_reported_unrealized_pnl"]);
const names=(items:string[])=>JSON.stringify([...new Set(items)].sort());
const identities=(balance:Balance)=>balance.accounts.map((a:{id:number;market?:string;mode?:string})=>
  JSON.stringify([a.id,a.market,a.mode])).sort();
const seconds=(value:unknown):value is number=>typeof value==="number" && Number.isSafeInteger(value) && value>0;
const amount=(value:unknown)=>(typeof value==="string" && value.trim()!=="" || typeof value==="number") && Number.isFinite(Number(value));
const count=(n:unknown):n is number=>typeof n==="number" && Number.isSafeInteger(n) && n>=0;

export function capitalRecovery(original:Observation|undefined, balance:Balance & Coverage, pool:string,
    check:RepairChange["check"],since:number,now:number){
  const stop=(reason:string)=>({ok:false,complete:false,reason});
  const old=original?.portfolio;
  if(!original || !old || original.scope.pool!==pool || old.pool!==pool || balance.pool!==pool ||
    !old.venue || old.venue!==balance.venue || !Array.isArray(old.accounts) || !old.accounts.length ||
    !Array.isArray(balance.accounts) || old.accounts.some(a=>!Number.isSafeInteger(a.id)) ||
    JSON.stringify(identities(old))!==JSON.stringify(identities(balance)))return stop("scope_mismatch");
  const markets=old.accounts.map((a:{id:number;market?:string})=>a.market??"");
  const product=original.instruments.find(i=>i.product.id===check.product)?.product;
  if(markets.includes("") || check.product && (!product || !markets.includes(product.market) || product.venue!==old.venue))
    return stop("market_mismatch");
  if(balance.status!=="AVAILABLE" || balance.account_status!=="NORMAL" || !Array.isArray(balance.blockers) ||
    balance.blockers.includes("CAPITAL_READ_FAILED") || balance.read_error)return stop("unavailable");
  const at=balance.balance_observed_at, received=balance.balance_received_at, checked=balance.checked_at;
  if(!seconds(at) || !seconds(received) || !seconds(since) || !seconds(now) || !seconds(original.as_of) ||
    at<since || at<=original.as_of || at>received || received>now || now-at>120)return stop("stale");
  // A legacy AVAILABLE reading has no independently identified market scopes.
  if(!Array.isArray(balance.pool_markets) || !balance.pool_markets.every(s=>typeof s==="string") ||
    names(markets)!==names(balance.pool_markets) || !balance.pool_market_coverage || !balance.market_coverage)
    return stop("coverage_unknown");
  if(!seconds(checked) || checked<received || checked>now || balance.time_unit!=="UTC_SECONDS" ||
    balance.freshness!=="FRESH" || !seconds(balance.valid_until) || balance.valid_until<now ||
    balance.coverage_status!=="COMPLETE" && balance.coverage_status!=="PARTIAL")return stop("stale");
  const detail=balance.market_coverage;
  const equity=detail.account_equity;
  if(equity?.status!=="AVAILABLE" || equity.observed_at!==at || equity.received_at!==received ||
    !["venue_reported_equity","venue_reported_available","venue_reported_margin"].every(k=>amount(balance[k])))
    return stop("balance_missing");
  const allCovered=balance.coverage_complete===true && balance.coverage_status==="COMPLETE" &&
    !balance.blockers.length && Array.isArray(balance.unobserved_markets) && !balance.unobserved_markets.length &&
    markets.every(m=>{
      const part=balance.pool_market_coverage![m];
      return part?.status==="COMPLETE" && part.coverage_complete===true && part.missing_scopes?.length===0 &&
        Array.isArray(part.observed_scopes) && part.observed_scopes.length>0 &&
        part.observed_scopes.every(scope=>scope==="BINANCE_PORTFOLIO_MARGIN_ACCOUNT"?m==="CRYPTO":
          typeof scope==="string" && detail[scope.toLowerCase()]?.status==="AVAILABLE") &&
        (m!=="CRYPTO" || balance.position_scope!=="BINANCE_UM" ||
          ["binance_spot","binance_coin_m","binance_cross_margin"].every(key=>detail[key]?.status==="AVAILABLE"));
    });
  const observed=(r:Reading|undefined)=>r?.status==="AVAILABLE" && seconds(r.observed_at) &&
    r.observed_at>=since && r.observed_at<=checked && now-r.observed_at<=120;
  const positions=detail.binance_um_positions, regular=detail.binance_um_regular_orders, algo=detail.binance_um_algo_orders;
  const complete=allCovered && Array.isArray(balance.positions) && Array.isArray(balance.orders) &&
    Object.values(detail).every(observed) && (balance.position_scope!=="BINANCE_UM" ||
      observed(positions) && positions.count===balance.positions.length && observed(regular) && observed(algo) &&
      count(regular.count) && count(algo.count) && regular.count+algo.count===balance.orders.length);
  const field=check.field;
  if(field && equityFields.has(field)){
    if(!amount(balance[field]) || balance.balance_scope!=="BINANCE_PORTFOLIO_MARGIN_ACCOUNT" ||
      !balance.pool_market_coverage.CRYPTO?.observed_scopes?.includes(balance.balance_scope) ||
      product && product.market!=="CRYPTO")return stop("field_missing");
    return {ok:true,complete,reason:complete?"complete":"balance_only"};
  }
  if(field && !["orders","positions","coverage_complete","status"].includes(field))return stop("unsupported_field");
  return complete?{ok:true,complete,reason:"complete"}:stop("coverage_incomplete");
}
