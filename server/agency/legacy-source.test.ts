import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { digest, readCommittedMandate } from "./mandate-db.ts";
import { checkedSource, sourceVersion } from "./legacy-source.ts";

const path = fileURLToPath(import.meta.url);
const hash = digest(readFileSync(path, "utf8"));

it("accepts a metadata change only after checking the same file and content", () => {
  const current = sourceVersion(path, hash);
  expect(checkedSource(path, current)).toBe(current);
  const old = { ...current, ctime: current.ctime - 1n };
  const verified = checkedSource(path, old);
  expect(verified).toEqual(current);
  expect(checkedSource(path, verified)).toBe(verified);
  expect(() => checkedSource(path, { ...old, hash: digest("changed") })).toThrow(/changed outside/);
  expect(() => checkedSource(path, { ...old, identity: "another file" })).toThrow(/changed outside/);
});

it("does not adopt an unexpected source, missing file or directory", () => {
  const current = sourceVersion(path, hash);
  expect(checkedSource(path + ".missing", undefined)).toBeUndefined();
  expect(() => checkedSource(path, undefined)).toThrow(/changed outside/);
  expect(() => checkedSource(path + ".missing", current)).toThrow(/changed outside/);
  expect(() => checkedSource(fileURLToPath(new URL(".", import.meta.url)), current)).toThrow(/changed outside/);
});

const db = process.env.OMB_L4_AUDIT_DB;
it.runIf(db)("checks the original export against the committed SQLite baseline without writing it", () => {
  const { head } = readCommittedMandate(db!);
  if (!head.baseline) return;
  const original = db!.replace(/\.sqlite$/, ".json");
  const current = sourceVersion(original, head.baseline);
  const verified = checkedSource(original, { ...current, ctime: current.ctime - 1n });
  expect(verified?.hash === head.baseline).toBe(true);
  expect(checkedSource(original, verified)).toBe(verified);
});
