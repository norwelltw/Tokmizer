import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { sessionFile } from "./session-log";

const MAX_CUTS = 64;
const CUTS_SUFFIX = ".cuts";
const MAX_LINES = 1000;
const MIN_LINE_CHARS = 8;
const READERS = new Set(["cat", "head", "tail", "nl", "sed"]);

type Cut = { f: string; m: number; s: number; saved: number; id: string | null; every: number; lines: Record<string, number> };

const ledgerFile = (sessionId: string): string => sessionFile(sessionId).replace(/\.jsonl$/, CUTS_SUFFIX);

function load(file: string): Cut[] {
  try {
    const cuts: unknown = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(cuts) ? (cuts as Cut[]) : [];
  } catch {
    return [];
  }
}

function save(file: string, cuts: Cut[]): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const draft = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(draft, JSON.stringify(cuts.slice(-MAX_CUTS)), { mode: 0o600 });
    renameSync(draft, file);
  } catch (error) {
    rmSync(draft, { force: true });
    throw error;
  }
}

const hashLine = (line: string): string => createHash("sha256").update(line).digest("hex").slice(0, 12);

function fileState(path: string): { f: string; m: number; s: number } | null {
  try {
    const f = realpathSync(path);
    const stat = statSync(f);
    return stat.isFile() ? { f, m: stat.mtimeMs, s: stat.size } : null;
  } catch {
    return null;
  }
}

export function readTarget(argv: string[], cwd: string | undefined): string | null {
  if (!cwd || !READERS.has(basename(argv[0] ?? ""))) return null;
  const files = argv.slice(1).filter((arg) => !arg.startsWith("-")).map((arg) => resolve(cwd, arg)).filter((path) => fileState(path) !== null);
  return files.length === 1 ? files[0]! : null;
}

const sameContent = (cut: Cut, state: { m: number; s: number }): boolean => cut.m === state.m && cut.s === state.s;

function countLines(text: string): Map<string, { count: number; bytes: number }> {
  const counts = new Map<string, { count: number; bytes: number }>();
  for (const line of text.split("\n")) {
    if (line.trim().length < MIN_LINE_CHARS) continue;
    const hash = hashLine(line);
    const entry = counts.get(hash);
    if (entry) entry.count++;
    else counts.set(hash, { count: 1, bytes: Buffer.byteLength(line, "utf8") + 1 });
  }
  return counts;
}

export function recordCut(sessionId: string, path: string, raw: string, delivered: string, saved: number): void {
  try {
    const state = fileState(path);
    if (!state || saved <= 0) return;
    const shown = countLines(delivered);
    const removedLines: Array<[string, number]> = [];
    for (const [hash, { count }] of countLines(raw)) {
      const removed = count - (shown.get(hash)?.count ?? 0);
      if (removed > 0) removedLines.push([hash, removed]);
    }
    const every = Math.ceil(removedLines.length / MAX_LINES);
    const lines = Object.fromEntries(removedLines.filter(([hash]) => parseInt(hash, 16) % every === 0));
    if (Object.keys(lines).length === 0) return;
    const id = /\[tkr restore ([0-9a-f]+)\]/.exec(delivered)?.[1] ?? null;
    const file = ledgerFile(sessionId);
    save(file, [...load(file).filter((cut) => cut.f !== state.f || sameContent(cut, state)), { ...state, saved, id, every, lines }]);
  } catch {}
}

function takeBack(cut: Cut, shown: Map<string, { count: number; bytes: number }>): number {
  let bytes = 0;
  for (const [hash, line] of shown) {
    const taken = Math.min(line.count, cut.lines[hash] ?? 0);
    if (taken === 0) continue;
    bytes += taken * line.bytes * cut.every;
    line.count -= taken;
    cut.lines[hash]! -= taken;
    if (cut.lines[hash] === 0) delete cut.lines[hash];
  }
  if (bytes === 0) return 0;
  const back = Object.keys(cut.lines).length === 0 ? cut.saved : Math.min(bytes, cut.saved);
  cut.saved -= back;
  return back;
}

export function takeReread(sessionId: string, path: string, shown: string): number {
  try {
    const file = ledgerFile(sessionId);
    const cuts = load(file);
    if (cuts.length === 0) return 0;
    const state = fileState(path);
    if (!state || !cuts.some((cut) => cut.f === state.f)) return 0;
    const available = countLines(shown);
    let total = 0;
    let stale = false;
    const kept = cuts.filter((cut) => {
      if (cut.f !== state.f) return true;
      if (!sameContent(cut, state)) {
        stale = true;
        return false;
      }
      total += takeBack(cut, available);
      return cut.saved > 0;
    });
    if (total > 0 || stale) save(file, kept);
    return total;
  } catch {
    return 0;
  }
}

export function settleCut(id: string, part?: string): void {
  try {
    const dir = dirname(ledgerFile(""));
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(CUTS_SUFFIX)) continue;
      const file = join(dir, name);
      const cuts = load(file);
      if (!cuts.some((cut) => cut.id === id)) continue;
      save(file, cuts.filter((cut) => {
        if (cut.id !== id) return true;
        if (part === undefined) return false;
        takeBack(cut, countLines(part));
        return cut.saved > 0;
      }));
    }
  } catch {}
}
