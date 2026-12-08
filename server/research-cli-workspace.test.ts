import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { researchDataset, stageResearchDataset, researchSource } from "./research-cli-workspace.ts";

it("stages immutable training input and accepts only actual source from the task folder", () => {
  const root = mkdtempSync(join(tmpdir(), "omb-research-input-"));
  try {
    const raw = JSON.stringify({ bars: [{ close: 42 }] });
    const input = { dataset_id: randomUUID(), account_id: 1, training_cutoff: 100, data_hash: createHash("sha256").update(raw).digest("hex") };
    const dir = join(root,input.dataset_id), work = join(root,"work");
    mkdirSync(dir); mkdirSync(work);
    writeFileSync(join(dir,"dataset.json"),raw);
    writeFileSync(join(dir,"manifest.json"),JSON.stringify({...input,oos_included:false}));
    const file = researchDataset(input,undefined,root);
    stageResearchDataset(file,work,input);
    expect(() => researchSource(work,input)).toThrow("professional_research_source_missing");
    writeFileSync(join(work,"research.py"),"result = {}");
    expect(researchSource(work,input)).toBe("result = {}");
    expect(() => researchDataset({...input,account_id:2},undefined,root)).toThrow();
    expect(() => researchDataset(input,{account_id:1,instrument_id:"US_EQUITY/test"},root)).toThrow();
    chmodSync(join(work,"dataset.json"),0o600); writeFileSync(join(work,"dataset.json"),"changed");
    expect(() => researchSource(work,input)).toThrow("professional_research_input_changed");
    expect(readFileSync(file,"utf8")).toBe(raw);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
