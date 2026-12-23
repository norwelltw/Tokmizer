import { afterEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { join, win32 } from "node:path";
import { scanContext } from "../context/scan";
import { renderReport } from "../context/report";
import { projectDirName, underProject } from "../context/scan";
import { runContext } from "../context/command";
import { NOW, agentListing, attachment, compaction, fingerprint, instructions, invokedSkills, mcpInstructions, reply, sandbox, skillListing, toolCall, writeSession } from "./context-fixture";

const made: string[] = [];

function box() {
  const b = sandbox();
  made.push(b.home);
  return b;
}

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

const tokens = (chars: number) => chars / 2.8;

describe("tkr context scan", () => {
  it("totals request usage and costs each delivered piece by write and re-reads", async () => {
    const b = box();
    const md = "x".repeat(2800);
    writeSession(b.config, b.project, [
      instructions([["/r/CLAUDE.md", md]]),
      reply({ input: 10, write1h: 100, read: 1000, output: 5 }),
      reply({ output: 2 }),
      compaction(),
      instructions([["/r/CLAUDE.md", md]]),
      reply({})
    ]);
    const s = await scanContext({ configDir: b.config, sinceMs: NOW - 14 * 86_400_000 });
    expect(s.totalCost).toBeCloseTo(10 + 200 + 100 + 25 + 10);
    const first = tokens(2800) * (2 + 0.1);
    const again = tokens(2800) * 2;
    expect(s.kinds.instructions!.cost).toBeCloseTo(first + again);
    expect(s.kinds.instructions!.reinjected).toBeCloseTo(again);
    expect(s.instructionFiles.get("/r/CLAUDE.md")!.cost).toBeCloseTo(first + again);
    expect(s.sessions).toBe(1);
  });

  it("splits listings by entry and counts calls, commands, agents, servers and nested launches", async () => {
    const b = box();
    writeSession(b.config, b.project, [
      skillListing([["alpha", "a".repeat(50)], ["plug:beta", "b".repeat(200)], ["gamma", ""]]),
      agentListing([["general-purpose", "does things"], ["plug:reviewer", "reviews"]]),
      mcpInstructions([["claude.ai Claude Docs", "## claude.ai Claude Docs\ndocs"]]),
      attachment({ type: "deferred_tools_delta", addedNames: ["mcp__claude-artifacts__guide"], addedLines: ["mcp__claude-artifacts__guide"] }),
      reply({ tools: [toolCall("Skill", { skill: "beta" }), toolCall("Agent", { subagent_type: "plug:reviewer" }), toolCall("mcp__claude_ai_Claude_Docs__read", {})] }),
      { type: "user", message: { role: "user", content: "<command-name>/alpha</command-name>" } },
      invokedSkills([["plug:beta", "body".repeat(10)]])
    ]);
    writeSession(b.config, b.project, [reply({ tools: [toolCall("Task", {})] })], { sub: true });
    const s = await scanContext({ configDir: b.config, sinceMs: NOW - 14 * 86_400_000 });
    expect(s.skills.get("plug:beta")!.calls).toBe(1);
    expect(s.skills.get("alpha")!.calls).toBe(1);
    expect(s.skills.get("gamma")!.calls).toBe(0);
    expect(s.skills.get("plug:beta")!.cost).toBeGreaterThan(s.skills.get("alpha")!.cost);
    expect(s.agents.get("plug:reviewer")!.calls).toBe(1);
    expect(s.agents.get("general-purpose")!.calls).toBe(1);
    expect(s.servers.get("claude_ai_Claude_Docs")!.calls).toBe(1);
    expect(s.servers.get("claude-artifacts")!.calls).toBe(0);
    expect(s.servers.get("claude-artifacts")!.cost).toBeGreaterThan(0);
    expect(s.sources).toHaveLength(2);
    expect(s.sources.find((x) => x.sub)!.agentLaunches).toBe(1);
    expect(s.listing).toMatchObject({ entries: 3, described: 2 });
    expect(s.models.get("claude-opus-5-5")!.requests).toBe(2);
  });

  it("ignores lines and files older than the window and counts copied history once", async () => {
    const b = box();
    const lines = [instructions([["/r/CLAUDE.md", "y".repeat(280)]]), reply({ output: 1 })];
    const file = writeSession(b.config, b.project, lines, { name: "a" });
    const { copyFileSync, utimesSync } = await import("node:fs");
    copyFileSync(file, join(file, "..", "fork.jsonl"));
    writeSession(b.config, b.project, [reply({ output: 100 })], { name: "old", ts: "2026-01-01T00:00:00.000Z" });
    const stale = writeSession(b.config, b.project, [reply({ output: 100 })], { name: "stale" });
    utimesSync(stale, new Date("2026-01-01"), new Date("2026-01-01"));
    const s = await scanContext({ configDir: b.config, sinceMs: NOW - 14 * 86_400_000 });
    expect(s.totalCost).toBeCloseTo(5);
    expect(s.kinds.instructions!.cost).toBeCloseTo(100 * 2);
  });

  it("reads long lines that span read chunks and skips unwanted ones", async () => {
    const b = box();
    writeSession(b.config, b.project, [{ type: "api-request-blob", blob: "z".repeat(9_000_000) }, instructions([["/big", "q".repeat(6_000_000)]]), reply({})]);
    const s = await scanContext({ configDir: b.config, sinceMs: 0 });
    expect(s.instructionFiles.get("/big")!.cost).toBeCloseTo(tokens(6_000_000) * 2);
  });

  it("prices a write by the cache lifetime seen in the session, and nothing that was never sent", async () => {
    const b = box();
    writeSession(b.config, b.project, [instructions([["/short", "x".repeat(2800)]]), reply({ write: 100 }), reply({}), instructions([["/unsent", "y".repeat(2800)]])]);
    writeSession(b.config, b.project, [instructions([["/hour", "x".repeat(2800)]]), reply({ write1h: 100 }), reply({})], { sub: true });
    const s = await scanContext({ configDir: b.config, sinceMs: NOW - 14 * 86_400_000 });
    expect(s.instructionFiles.get("/short")!.cost).toBeCloseTo(tokens(2800) * 1.35);
    expect(s.instructionFiles.get("/hour")!.cost).toBeCloseTo(tokens(2800) * 2.1);
    expect(s.instructionFiles.has("/unsent")).toBe(false);
  });

  it("keeps what a session received before the window: re-reads only, until it is compacted", async () => {
    const b = box();
    const timestamp = "2026-01-02T00:00:00.000Z";
    const old = [
      { ...instructions([["/kept", "x".repeat(2800)]]), timestamp },
      { ...skillListing([["alpha", "a".repeat(50)]]), timestamp },
      { ...reply({ output: 1000, tools: [toolCall("Skill", { skill: "alpha" })] }), timestamp }
    ];
    writeSession(b.config, b.project, [...old, reply({}), reply({})]);
    writeSession(b.config, b.project, [{ ...instructions([["/dropped", "x".repeat(2800)]]), timestamp }, { ...compaction(), timestamp }, reply({})]);
    const s = await scanContext({ configDir: b.config, sinceMs: NOW - 14 * 86_400_000 });
    expect(s.totalCost).toBe(0);
    expect(s.instructionFiles.get("/kept")!.cost).toBeCloseTo(tokens(2800) * 0.2);
    expect(s.instructionFiles.get("/dropped")?.cost ?? 0).toBe(0);
    expect(s.instructionText).toContain("xxx");
    expect(s.listing).toMatchObject({ entries: 1 });
    expect(s.skills.get("alpha")!.calls).toBe(0);
  });

  it("matches projects on Linux and Windows paths", () => {
    expect(projectDirName("/home/u/my.app")).toBe("-home-u-my-app");
    expect(projectDirName("C:\\Users\\u\\app")).toBe("C--Users-u-app");
    expect(underProject("C:\\Users\\u\\app\\src", "C:\\Users\\u\\app")).toBe(true);
    expect(underProject("/home/u/app/src", "/home/u/app")).toBe(true);
    expect(underProject("/home/u/apple", "/home/u/app")).toBe(false);
    expect(win32.sep).toBe("\\");
  });
});

describe("tkr context report", () => {
  it("sorts by cost, shows the CLAUDE.md and skills share and writes nothing", async () => {
    const b = box();
    writeSession(b.config, b.project, [
      skillListing([["alpha", "a".repeat(3000)]]),
      instructions([["/r/CLAUDE.md", "m".repeat(28000)]]),
      reply({ output: 10 }),
      compaction(),
      instructions([["/r/CLAUDE.md", "m".repeat(28000)]]),
      reply({})
    ]);
    const fetched = vi.fn(() => Promise.reject(new Error("network")));
    vi.stubGlobal("fetch", fetched);
    const before = fingerprint(b.home);
    let out = "";
    const code = await runContext([], { env: { CLAUDE_CONFIG_DIR: b.config }, home: b.home, cwd: b.project, now: NOW, out: (s) => (out += s), err: () => {} });
    expect(code).toBe(0);
    expect(fingerprint(b.home)).toBe(before);
    expect(fetched).not.toHaveBeenCalled();
    expect(out).toContain("last 14 days");
    expect(out.indexOf("Instruction files")).toBeLessThan(out.indexOf("Skill list"));
    expect(out).toMatch(/CLAUDE\.md and skills.*%/);
    expect(out).toMatch(/re-injected after compaction.*%/);
    expect(out).toContain("/r/CLAUDE.md");
    expect(out).toContain("tkr context --apply");
    expect(renderReport(await scanContext({ configDir: b.config, sinceMs: 0 }), { days: 14, observed: 14, settings: [], seconds: 0 })).toContain("claude-opus-5-5");
  });

  it("says so when there is nothing to read and rejects unknown arguments", async () => {
    const b = box();
    let out = "";
    let err = "";
    const io = { env: { CLAUDE_CONFIG_DIR: b.config }, home: b.home, cwd: b.project, now: NOW, out: (s: string) => (out += s), err: (s: string) => (err += s) };
    expect(await runContext([], io)).toBe(0);
    expect(out).toContain("No Claude Code session");
    expect(await runContext(["--nope"], io)).toBe(1);
    expect(await runContext(["--days", "0"], io)).toBe(1);
    expect(err).toContain("Usage: tkr context");
  });
});
