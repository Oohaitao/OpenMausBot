import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {expect, it} from "vitest";

const read = (name: string) => readFileSync(new URL(name + ".json", import.meta.url));
const json = (name: string) => JSON.parse(read(name).toString());
const hash = (name: string) => createHash("sha256").update(read(name)).digest("hex");
const clock = json("clock"), plan = json("calendar");
const sec = (date: string) => Date.parse(date) / 1000;

it("verifies the UTC grid, committed calendars and minute boundaries independently", () => {
  expect(plan.clock).toBe(hash("clock"));
  for (const [name, sha] of Object.entries(plan.calendars)) expect(hash("../"+name)).toBe(sha);
  const a = sec(clock.startInclusive), b = sec(clock.endExclusive);
  expect(b).toBe(sec(clock.registeredAt) - sec(clock.registeredAt) % 60);
  expect(b - a).toBe(30 * 86400);
  const starts = Array.from({length: 43200}, (_, i) => a + i*60).filter(t => t%14400 === 0 && t+14400 <= b);
  expect(plan.windows.map((w: {start: string}) => sec(w.start))).toEqual(starts);
  expect(plan.edges.map((w: {minutes: number}) => w.minutes)).toEqual([(starts[0]-a)/60, (b-starts.at(-1)!)/60-240]);
});

it("checks every selected minute against prior input and settlement ranges, without old answers", () => {
  const prior = json("../p35/partition"), third = json("../p35/prospect-calendar");
  const spans: number[][] = [
    prior.historicalReserve.map(sec), [sec(prior.book.earliestLookback), sec(clock.endExclusive)],
    ...prior.development.map((w: {start: string; end: string}) => [sec(w.start),sec(w.end)+60]),
    ...json("../p3/round-1").windows.map((w: {start: number; reviewCutoff: number}) => [w.start,w.reviewCutoff+60]),
    ...json("../p35/reserve-clocks").starts.map((s: number) => [s,s+28800]),
    ...json("../p35/flow-clocks").starts.map((s: number) => [s,s+14400]),
    ...[...third.grid,...third.exclusion.ranges].map(w => [w.start,w.end+60]),
    ...plan.previous.minutes.map((s: number) => [s,s+60]), ...plan.previous.days.map((s: number) => [s,s+86400]),
  ];
  const seen = new Set<number>();
  for (const [a,b] of spans) for(let t = a; t < b; t+=60) seen.add(t);
  const eligible: string[] = [];
  for (const w of plan.windows) {
    const overlap = Array.from({length:240}, (_,i) => sec(w.start) + i*60).some(t => seen.has(t));
    expect(w.role === "excluded").toBe(overlap);
    expect(Boolean(w.reasons.length)).toBe(overlap);
    if (!overlap) eligible.push(w.start);
  }
  expect(plan.development).toEqual(eligible.slice(0,6));
  const rest = eligible.slice(6);
  expect(plan.M).toBe(rest.length);
  expect(plan.N).toBe(Math.min(12,rest.length));
  const chosen = rest.length<=12 ? rest : Array.from({length:12}, (_,i) => rest[Math.floor(i*(rest.length-1)/11)]);
  expect(plan.holdout).toEqual(chosen);
  expect(plan.windows.filter((w:{role:string}) => w.role==="holdout").map((w:{start:string}) => w.start)).toEqual(chosen);
});
