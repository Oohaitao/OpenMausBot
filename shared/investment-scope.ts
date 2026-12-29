import type { Catalog, Pool, Product } from "./agency.ts";

export const periods:Record<string,number>={"1m":60,"3m":180,"5m":300,"15m":900,"1h":3600,"4h":14400,"1d":86400};

export function assetCode(p: Product) {
  const base = p.base || p.underlying?.split("/").at(-1);
  if(!base && p.market==="US_EQUITY")return "";
  return (base || p.symbol.split(":").at(-1)!.replace(/USDT$/i,"")).trim().toUpperCase();
}
export const assetKey = (p: Product) => assetCode(p) ? p.market + "/" + assetCode(p) : "";
export const matchesPool = (p: Product, pool: Pool) => pool.markets.includes(p.market);
// Legacy asset entries span venues. A contract selection never grants sibling products.
export function listedProduct(p:Product, ids:readonly string[], pool?:Pool) {
  return ids.includes(assetKey(p)) || ids.includes(p.id) && (!pool?.venue || pool.venue===p.venue);
}
export function listedAssets(ids:readonly string[], products:Product[]) {
  const assets=new Set(ids.filter(id=>id.split("/").length===2));
  for(const p of products)if(ids.includes(p.id) && assetKey(p))assets.add(assetKey(p));
  return assets;
}
export function listedProducts(catalog: Catalog, pool: Pool, ids: string[]) {
  return catalog.products.filter(p => matchesPool(p,pool) && listedProduct(p,ids,pool));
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
  if (!pool) throw new Error("未找到该交易账户，请重新选择。");
  const allowed = ids.length ? listedProducts(catalog,pool,ids) : catalog.products.filter(p => matchesPool(p,pool));
  if (ids.length && !allowed.length) throw new Error("当前交易账户没有匹配产品，请检查名单和交易场所。");
  if (requested.some(id => !allowed.some(p => p.id === id))) {
    throw new Error("指定产品不在当前交易账户的可选范围内，请核对交易名单和产品目录。");
  }
  // An empty preference means discovery. Never expand it into hundreds of snapshots.
  return requested.length ? requested : ids.length ? allowed.map(p => p.id) : [];
}
