#!/usr/bin/env node
// Idempotent configuration script for the Investment Department org topology.
// Defaults to --dry-run; writes only when --apply is explicitly passed.
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const DEFAULT_BOTS_FILE = "/var/lib/openmausbot/.openmausbot/bots.json";

const INVESTMENT_DEPARTMENT = "投资部";
const ENGINEERING_DEPARTMENT = "工程运维部";

const BOT_IDS = {
  vp: "1087aacb-f2fb-4fa4-aa98-2c50d286501b",
  investChief: "4cdd601e-b9af-426f-8f15-46cef6ed1207",
  intelSpecialist: "5b86b511-a653-526f-adb2-a28193a26f0b",
  engChief: "c94f93c3-fd48-40cf-b304-e636346f8f06",
  marketScout: "market-scout",
};

const LIGHTWEIGHT_SCOUT_MODELS = new Set(["gpt-6-luna", "gemini-4-hydrogen", "grok-4.7"]);
const FORBIDDEN_MODELS = new Set(["gpt-6-astra", "gpt-6.2-astra", "gemini-4-carbon"]);

const MARKET_SCOUT_SOUL = [
  "You are the Market Scout in Haitao's Investment Department. Your sole job is lightweight, read-only market triage.",
  "",
  "Inspect compact frozen evidence (price move, OI delta, funding delta, taker buy ratio, verified catalysts, and active data gaps). Decide only whether the Investment Lead should wake up for full analysis.",
  "",
  "Hard boundaries:",
  "- Read-only only. Use no heavy tools, never propose trades, never edit monitors, never mutate portfolio state, and never call engineering directly.",
  "- Escalate only for material regime changes, verified breaking catalysts, open-position risk changes, or confirmed data gaps.",
  "- Cite only verbatim evidence refs from the provided snapshot. Never invent numbers or causes.",
  '- Stay on approved lightweight models only. Return strict JSON with verdict ("quiet" or "escalate"), summaryEn (<=3 concise English lines), optional escalationReason, citedRefs, and modelTier ("lightweight").',
  "- Continue under your original bot ID (market-scout). Report to the Investment Lead (4cdd601e). Keep internal notes in English and owner-facing summaries in Chinese when asked.",
].join("\n");

