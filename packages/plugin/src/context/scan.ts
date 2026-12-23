import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export type Entry = { cost: number; calls: number };
export type SkillEntry = Entry & { described: boolean; chars: number; invokedCost: number };
export type Kind = "instructions" | "skill_listing" | "invoked_skills" | "agent_listing_delta" | "mcp_instructions_delta" | "deferred_tools_delta";
export type KindTotal = { cost: number; reinjected: number };
export type ModelTotal = { requests: number; mainRequests: number; maxContext: number; mainMaxContext: number };
export type Source = { dir: string; cwd: string; sub: boolean; agentLaunches: number; calls: Map<string, number>; delivered: Set<string> };
export type Listing = { at: number; chars: number; entries: number; described: number; names: string[] };

export type ScanResult = {
  files: number;
  bytes: number;
  sessions: number;
  totalCost: number;
  kinds: Partial<Record<Kind, KindTotal>>;
  skills: Map<string, SkillEntry>;
  agents: Map<string, Entry>;
  instructionFiles: Map<string, Entry>;
  servers: Map<string, Entry>;
  serverNames: Map<string, string>;
  instructionText: string;
  sources: Source[];
  models: Map<string, ModelTotal>;
  listing: Listing | null;
  version: string;
  mainCache1h: boolean;
  since: number;
};

export type ScanOptions = { configDir: string; sinceMs: number; onProgress?: (bytes: number) => void };

const CHUNK = 4 * 1024 * 1024;
const HEAD = 1024;
const CHARS_PER_TOKEN = 2.8;
const WANTED = /"attachment":\{"type":"(?:instructions|skill_listing|invoked_skills|agent_listing_delta|mcp_instructions_delta|deferred_tools_delta)"|"message":\{"model":|"type":"assistant"|"subtype":"compact_boundary"|"content":"<command-(?:name|message)>/;

type Obj = Record<string, unknown>;
type Row = [string, number];
type Piece = { kind: Kind; chars: number; rows: Row[]; at: number; early: boolean; reinjected: boolean };
type Sent = Piece & { requests: number };

function obj(v: unknown): Obj | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;
}

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

export function projectDirName(path: string): string {
  return path.replace(/[^a-zA-Z0-9]/g, "-");
}

export function underProject(path: string, root: string): boolean {
  const p = path.replace(/\\/g, "/");
  const r = root.replace(/\\/g, "/").replace(/\/+$/, "");
  return p === r || p.startsWith(`${r}/`);
}

export function serverKey(name: string): string {
  return name.replace(/[^A-Za-z0-9-]+/g, "_").replace(/^_|_$/g, "");
}

function toolServers(tool: string, known: Map<string, unknown>): string[] {
  const parts = tool.startsWith("mcp__") ? tool.slice(5).split("__") : [];
  const heads = parts.slice(1).map((_, i) => serverKey(parts.slice(0, i + 1).join("__")));
  const found = [...new Set(heads.filter((head) => known.has(head)))].reverse();
  return found.length ? found : heads.slice(0, 1);
}

export function eachLine(path: string, size: number, handle: (line: string) => void): void {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return;
  }
  const buf = Buffer.allocUnsafe(CHUNK);
  let parts: Buffer[] = [];
  let held = 0;
  let keep: boolean | null = null;
  const wanted = (b: Buffer): boolean => WANTED.test(b.toString("latin1", 0, Math.min(b.length, HEAD)));
  const push = (piece: Buffer): void => {
    if (keep === false) return;
    parts.push(Buffer.from(piece));
    held += piece.length;
    if (keep === null && held >= HEAD) {
      const joined = Buffer.concat(parts);
      keep = wanted(joined);
      parts = keep ? [joined] : [];
    }
  };
  const end = (tail: Buffer): void => {
    if (!parts.length && keep === null) {
      if (tail.length && wanted(tail)) handle(tail.toString("utf8"));
    } else if (keep !== false) {
      parts.push(tail);
      const line = Buffer.concat(parts);
      if (keep === true || wanted(line)) handle(line.toString("utf8"));
    }
    parts = [];
    held = 0;
    keep = null;
  };
  try {
    let pos = 0;
    while (pos < size) {
      const n = readSync(fd, buf, 0, Math.min(CHUNK, size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const data = buf.subarray(0, n);
      let start = 0;
      for (let nl = data.indexOf(10, start); nl >= 0; nl = data.indexOf(10, start)) {
        end(data.subarray(start, nl));
        start = nl + 1;
      }
      if (start < n) push(data.subarray(start));
    }
    end(buf.subarray(0, 0));
  } finally {
    closeSync(fd);
  }
}

function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 8) walk(full, depth + 1);
      } else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(full);
    }
  };
  walk(root, 0);
  return out;
}

