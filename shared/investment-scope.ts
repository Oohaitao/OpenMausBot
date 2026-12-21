import type { Catalog, Pool, Product } from "./agency.ts";

// The owner selects an underlying asset. A quote, experiment or intent names
// a concrete contract. Never infer a share price from an equity perpetual.
export function assetCode(p: Product) {
  const base = p.base || p.underlying?.split("/").at(-1);
  if(!base && p.market==="US_EQUITY")return "";
  return (base || p.symbol.split(":").at(-1)!.replace(/USDT$/i,"")).trim().toUpperCase();
}
export const assetKey = (p: Product) => assetCode(p) ? p.market + "/" + assetCode(p) : "";
export const matchesPool = (p: Product, pool: Pool) => pool.markets.includes(p.market);
export function listedProducts(catalog: Catalog, pool: Pool, ids: string[]) {
  return catalog.products.filter(p => matchesPool(p,pool) && ids.includes(assetKey(p)));
}

// A directory row represents the underlying market. Execution and explicit product searches keep venue IDs.
export function marketDirectory(products:Product[], pool:Pool) {
  const chosen=new Map<string,Product>();
  const priority=(p:Product)=>p.venue===pool.venue?2:p.venue==="binance"?1:0;
  for(const p of products){
    const key=p.market==="CRYPTO"?[p.market,p.series||assetCode(p),p.kind,p.multiplier??1].join("/"):p.id;
    const current=chosen.get(key);
    if(!current || priority(p)>priority(current))chosen.set(key,p);
  }
  return Array.from(chosen.values());
}

export function researchScope(catalog: Catalog, poolId: string, ids: string[], requested: string[]) {
  const pool = catalog.pools.find(p => p.id === poolId);
  if (!pool) throw new Error("未找到该资金池，请重新选择。");
  const allowed = ids.length ? listedProducts(catalog,pool,ids) : catalog.products.filter(p => matchesPool(p,pool));
  if (ids.length && !allowed.length) throw new Error("本资金池没有可用的名单产品，请检查交易名单或切换资金池。");
  if (requested.some(id => !allowed.some(p => p.id === id))) {
    throw new Error("指定产品不在当前资金池的可研究范围内，请核对交易名单和产品目录。");
  }
  // An empty preference means discovery. Never expand it into hundreds of snapshots.
  return requested.length ? requested : ids.length ? allowed.map(p => p.id) : [];
}
