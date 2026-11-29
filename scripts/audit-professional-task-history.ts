import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { Ajv } from "ajv";
import { professionalTaskSchema, PROFESSIONAL_TASK_MAX_BODY_BYTES, PROFESSIONAL_TASK_PROTOCOL } from "../server/professional-task.ts";

const summary: Record<string, { recorded: number; valid: number; bodyFits: number; schemaValid: number; largestBodyBytes: number }> = {};
const schemas = new Map<string, boolean>();
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line.trim()) continue;
  const { role, payload } = JSON.parse(line);
  const count = summary[role] ??= { recorded: 0, valid: 0, bodyFits: 0, schemaValid: 0, largestBodyBytes: 0 };
  count.recorded++;
  const wire = {
    protocol: PROFESSIONAL_TASK_PROTOCOL, task_id: "historical-transport-audit", role,
    complexity: role === "research" || role === "approval" ? "complex" : "normal",
    expected_model: payload.model || "historical-alias", messages: payload.messages,
    response_schema: payload.response_format?.json_schema?.schema,
    output_reserve_tokens: payload.max_completion_tokens ?? payload.max_tokens ?? 2048,
  };
  const parsed = professionalTaskSchema.safeParse(wire);
  if (!parsed.success) continue;
  count.valid++;
  const bytes = Buffer.byteLength(JSON.stringify(parsed.data), "utf8");
  count.bodyFits += bytes <= PROFESSIONAL_TASK_MAX_BODY_BYTES ? 1 : 0;
  count.largestBodyBytes = Math.max(count.largestBodyBytes, bytes);
  const key = createHash("sha256").update(JSON.stringify(parsed.data.response_schema)).digest("hex");
  if (!schemas.has(key)) {
    try { new Ajv({ strict: false, validateFormats: false }).compile(parsed.data.response_schema); schemas.set(key, true); }
    catch { schemas.set(key, false); }
  }
  count.schemaValid += schemas.get(key) ? 1 : 0;
}
console.log(JSON.stringify({ scope: "historical_transport_and_schema_only", roles: summary,
  distinctSchemas: schemas.size, validSchemas: [...schemas.values()].filter(Boolean).length }));
