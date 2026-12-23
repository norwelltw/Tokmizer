#!/usr/bin/env node
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
process.env.TOKMIZER_DEV = "1";
if (!process.env.TOKMIZER_FILTERS_DIR) {
  process.env.TOKMIZER_FILTERS_DIR = new URL("../filters", import.meta.url).pathname;
}
const usage = (message) => {
  console.error(`replay-bench: ${message}`);
  process.exit(2);
};
let values;
try {
  ({ values } = parseArgs({ options: { db: { type: "string" }, engine: { type: "string" }, files: { type: "string" } } }));
} catch (error) {
  usage(error.message);
}
for (const [name, value] of Object.entries(values)) if (!value) usage(`--${name} needs a value`);
const corpus = values.db;
if (corpus && !existsSync(corpus)) usage(`no such file: ${corpus}`);
let sandbox;
if (corpus) {
  sandbox = mkdtempSync(join(tmpdir(), "tkr-replay-home-"));
  process.on("exit", () => rmSync(sandbox, { recursive: true, force: true }));
  Object.assign(process.env, { HOME: sandbox, USERPROFILE: sandbox, TOKMIZER_BASE_URL: "http://127.0.0.1:9", TOKMIZER_NETWORK: "0" });
}
const engine = values.engine;
const { extractBashRuns, aggregateReplay, processOutput } = await import(engine ? pathToFileURL(resolve(engine)).href : "../dist/index.js");

async function replayCorpus(file) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  const write = "(case sub when 0 then 2 else 1.25 end)";
  const injected = `tok*${write}+tok*0.1*carry`;
  const total = db.prepare("select sum(inp+cw1h*2+(cw-cw1h)*1.25+cr*0.1+out*5) as uc from req").get().uc;
  const units = (uc) => `${((uc ?? 0) / 1e6).toFixed(2)} M UC`;
  const share = (uc) => `${((100 * (uc ?? 0)) / total).toFixed(2)}% of total`;
  console.log(`total ${units(total)}`);
  const results = db.prepare(`select sum(${injected}) as uc from res`).get().uc;
  console.log(`tool results ${units(results)} (${share(results)})`);
  for (const row of db.prepare(`select kind, sum(${injected}) as uc from att group by kind order by uc desc limit 12`).all()) {
    console.log(`${row.kind} ${units(row.uc)} (${share(row.uc)})`);
  }
  const rows = db.prepare(
    `select input, text, carry, ${write} as write from res where tool = 'Bash' and err = 0 and instr(text, '[tkr restore') = 0 and instr(text, '[tkr:') = 0`
  );
  const filters = new Map();
  let replayed = 0;
  let changed = 0;
  let grew = 0;
  let saved = 0;
  let skipped = 0;
  let small = 0;
  let smallSaved = 0;
  for (const row of rows.iterate()) {
    let command;
    try {
      command = JSON.parse(row.input).command;
    } catch {
      command = null;
    }
    if (typeof command !== "string" || !row.text) {
      skipped++;
      continue;
    }
    replayed++;
    const result = await processOutput(command, row.text, null, { exitCode: 0 });
    if (result.output === row.text) continue;
    changed++;
    if (result.output.length > row.text.length) grew++;
    const gain = ((row.text.length - result.output.length) / 2.13) * (row.write + 0.1 * row.carry);
    saved += gain;
    if (Buffer.byteLength(row.text) < 1024) {
      small++;
      smallSaved += gain;
    }
    const id = result.filterId ?? "none";
    filters.set(id, (filters.get(id) ?? 0) + gain);
  }
  console.log("");
  console.log(`engine: ${replayed} bash outputs replayed, ${changed} changed, ${grew} grew, ${skipped} skipped (unreadable input or empty)`);
  console.log(`saved ${units(saved)} (${share(saved)})`);
  console.log(`of which under 1024 bytes (ignored by PostToolUse): ${units(smallSaved)} in ${small} outputs`);
  for (const [id, gain] of [...filters].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(`${id} ${units(gain)}`);
}

if (corpus) {
  await replayCorpus(corpus);
  process.exit(0);
}

const LIMIT = values.files ? Number(values.files) : 25;

const root = join(homedir(), ".claude", "projects");
const files = [];
for (const dir of readdirSync(root)) {
  const d = join(root, dir);
  let entries = [];
  try {
    entries = readdirSync(d).filter((f) => f.endsWith(".jsonl"));
  } catch {
    continue;
  }
  for (const f of entries) files.push(join(d, f));
}
files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
const picked = files.slice(0, LIMIT);

const outcomes = [];
for (const fp of picked) {
  let runs = [];
  try {
    runs = extractBashRuns(readFileSync(fp, "utf8"));
  } catch {
    continue;
  }
  for (const r of runs) {
    const rawBytes = Buffer.byteLength(r.output);
    if (!rawBytes) continue;
    const res = await processOutput(r.command, r.output, null, { exitCode: 0 });
    outcomes.push({
      command: r.command,
      rawBytes,
      filteredBytes: res.filteredBytes,
      filterId: res.filterId
    });
  }
}

const report = aggregateReplay(outcomes);
console.log(`replay: ${report.totals.runs} bash runs from ${picked.length} transcripts`);
console.log(
  `routed: ${report.totals.routedPct.toFixed(1)}% · saved ${report.totals.savedTokens} tok · unrouted raw ${report.totals.lostTokens} tok`
);
console.log("");
console.log("label                          runs routed  rawTok  savedTok  lostTok");
for (const r of report.rows.slice(0, 25)) {
  console.log(
    `${r.label.padEnd(30).slice(0, 30)} ${String(r.runs).padStart(4)} ${String(r.routed).padStart(6)} ${String(r.rawTokens).padStart(7)} ${String(r.savedTokens).padStart(9)} ${String(r.lostTokens).padStart(8)}`
  );
}
console.log("");
console.log("note: transcripts carry no exit codes, replay assumes success (keep-failures paths not exercised)");