function listingRows(content: string, names: unknown[]): { rows: Row[]; described: Set<string> } {
  const known = new Set(names.map(str).filter(Boolean));
  const rows: Row[] = [];
  const described = new Set<string>();
  for (const line of content.split("\n")) {
    let name = "";
    if (line.startsWith("- ")) {
      const body = line.slice(2);
      const cut = body.indexOf(": ");
      const candidate = cut < 0 ? body.trim() : body.slice(0, cut);
      if (known.size === 0 || known.has(candidate)) {
        name = candidate;
        if (cut >= 0) described.add(name);
      }
    }
    if (name) rows.push([name, line.length + 1]);
    else if (rows.length) rows[rows.length - 1]![1] += line.length + 1;
  }
  return { rows, described };
}

function deferredRows(lines: unknown[]): Row[] {
  const rows = new Map<string, number>();
  for (const value of lines) {
    const line = str(value);
    const tool = line.startsWith("mcp__") ? line.slice(0, line.lastIndexOf("__") + 2) : "";
    rows.set(tool, (rows.get(tool) ?? 0) + line.length + 1);
  }
  return [...rows];
}

function pieceRows(a: Obj): Row[] {
  switch (a.type) {
    case "instructions":
      return list(a.files).map((f) => [str(obj(f)?.path), str(obj(f)?.content).length]);
    case "invoked_skills":
      return list(a.skills).map((s) => [str(obj(s)?.name), str(obj(s)?.content).length]);
    case "agent_listing_delta": {
      const names = list(a.addedTypes);
      return list(a.addedLines).map((line, i) => [str(names[i]), str(line).length + 1]);
    }
    case "mcp_instructions_delta": {
      const blocks = list(a.addedBlocks);
      return list(a.addedNames).map((name, i) => [serverKey(str(name)), str(blocks[i]).length + 1]);
    }
    case "deferred_tools_delta":
      return deferredRows(list(a.addedLines));
    default:
      return [];
  }
}

function renderedChars(rendered: unknown): number {
  let total = 0;
  for (const block of list(rendered)) total += str(obj(block)?.content ?? obj(block)?.text).length;
  return total;
}

function entry(map: Map<string, Entry>, name: string): Entry {
  let e = map.get(name);
  if (!e) map.set(name, (e = { cost: 0, calls: 0 }));
  return e;
}

function skill(map: Map<string, SkillEntry>, name: string): SkillEntry {
  let e = map.get(name);
  if (!e) map.set(name, (e = { cost: 0, calls: 0, described: false, chars: 0, invokedCost: 0 }));
  return e;
}

function newer(a: string, b: string): boolean {
  return a.localeCompare(b, "en", { numeric: true }) > 0;
}

