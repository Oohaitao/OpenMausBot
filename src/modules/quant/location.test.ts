import {expect,it} from "vitest";
import type {Product} from "../../../shared/agency";
import {marketDirectory} from "../../../shared/investment-scope";
import {tradingDestination} from "./location";

it("routes old bookmarks into the single signal workspace and lists BTC once per compatible contract",()=>{
  expect(tradingDestination("#quant/signals?market=US_EQUITY","/")).toBe("/trade#signals?market=US_EQUITY");
  const items=["binance","hyperliquid"].map(venue=>({id:venue,market:"CRYPTO",base:"BTC",symbol:"BTC",venue,kind:"PERPETUAL",currency:"USD"} as Product));
  expect(marketDirectory(items,{id:"one",markets:["CRYPTO"],bound:true,venue:"hyperliquid",accounts:[]})).toEqual([items[1]]);
});
