import { readFile, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeConfigText } from "../config-backup";
import { isJsonObject, resolveConfigPath, writeTextPreserving, type JsonObject } from "../hook-config";
import { claudeManagedFiles } from "../hooks-host/pre-tool-rewrite";
import { parseJsonText } from "../json-text";
import { oneLine } from "../one-line";
import { tokmizerHome } from "../paths";
import { projectScope, real } from "./repo";

export type Change = { path: string[]; value: unknown; append?: boolean };
export type Plan = { id: string; title: string; file: string; changes: Change[]; detail: string[]; tradeoff: string };
export type Offer = { id: string; title: string; plan?: Plan; reason?: string };

export type SettingsView = {
  userFile: string;
  localFile: string | null;
  roots: string[];
  layers: JsonObject[];
  env: (name: string) => string | undefined;
  get: (key: string) => unknown;
};

type Applied = { path: string[]; value: unknown; append?: boolean; had: boolean; previous?: unknown; createdParent: boolean };
type Journal = { id: string; file: string; before: string | null; after: string; changes: Applied[] };

export async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function parse(text: string | null): JsonObject | null {
  if (text === null || text.trim() === "") return {};
  try {
    const value = parseJsonText(text);
    return isJsonObject(value) ? value : null;
  } catch {
    return null;
  }
}

export async function loadSettings(configDir: string, cwd: string, home: string, env: NodeJS.ProcessEnv): Promise<SettingsView> {
  const userFile = join(configDir, "settings.json");
  const inHome = real(cwd) === real(home) || real(join(cwd, ".claude")) === real(configDir);
  const scope = projectScope(cwd, home);
  const localFile = inHome ? null : join(scope.local, ".claude", "settings.local.json");
  const project = [real(cwd), scope.local].flatMap((dir) => [join(dir, ".claude", "settings.local.json"), join(dir, ".claude", "settings.json")]);
  const files = [...new Set([join(configDir, "remote-settings.json"), ...claudeManagedFiles(), ...(localFile ? [localFile, ...project] : []), userFile])];
  const layers: JsonObject[] = [];
  for (const file of files) layers.push(parse(await readText(file).catch(() => null)) ?? {});
  return {
    userFile,
    localFile,
    roots: scope.roots,
    layers,
    env: (name) => {
      if (env[name] !== undefined && env[name] !== "") return env[name];
      for (const layer of layers) {
        const value = isJsonObject(layer.env) ? layer.env[name] : undefined;
        if (value !== undefined) return String(value);
      }
      return undefined;
    },
    get: (key) => layers.find((layer) => layer[key] !== undefined)?.[key]
  };
}

export function previewPlan(plan: Plan): string {
  const lines = [plan.title, `File: ${resolveConfigPath(plan.file)}`];
  for (const c of plan.changes) lines.push(`  ${c.append ? "add to" : "set"} ${c.path.join(".")} ${c.append ? "" : "= "}${JSON.stringify(c.value)}`);
  lines.push(...plan.detail, `Trade-off: ${plan.tradeoff}`, "Takes effect in the next Claude Code session. Undo with: tkr context --undo " + plan.id);
  return `${lines.map(oneLine).join("\n")}\n`;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function serialize(data: JsonObject, previous: string | null): string {
  const indent = /^([ \t]+)"/m.exec(previous ?? "")?.[1] ?? 2;
  return `${JSON.stringify(data, null, indent)}\n`;
}

function journalFile(): string {
  return join(tokmizerHome(), "context-settings.json");
}

function isRecord(value: unknown): boolean {
  return isJsonObject(value) && typeof value.file === "string" && Array.isArray(value.changes);
}

async function readJournal(): Promise<Journal[] | null> {
  const text = await readText(journalFile());
  if (text === null) return [];
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) && value.every(isRecord) ? (value as Journal[]) : null;
  } catch {
    return null;
  }
}

function unreadableJournal(): string {
  return `${journalFile()} is unreadable; fix or delete it. Nothing changed.`;
}

async function writeJournal(records: Journal[]): Promise<void> {
  if (!(await writeTextPreserving(journalFile(), `${JSON.stringify(records, null, 2)}\n`))) throw new Error(`could not write ${journalFile()}`);
}

function mutate(data: JsonObject, change: Change): Applied | string {
  const [first, second] = change.path as [string, string?];
  let target = data;
  let key = first;
  let createdParent = false;
  if (second !== undefined) {
    if (data[first] === undefined) {
      data[first] = {};
      createdParent = true;
    }
    if (!isJsonObject(data[first])) return `"${first}" is not an object`;
    target = data[first] as JsonObject;
    key = second;
  }
  const had = target[key] !== undefined;
  if (change.append) {
    const list = target[key] ?? [];
    if (!Array.isArray(list)) return `"${key}" is not a list`;
    target[key] = [...list, change.value];
    return { ...change, had, createdParent };
  }
  const previous = target[key];
  target[key] = change.value;
  return { ...change, had, previous, createdParent };
}