export async function scanContext(opts: ScanOptions): Promise<ScanResult> {
  const result: ScanResult = {
    files: 0,
    bytes: 0,
    sessions: 0,
    totalCost: 0,
    kinds: {},
    skills: new Map(),
    agents: new Map(),
    instructionFiles: new Map(),
    servers: new Map(),
    serverNames: new Map(),
    instructionText: "",
    sources: [],
    models: new Map(),
    listing: null,
    version: "",
    mainCache1h: false,
    since: Infinity
  };
  let root = join(opts.configDir, "projects");
  try {
    root = realpathSync(root);
  } catch {
    return result;
  }
  const seenPieces = new Set<string>();
  const outputs = new Map<string, number>();
  const skillCalls: string[] = [];
  const deliveredTools: [string, number, boolean][] = [];
  const instructionTexts = new Map<string, string>();

  for (const path of listFiles(root)) {
    let st;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (st.mtimeMs < opts.sinceMs) {
      result.since = opts.sinceMs;
      continue;
    }
    const parts = relative(root, path).split(sep);
    const source: Source = { dir: parts[0]!, cwd: "", sub: parts.includes("subagents"), agentLaunches: 0, calls: new Map(), delivered: new Set() };
    let pieces: Piece[] = [];
    const sent: Sent[] = [];
    let requests = 0;
    let total = 0;
    let written = 0;
    let writtenCost = 0;
    let compacted = false;

    const flush = (): void => {
      for (const p of pieces) if (requests > p.at) sent.push({ ...p, requests: requests - p.at });
      pieces = [];
    };
    const price = (): void => {
      const write = written ? writtenCost / written : source.sub ? 1.25 : 2;
      for (const p of sent) {
        const cost = (p.chars / CHARS_PER_TOKEN) * (p.early ? 0.1 * p.requests : write + 0.1 * (p.requests - 1));
        const kind = (result.kinds[p.kind] ??= { cost: 0, reinjected: 0 });
        kind.cost += cost;
        if (p.reinjected) kind.reinjected += cost;
        const sum = p.rows.reduce((n, r) => n + r[1], 0) || 1;
        for (const [name, chars] of p.rows) {
          const share = (cost * chars) / sum;
          if (p.kind === "skill_listing") skill(result.skills, name).cost += share;
          else if (p.kind === "invoked_skills") skill(result.skills, name).invokedCost += share;
          else if (p.kind === "agent_listing_delta") entry(result.agents, name).cost += share;
          else if (p.kind === "instructions") entry(result.instructionFiles, name).cost += share;
          else if (name) deliveredTools.push([name, share, p.kind === "deferred_tools_delta"]);
        }
      }
    };

    eachLine(path, st.size, (line) => {
      let d: Obj | null;
      try {
        d = obj(JSON.parse(line));
      } catch {
        return;
      }
      if (!d) return;
      const stamp = Date.parse(str(d.timestamp));
      const early = stamp < opts.sinceMs;
      if (stamp < result.since) result.since = Math.max(stamp, opts.sinceMs);
      const uuid = str(d.uuid);
      if (!source.cwd) source.cwd = str(d.cwd);
      if (newer(str(d.version), result.version)) result.version = str(d.version);
      if (d.type === "system" && d.subtype === "compact_boundary") {
        flush();
        requests = 0;
        compacted = true;
        return;
      }
      const a = obj(d.attachment);
      if (d.type === "attachment" && a) {
        const kind = str(a.type) as Kind;
        let rows: Row[];
        if (kind === "skill_listing") {
          const parsed = listingRows(str(a.content), list(a.names));
          rows = parsed.rows;
          const chars = str(a.content).length;
          const at = stamp || 0;
          if (a.isInitial !== false && (!result.listing || at >= result.listing.at)) result.listing = { at, chars, entries: rows.length, described: parsed.described.size, names: rows.map((r) => r[0]) };
          for (const [name, length] of rows) {
            const e = skill(result.skills, name);
            if (parsed.described.has(name)) {
              e.described = true;
              e.chars = Math.max(e.chars, length);
            } else e.chars ||= length;
          }
        } else rows = pieceRows(a);
        if (kind === "mcp_instructions_delta") for (const name of list(a.addedNames)) result.serverNames.set(serverKey(str(name)), str(name));
        if (kind === "mcp_instructions_delta" || kind === "deferred_tools_delta") for (const [name] of rows) if (name) source.delivered.add(name);
        if (uuid && seenPieces.has(uuid)) return;
        seenPieces.add(uuid);
        if (kind === "instructions") for (const f of list(a.files)) instructionTexts.set(str(obj(f)?.path), str(obj(f)?.content));
        const chars = renderedChars(d.rendered) || rows.reduce((n, r) => n + r[1], 0);
        if (chars) pieces.push({ kind, chars, rows, at: requests, early, reinjected: compacted && requests === 0 });
        return;
      }
      const m = obj(d.message);
      if (!m || early) return;
      if (d.type === "user") {
        const command = /<command-name>\/?([^<]+)<\/command-name>/.exec(str(m.content));
        if (command) skillCalls.push(command[1]!.trim());
        return;
      }
      if (d.type !== "assistant") return;
      const model = str(m.model);
      if (!model || model.startsWith("<")) return;
      const usage = obj(m.usage) ?? {};
      const id = str(d.requestId) || str(m.id);
      const out = num(usage.output_tokens);
      const before = outputs.get(id);
      if (before === undefined) {
        requests++;
        total++;
        const split = obj(usage.cache_creation);
        const wrote = num(usage.cache_creation_input_tokens);
        const hour = num(split?.ephemeral_1h_input_tokens);
        const input = num(usage.input_tokens);
        const read = num(usage.cache_read_input_tokens);
        const writeCost = hour * 2 + Math.max(0, wrote - hour) * 1.25;
        written += wrote;
        writtenCost += writeCost;
        result.totalCost += input + writeCost + read * 0.1 + out * 5;
        outputs.set(id, out);
        let seen = result.models.get(model);
        if (!seen) result.models.set(model, (seen = { requests: 0, mainRequests: 0, maxContext: 0, mainMaxContext: 0 }));
        const context = input + wrote + read;
        seen.requests++;
        if (!source.sub) {
          seen.mainRequests++;
          seen.mainMaxContext = Math.max(seen.mainMaxContext, context);
          if (hour > 0) result.mainCache1h = true;
        }
        seen.maxContext = Math.max(seen.maxContext, context);
      } else if (out > before) {
        result.totalCost += (out - before) * 5;
        outputs.set(id, out);
      }
      for (const value of list(m.content)) {
        const block = obj(value);
        if (block?.type !== "tool_use") continue;
        const call = `${uuid}:${str(block.id)}`;
        if (seenPieces.has(call)) continue;
        seenPieces.add(call);
        const name = str(block.name);
        const input = obj(block.input) ?? {};
        if (name === "Skill") skillCalls.push(str(input.skill));
        if (name === "Agent" || name === "Task") {
          entry(result.agents, str(input.subagent_type) || "general-purpose").calls++;
          if (source.sub) source.agentLaunches++;
        }
        const tool = name === "Artifact" ? "mcp__claude-artifacts__" : name;
        if (tool.startsWith("mcp__")) source.calls.set(tool, (source.calls.get(tool) ?? 0) + 1);
      }
    });
    flush();
    price();
    result.files++;
    result.bytes += st.size;
    opts.onProgress?.(st.size);
    if (total && !source.sub) result.sessions++;
    if (total || source.delivered.size) result.sources.push(source);
  }

  for (const [name, share, deferred] of deliveredTools) {
    const server = deferred ? toolServers(name, result.serverNames)[0] : name;
    if (server) entry(result.servers, server).cost += share;
  }
  for (const source of result.sources) {
    const calls = new Map<string, number>();
    for (const [tool, count] of source.calls) {
      for (const server of toolServers(tool, result.serverNames)) {
        entry(result.servers, server).calls += count;
        calls.set(server, (calls.get(server) ?? 0) + count);
      }
    }
    source.calls = calls;
    source.delivered = new Set([...source.delivered].map((name) => toolServers(name, result.serverNames)[0] ?? name));
  }
  for (const [name, e] of result.skills) {
    for (const value of skillCalls) if (value === name || name.endsWith(`:${value}`)) e.calls++;
    if (e.invokedCost > 0 && e.calls === 0) e.calls = 1;
  }
  result.instructionText = [...instructionTexts.values()].join("\n");
  return result;
}
