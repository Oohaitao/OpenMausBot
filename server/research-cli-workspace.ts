import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, readFileSync, chmodSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { CLI_DIFFICULTIES } from "../shared/agent-cli-config.ts";

export const researchInputSchema = z.strictObject({
  dataset_id: z.uuid(), data_hash: z.string().regex(/^[a-f0-9]{64}$/),
  account_id: z.number().int().positive(), training_cutoff: z.number().int().positive(),
  difficulty: z.enum(CLI_DIFFICULTIES).optional(),
  previous_task_id: z.string().regex(/^[\w-]{1,128}$/).optional(),
  previous_code_hash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  repair_failure: z.enum(["PYTHON_CODE_INVALID","PYTHON_CODE_POLICY_REJECTED","PYTHON_INVALID_RESULT"]).optional(),
}).refine(value => Boolean(value.previous_task_id) === Boolean(value.previous_code_hash) && (!value.repair_failure || Boolean(value.previous_task_id)));
export type ResearchInput = z.infer<typeof researchInputSchema>;
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function researchDataset(input: ResearchInput, scope?: { account_id: number; instrument_id?: string }, root = process.env.RESEARCH_ARTIFACT_ROOT || "/app/data/research-experiments") {
  const directory = join(resolve(root), input.dataset_id);
  const file = join(directory, "dataset.json"), manifest = join(directory, "manifest.json");
  const fail = () => { throw new Error("professional_research_input_invalid"); };
  if (!existsSync(directory) || lstatSync(directory).isSymbolicLink() || !existsSync(file) || !existsSync(manifest)) return fail();
  if (!lstatSync(file).isFile() || !lstatSync(manifest).isFile() ||
      lstatSync(file).size > Number(process.env.RESEARCH_DATASET_MAX_MB || 256) * 1024 * 1024) return fail();
  const meta = JSON.parse(readFileSync(manifest, "utf8"));
  if (meta.dataset_id !== input.dataset_id || meta.data_hash !== input.data_hash ||
      meta.account_id !== input.account_id || meta.training_cutoff !== input.training_cutoff ||
      meta.oos_included !== false || input.training_cutoff > Date.now() / 1000 ||
      (scope ? meta.market_type !== "US_EQUITY" || scope.account_id !== input.account_id ||
        scope.instrument_id !== meta.instrument_id : (meta.market_type ?? "CRYPTO") !== "CRYPTO")) return fail();
  if (hash(readFileSync(file)) !== input.data_hash) return fail();
  return file;
}

export function stageResearchDataset(file: string, cwd: string, input: ResearchInput) {
  const target = join(cwd, "dataset.json");
  copyFileSync(file, target);
  if (hash(readFileSync(target)) !== input.data_hash) throw new Error("professional_research_input_invalid");
  chmodSync(target, 0o400);
}

export function researchSource(cwd: string, input: ResearchInput): string {
  const data = join(cwd, "dataset.json"), file = join(cwd, "research.py");
  if (!existsSync(data) || !lstatSync(data).isFile() || hash(readFileSync(data)) !== input.data_hash)
    throw new Error("professional_research_input_changed");
  if (!existsSync(file) || !lstatSync(file).isFile() || lstatSync(file).size === 0 || lstatSync(file).size > 30000)
    throw new Error("professional_research_source_missing");
  return readFileSync(file, "utf8");
}

/** A correction gets a writable copy of the verified previous source; the original receipt is immutable. */
export function stageResearchRevision(cwd: string, input: ResearchInput, code: string) {
  const raw = Buffer.from(code, "utf8");
  if (!input.previous_code_hash || raw.length === 0 || raw.length > 30000 || hash(raw) !== input.previous_code_hash)
    throw new Error("professional_research_previous_source_invalid");
  writeFileSync(join(cwd, "research.py"), raw, { mode: 0o600, flag: "wx" });
}