export async function applyPlan(plan: Plan, expected: string | null): Promise<string | null> {
  const data = parse(expected);
  if (!data) return `${plan.file} is not valid JSON; fix it first. Nothing changed.`;
  const changes: Applied[] = [];
  for (const change of plan.changes) {
    const done = mutate(data, change);
    if (typeof done === "string") return `${plan.file}: ${done}. Nothing changed.`;
    changes.push(done);
  }
  const after = serialize(data, expected);
  const moved = `${plan.file} changed while you were deciding. Nothing changed; run the command again.`;
  if ((await readText(plan.file)) !== expected) return moved;
  const records = await readJournal();
  if (!records) return unreadableJournal();
  await writeJournal([...records, { id: plan.id, file: plan.file, before: expected, after, changes }]);
  const intact = (await readText(plan.file)) === expected;
  if (intact && (await writeConfigText(plan.file, after, expected ?? undefined))) return null;
  await writeJournal(records);
  if (!intact) return moved;
  return `Could not write ${plan.file}. Nothing changed.`;
}

function revert(data: JsonObject, change: Applied): boolean {
  const [first, second] = change.path as [string, string?];
  const target = second === undefined ? data : data[first];
  if (!isJsonObject(target)) return false;
  const key = second ?? first;
  if (change.append) {
    const list = target[key];
    const at = Array.isArray(list) ? list.findIndex((item) => same(item, change.value)) : -1;
    if (at < 0) return false;
    (list as unknown[]).splice(at, 1);
    if (!change.had && (list as unknown[]).length === 0) delete target[key];
  } else {
    if (!same(target[key], change.value)) return false;
    if (change.had) target[key] = change.previous;
    else delete target[key];
  }
  if (change.createdParent && Object.keys(target).length === 0) delete data[first];
  return true;
}

type Undone = { line: string; ok: boolean };

async function undoRecord(record: Journal): Promise<Undone> {
  const { id, file } = record;
  const failed = (reason: string): Undone => ({ line: `${id}: ${reason}`, ok: false });
  const target = resolveConfigPath(file);
  const text = await readText(file);
  if (text === null) {
    if (!existsSync(dirname(target))) return failed(`${file} not found, nothing reverted. If its folder moved, remove ${record.changes.map((c) => c.path.join(".")).join(", ")} there.`);
    return { line: `Undone: ${id} (${file} was already removed)`, ok: true };
  }
  let restored = record.before;
  let kept: string[] = [];
  if (text !== record.after) {
    const data = parse(text);
    if (!data) return failed(`${file} is not valid JSON; left as is.`);
    kept = [...record.changes].reverse().filter((c) => !revert(data, c)).map((c) => c.path.join("."));
    if (kept.length === record.changes.length) restored = text;
    else restored = record.before === null && Object.keys(data).length === 0 ? null : serialize(data, text);
  }
  if ((await readText(file)) !== text) return failed(`${file} changed meanwhile; run the command again.`);
  if (restored === null) await unlink(target);
  else if (restored !== text && !(await writeConfigText(file, restored, text))) return failed(`could not write ${file}.`);
  return { line: `Undone: ${id} (${file})${kept.length ? `; ${kept.join(", ")} changed since by you, left as is` : ""}`, ok: true };
}

export async function undoPlans(id: string | undefined, here?: (string | null)[]): Promise<{ lines: string[]; ok: boolean }> {
  const records = await readJournal();
  if (!records) return { lines: [unreadableJournal()], ok: false };
  if (!records.length) return { lines: ["Nothing to undo."], ok: true };
  const named = records.filter((r) => !id || r.id === id);
  if (!named.length) return { lines: [`"${id}" is not applied. Applied: ${[...new Set(records.map((r) => r.id))].join(", ")}`], ok: false };
  const picked = id && here ? named.filter((r) => here.includes(r.file)) : named;
  const elsewhere = named.filter((r) => !picked.includes(r)).map((r) => r.file);
  const lines: string[] = [];
  const done = new Set<Journal>();
  for (const record of [...picked].reverse()) {
    const { line, ok } = await undoRecord(record).catch((error: Error): Undone => ({ line: `${record.id}: ${error.message}`, ok: false }));
    lines.push(line);
    if (ok) done.add(record);
  }
  if (done.size) await writeJournal(records.filter((r) => !done.has(r)));
  if (elsewhere.length) lines.push(`Still applied in ${elsewhere.join(", ")}. Undo it there too with: tkr context --undo ${id} --all`);
  return { lines, ok: picked.length > 0 && done.size === picked.length };
}

export async function removeContextSettings(): Promise<string[]> {
  if ((await readText(journalFile())) === null) return [];
  const pending = (await readJournal())?.length !== 0;
  const result = pending ? await undoPlans(undefined) : { lines: [], ok: true };
  if (result.ok) await unlink(journalFile());
  else result.lines.push(`${journalFile()} still holds a copy of your earlier settings; delete it once fixed.`);
  return result.lines;
}
