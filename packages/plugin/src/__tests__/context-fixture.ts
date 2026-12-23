import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, lstatSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const NOW = Date.parse("2026-03-20T12:00:00.000Z");

export function sandbox(): { home: string; config: string; project: string } {
  const home = mkdtempSync(join(tmpdir(), "tkr-context-"));
  const config = join(home, "cfg");
  const project = join(home, "work", "app");
  mkdirSync(join(config, "projects"), { recursive: true });
  mkdirSync(project, { recursive: true });
  const past = new Date("2026-01-01");
  putFile(earlier(config), "\n");
  utimesSync(earlier(config), past, past);
  return { home, config, project };
}

const earlier = (config: string): string => join(config, "projects", "-earlier", "past.jsonl");

export function forgetEarlierHistory(config: string): void {
  rmSync(earlier(config));
}

let serial = 0;

type Line = Record<string, unknown>;

export function writeSession(config: string, cwd: string, lines: Line[], opts: { name?: string; sub?: boolean; version?: string; ts?: string } = {}): string {
  const name = opts.name ?? `s${++serial}`;
  const dir = join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), ...(opts.sub ? ["parent", "subagents"] : []));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.jsonl`);
  const text = lines.map((l) => {
    const uuid = `u${++serial}`;
    return JSON.stringify({ parentUuid: null, isSidechain: !!opts.sub, ...l, uuid, timestamp: l.timestamp ?? opts.ts ?? "2026-03-19T10:00:00.000Z", cwd, version: opts.version ?? "2.1.356" });
  });
  writeFileSync(file, `${text.join("\n")}\n`);
  return file;
}

export function attachment(a: Line): Line {
  return { attachment: a, type: "attachment" };
}

export function skillListing(entries: [string, string][]): Line {
  return attachment({ type: "skill_listing", content: entries.map(([n, d]) => (d ? `- ${n}: ${d}` : `- ${n}`)).join("\n"), names: entries.map(([n]) => n), isInitial: true });
}

export function agentListing(entries: [string, string][]): Line {
  return attachment({ type: "agent_listing_delta", addedTypes: entries.map(([n]) => n), addedLines: entries.map(([n, d]) => `- ${n}: ${d}`), removedTypes: [], isInitial: true });
}

export function instructions(files: [string, string][]): Line {
  return attachment({ type: "instructions", files: files.map(([path, content]) => ({ path, content })) });
}

export function invokedSkills(skills: [string, string][]): Line {
  return attachment({ type: "invoked_skills", skills: skills.map(([name, content]) => ({ name, content })) });
}

export function mcpInstructions(servers: [string, string][]): Line {
  return attachment({ type: "mcp_instructions_delta", addedNames: servers.map(([n]) => n), addedBlocks: servers.map(([, b]) => b), removedNames: [] });
}

export function toolCall(name: string, input: Line): Line {
  return { type: "tool_use", id: `t${++serial}`, name, input };
}

export function reply(opts: { model?: string; tools?: Line[]; input?: number; write?: number; write1h?: number; read?: number; output?: number } = {}): Line {
  const id = `m${++serial}`;
  return {
    message: {
      model: opts.model ?? "claude-opus-5-5",
      id,
      type: "message",
      role: "assistant",
      content: opts.tools ?? [{ type: "text", text: "ok" }],
      usage: {
        input_tokens: opts.input ?? 0,
        output_tokens: opts.output ?? 0,
        cache_creation_input_tokens: (opts.write ?? 0) + (opts.write1h ?? 0),
        cache_read_input_tokens: opts.read ?? 0,
        cache_creation: { ephemeral_5m_input_tokens: opts.write ?? 0, ephemeral_1h_input_tokens: opts.write1h ?? 0 }
      }
    },
    requestId: `r${id}`,
    type: "assistant"
  };
}

export function compaction(): Line {
  return { type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "auto" } };
}

export function fingerprint(root: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const st = lstatSync(full);
      hash.update(`${full}|${st.mode}|`);
      if (st.isSymbolicLink()) hash.update(readlinkSync(full));
      else if (st.isDirectory()) walk(full);
      else hash.update(`${st.mtimeMs}|`).update(readFileSync(full));
    }
  };
  walk(root);
  return hash.digest("hex");
}

export function putFile(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