const DEFAULT_SCOUT_MODEL = {
  instanceId: "antigravity",
  model: "gemini-4-hydrogen",
  variant: "low",
};

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function deterministicUuid(seed) {
  const h = sha256Hex(seed);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function parseArgs(argv) {
  let file = DEFAULT_BOTS_FILE;
  let apply = false;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      apply = false;
    } else if (arg === "--apply") {
      apply = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--file") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing path after --file");
      file = next;
      i += 1;
    } else if (arg.startsWith("--file=")) {
      file = arg.slice("--file=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { file, apply, json };
}

function summarizeModel(modelSelection) {
  if (!modelSelection || typeof modelSelection !== "object") return null;
  return {
    instanceId: modelSelection.instanceId ?? null,
    model: modelSelection.model ?? null,
    variant: modelSelection.variant ?? null,
  };
}

function mergeManagedSections(existing, required) {
  const out = [];
  const seen = new Set();
  for (const raw of [...(Array.isArray(existing) ? existing : []), ...required]) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function arraysEqual(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  return a.every((v, idx) => v === b[idx]);
}

function applyOrgPatch(bots) {
  if (!Array.isArray(bots)) {
    throw new Error("bots.json must contain a top-level JSON array");
  }

  const byId = new Map(bots.map((bot) => [bot?.id, bot]));
  for (const [role, id] of Object.entries(BOT_IDS)) {
    if (role === "marketScout") continue;
    if (!byId.has(id)) {
      throw new Error(`Required original bot missing from bots.json: ${role} (${id})`);
    }
  }

  const changes = [];
  const nextBots = bots.map((bot) => structuredClone(bot));
  const nextById = new Map(nextBots.map((bot) => [bot.id, bot]));

  const updateOrgFields = (id, patchFn) => {
    const bot = nextById.get(id);
    const before = {
      section: bot.section ?? null,
      chiefOfStaff: bot.chiefOfStaff ?? null,
      managedSections: Array.isArray(bot.managedSections) ? [...bot.managedSections] : null,
    };
    const fieldDiffs = patchFn(bot);
    if (Object.keys(fieldDiffs).length > 0) {
      changes.push({
        action: "update",
        id: bot.id,
        name: bot.name,
        preservedModel: summarizeModel(bot.modelSelection),
        before,
        changes: fieldDiffs,
      });
    } else {
      changes.push({
        action: "noop",
        id: bot.id,
        name: bot.name,
        preservedModel: summarizeModel(bot.modelSelection),
      });
    }
  };

  updateOrgFields(BOT_IDS.vp, (bot) => {
    const diffs = {};
    if (bot.chiefOfStaff !== true) {
      bot.chiefOfStaff = true;
      diffs.chiefOfStaff = true;
    }
    const desired = mergeManagedSections(bot.managedSections, [
      INVESTMENT_DEPARTMENT,
      ENGINEERING_DEPARTMENT,
    ]);
    if (!arraysEqual(bot.managedSections, desired)) {
      bot.managedSections = desired;
      diffs.managedSections = desired;
    }
    return diffs;
  });

  updateOrgFields(BOT_IDS.investChief, (bot) => {
    const diffs = {};
    if (bot.section !== INVESTMENT_DEPARTMENT) {
      bot.section = INVESTMENT_DEPARTMENT;
      diffs.section = INVESTMENT_DEPARTMENT;
    }
    if (bot.chiefOfStaff !== true) {
      bot.chiefOfStaff = true;
      diffs.chiefOfStaff = true;
    }
    return diffs;
  });

  updateOrgFields(BOT_IDS.intelSpecialist, (bot) => {
    const diffs = {};
    if (bot.section !== INVESTMENT_DEPARTMENT) {
      bot.section = INVESTMENT_DEPARTMENT;
      diffs.section = INVESTMENT_DEPARTMENT;
    }
    if (bot.chiefOfStaff !== false) {
      bot.chiefOfStaff = false;
      diffs.chiefOfStaff = false;
    }
    return diffs;
  });

  updateOrgFields(BOT_IDS.engChief, (bot) => {
    const diffs = {};
    if (bot.section !== ENGINEERING_DEPARTMENT) {
      bot.section = ENGINEERING_DEPARTMENT;
      diffs.section = ENGINEERING_DEPARTMENT;
    }
    if (bot.chiefOfStaff !== true) {
      bot.chiefOfStaff = true;
      diffs.chiefOfStaff = true;
    }
    return diffs;
  });

  const existingScout = nextById.get(BOT_IDS.marketScout);
  const desiredSoulHash = sha256Hex(MARKET_SCOUT_SOUL);
  if (!existingScout) {
    const scoutRecord = {
      id: BOT_IDS.marketScout,
      threadId: deterministicUuid("openmausbot:thread:market-scout"),
      name: "盘面哨兵",
      title: "盘面异动初筛与轻量巡查",
      description:
        "以轻量模型快速初筛盘面异动、量仓与主动成交变化，仅在满足升级条件时向投资负责人汇报，不持有交易与监控写权限。",
      soul: MARKET_SCOUT_SOUL,
      soulHash: desiredSoulHash,
      notifications: false,
      robotVisualRole: "assistant",
      color: "teal",
      unread: false,
      modelSelection: { ...DEFAULT_SCOUT_MODEL },
      resumeCursors: {},
      createdAt: Date.now(),
      tasks: [],
      autoApprove: false,
      section: INVESTMENT_DEPARTMENT,
      chiefOfStaff: false,
    };
    nextBots.push(scoutRecord);
    changes.push({
      action: "create",
      id: scoutRecord.id,
      name: scoutRecord.name,
      modelSelection: summarizeModel(scoutRecord.modelSelection),
      section: scoutRecord.section,
      chiefOfStaff: scoutRecord.chiefOfStaff,
      soulHash: scoutRecord.soulHash,
    });
  } else {
    const diffs = {};
    if (existingScout.section !== INVESTMENT_DEPARTMENT) {
      existingScout.section = INVESTMENT_DEPARTMENT;
      diffs.section = INVESTMENT_DEPARTMENT;
    }
    if (existingScout.chiefOfStaff !== false) {
      existingScout.chiefOfStaff = false;
      diffs.chiefOfStaff = false;
    }
    const existingModelName = String(existingScout.modelSelection?.model ?? "").toLowerCase();
    if (!existingScout.modelSelection || FORBIDDEN_MODELS.has(existingModelName)) {
      existingScout.modelSelection = { ...DEFAULT_SCOUT_MODEL };
      diffs.modelSelection = summarizeModel(existingScout.modelSelection);
    } else if (!LIGHTWEIGHT_SCOUT_MODELS.has(existingModelName)) {
      diffs.modelWarning = `non_allowlisted_scout_model:${existingScout.modelSelection.model}`;
    }
    if (Object.keys(diffs).length > 0) {
      changes.push({
        action: "update",
        id: existingScout.id,
        name: existingScout.name,
        preservedModel: summarizeModel(existingScout.modelSelection),
        changes: diffs,
      });
    } else {
      changes.push({
        action: "noop",
        id: existingScout.id,
        name: existingScout.name,
        preservedModel: summarizeModel(existingScout.modelSelection),
      });
    }
  }

  const changedCount = changes.filter((c) => c.action === "update" || c.action === "create").length;
  return { nextBots, changes, changedCount };
}

function writeAtomic(targetPath, data) {
  const tmpPath = join(dirname(targetPath), `.bots.json.tmp.${process.pid}`);
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  renameSync(tmpPath, targetPath);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const raw = JSON.parse(readFileSync(opts.file, "utf8"));
  const { nextBots, changes, changedCount } = applyOrgPatch(raw);

  if (opts.apply && changedCount > 0) {
    writeAtomic(opts.file, nextBots);
  }

  const report = {
    mode: opts.apply ? "apply" : "dry-run",
    file: opts.file,
    originalCount: raw.length,
    resultCount: nextBots.length,
    changedCount,
    wroteFile: opts.apply && changedCount > 0,
    changes,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`Mode: ${report.mode} | File: ${report.file}`);
  console.log(
    `Bots: ${report.originalCount} -> ${report.resultCount} | Changes: ${report.changedCount} | Wrote: ${report.wroteFile}`,
  );
  for (const c of report.changes) {
    console.log(JSON.stringify(c));
  }
}

main();
