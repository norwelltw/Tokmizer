import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { native1M } from "../context/actions/context";
import { applyPlan, removeContextSettings } from "../context/apply";
import { harness, run } from "./context-apply-helpers";
import { forgetEarlierHistory, instructions, mcpInstructions, putFile, reply, skillListing, toolCall, writeSession } from "./context-fixture";

const h = harness();
const realStore = process.env.TOKMIZER_HOME;
afterEach(() => {
  process.env.TOKMIZER_HOME = realStore;
  h.clean();
});

function box() {
  const b = h.box();
  process.env.TOKMIZER_HOME = join(b.home, ".tokmizer");
  return b;
}

const BIG: [string, string][] = [["dataviz", "d".repeat(400)], ["plug:often", "o".repeat(12000)], ["plug:rare", "r".repeat(12000)]];

function seed(b: { config: string; project: string }): void {
  writeSession(b.config, b.project, [skillListing(BIG), mcpInstructions([["claude.ai Claude Docs", "## docs"]]), reply({ tools: [toolCall("Skill", { skill: "plug:often" })] })]);
  writeSession(b.config, b.project, [reply({})], { sub: true });
}

const json = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));
const depthEnv = { env: { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1" } };

describe("tkr context review regressions", () => {
  it("reports each undo on its own when an earlier one fails", async () => {
    const b = box();
    seed(b);
    const user = join(b.config, "settings.json");
    const local = join(b.project, ".claude", "settings.local.json");
    putFile(user, '{"model":"x"}\n');
    await run(b, ["--apply", "skills", "--yes"]);
    await run(b, ["--apply", "subagent-depth", "--yes"]);
    writeFileSync(local, "{ broken");

    const undone = await run(b, ["--undo"]);
    expect(undone.code).toBe(1);
    expect(undone.out).toContain("subagent-depth:");
    expect(undone.out).toContain("Undone: skills");
    expect(undone.out).not.toContain("skills: could not write");
    expect(readFileSync(user, "utf8")).toBe('{"model":"x"}\n');
    const journal = json(join(b.home, ".tokmizer", "context-settings.json")) as { id: string }[];
    expect(journal.map((r) => r.id)).toEqual(["subagent-depth"]);
  });

  it("does not count a sibling project whose name starts the same way", async () => {
    const b = box();
    writeSession(b.config, `${b.project}-old`, [reply({})], { sub: true });
    const res = await run(b, ["--apply", "subagent-depth", "--yes"]);
    expect(res.out).toContain("no subagent of this project");
    expect(existsSync(join(b.project, ".claude"))).toBe(false);
  });

  it("uses the settings file of the repository root from a subfolder", async () => {
    const b = box();
    mkdirSync(join(b.project, ".git"), { recursive: true });
    const pkg = join(b.project, "pkg");
    mkdirSync(pkg);
    writeSession(b.config, pkg, [reply({})], { sub: true });
    const root = join(b.project, ".claude", "settings.local.json");
    putFile(root, '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"5"}}');
    const set = await run({ ...b, project: pkg }, ["--apply", "subagent-depth", "--yes"]);
    expect(set.out).toContain("already set");

    writeFileSync(root, "{}");
    expect((await run({ ...b, project: pkg }, ["--apply", "subagent-depth", "--yes"])).code).toBe(0);
    expect(json(root)).toEqual(depthEnv);
    expect(existsSync(join(pkg, ".claude"))).toBe(false);
  });

  it("from a worktree, writes to the main checkout and counts its nested launches", async () => {
    const b = box();
    const gitdir = join(b.project, ".git", "worktrees", "wt");
    const tree = join(b.home, "trees", "wt");
    putFile(join(gitdir, "commondir"), "../..\n");
    putFile(join(gitdir, "gitdir"), `${join(tree, ".git")}\n`);
    putFile(join(tree, ".git"), `gitdir: ${gitdir}\n`);
    writeSession(b.config, tree, [reply({})], { sub: true });
    const done = await run({ ...b, project: tree }, ["--apply", "subagent-depth", "--yes"]);
    expect(done.code).toBe(0);
    expect(json(join(b.project, ".claude", "settings.local.json"))).toEqual(depthEnv);
    expect(existsSync(join(tree, ".claude"))).toBe(false);

    await run({ ...b, project: tree }, ["--undo"]);
    writeSession(b.config, tree, [reply({ tools: [toolCall("Agent", {})] })], { sub: true });
    const nested = await run(b, ["--apply", "subagent-depth", "--yes"]);
    expect(nested.out).toContain("nested launch");
  });

  it("reverts the settings and drops the journal on uninstall", async () => {
    const b = box();
    seed(b);
    const user = join(b.config, "settings.json");
    const original = '{"env":{"MY_API_KEY":"sk-FAKE"}}\n';
    putFile(user, original);
    await run(b, ["--apply", "skills", "--yes"]);
    const journal = join(b.home, ".tokmizer", "context-settings.json");
    expect(existsSync(journal)).toBe(true);

    const res = spawnSync(process.execPath, ["--import", "tsx", resolve("packages/plugin/src/bin/tkr.ts"), "uninstall"], {
      encoding: "utf8",
      timeout: 30000,
      env: { PATH: process.env.PATH, HOME: b.home, USERPROFILE: b.home, CLAUDE_CONFIG_DIR: b.config, TOKMIZER_HOME: join(b.home, ".tokmizer"), TOKMIZER_NETWORK: "0", TOKMIZER_AUTO_UPDATE: "0", TOKMIZER_DAEMON_BIN: join(b.home, "disabled-daemon.js") }
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Undone: skills");
    expect(readFileSync(user, "utf8")).toBe(original);
    expect(existsSync(journal)).toBe(false);
  }, 40000);

  it.each(["skills", "connectors", "subagent-depth"])("does not offer %s on less than 14 days of history", async (name) => {
    const b = box();
    seed(b);
    const short = await run(b, ["--apply", name, "--yes", "--days", "3"]);
    expect(short.code).toBe(1);
    expect(short.out).toContain("at least 14 days");
    expect(existsSync(join(b.config, "settings.json"))).toBe(false);
    expect((await run(b, ["--apply", name])).out).toContain("last 14 days");
  });

  it.each(["skills", "connectors", "subagent-depth"])("does not offer %s when the history itself is younger than 14 days", async (name) => {
    const b = box();
    seed(b);
    forgetEarlierHistory(b.config);
    const young = await run(b, ["--apply", name, "--yes"]);
    expect(young.code).toBe(1);
    expect(young.out).toContain("at least 14 days of history (seen: 1)");
    const report = await run(b, []);
    expect(report.out).toContain("history starts 1 day ago");
    expect(report.out).not.toContain("never launched");
  });

  it("undoes a named setting only where it is run, and the others with --all", async () => {
    const b = box();
    const other = join(b.home, "work", "other");
    mkdirSync(other);
    writeSession(b.config, b.project, [reply({})], { sub: true });
    writeSession(b.config, other, [reply({})], { sub: true });
    const file = (project: string) => join(realpathSync(project), ".claude", "settings.local.json");
    await run(b, ["--apply", "subagent-depth", "--yes"]);
    await run({ ...b, project: other }, ["--apply", "subagent-depth", "--yes"]);

    const here = await run(b, ["--undo", "subagent-depth"]);
    expect(here.code).toBe(0);
    expect(here.out).toContain(`Still applied in ${file(other)}`);
    expect(existsSync(file(b.project))).toBe(false);
    expect(json(file(other))).toEqual(depthEnv);

    const none = await run(b, ["--undo", "subagent-depth"]);
    expect(none.code).toBe(1);
    expect(none.out).toContain("--all");
    expect((await run(b, ["--undo", "subagent-depth", "--all"])).code).toBe(0);
    expect(existsSync(file(other))).toBe(false);
    expect((await run(b, ["--apply", "skills", "--all"])).code).toBe(1);
  });

  it("prints names from the logs without control characters", async () => {
    const b = box();
    writeSession(b.config, b.project, [instructions([["/p/\u001b]0;owned\u0007/CLAUDE.md", "x".repeat(500)]]), mcpInstructions([["claude.ai X\u001b[2J\u009b", "## x"]]), reply({}), reply({})]);
    const report = await run(b, []);
    const preview = await run(b, ["--apply", "connectors", "--yes"]);
    for (const text of [report.out, preview.out]) expect(text).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    expect(report.out).toContain("/p/?]0;owned?/CLAUDE.md");
    expect(preview.out).toContain("claude.ai X?[2J?");
    expect(json(join(b.config, "settings.json"))).toEqual({ deniedMcpServers: [{ serverName: "claude.ai X\u001b[2J\u009b" }] });
  });

  it("names the applied settings when the undo name is unknown", async () => {
    const b = box();
    seed(b);
    await run(b, ["--apply", "skills", "--yes"]);
    const typo = await run(b, ["--undo", "skill"]);
    expect(typo.code).toBe(1);
    expect(typo.out).toContain("Applied: skills");
  });

  it("keeps the record of a project folder it cannot find", async () => {
    const b = box();
    seed(b);
    await run(b, ["--apply", "skills", "--yes"]);
    await run(b, ["--apply", "subagent-depth", "--yes"]);
    renameSync(b.project, `${b.project}-moved`);
    const undone = await run({ ...b, project: b.home }, ["--undo"]);
    expect(undone.code).toBe(1);
    expect(undone.out).toContain("not found, nothing reverted");
    expect(undone.out).toContain("Undone: skills");
    renameSync(`${b.project}-moved`, b.project);
    expect((await run(b, ["--undo"])).code).toBe(0);
    expect(existsSync(join(b.project, ".claude", "settings.local.json"))).toBe(false);
  });

  it("goes on past a record it cannot read", async () => {
    const b = box();
    seed(b);
    await run(b, ["--apply", "skills", "--yes"]);
    await run(b, ["--apply", "subagent-depth", "--yes"]);
    rmSync(join(b.project, ".claude"), { recursive: true });
    writeFileSync(join(b.project, ".claude"), "a file");
    const undone = await run(b, ["--undo"]);
    expect(undone.code).toBe(1);
    expect(undone.out).toContain("subagent-depth:");
    expect(undone.out).toContain("Undone: skills");
    expect(existsSync(join(b.config, "settings.json"))).toBe(false);
  });

  it("respects the shared settings of the repository and the managed ones", async () => {
    const b = box();
    mkdirSync(join(b.project, ".git"), { recursive: true });
    const pkg = join(b.project, "pkg");
    mkdirSync(pkg);
    writeSession(b.config, pkg, [reply({})], { sub: true });
    const shared = join(b.project, ".claude", "settings.json");
    putFile(shared, JSON.stringify(depthEnv));
    expect((await run({ ...b, project: pkg }, ["--apply", "subagent-depth", "--yes"])).out).toContain("already set");
    rmSync(shared);
    putFile(join(b.config, "remote-settings.json"), JSON.stringify(depthEnv));
    expect((await run({ ...b, project: pkg }, ["--apply", "subagent-depth", "--yes"])).out).toContain("already set");
  });

  it("leaves no empty container behind when undoing after another edit", async () => {
    const b = box();
    writeSession(b.config, b.project, [skillListing([["dataviz", "d".repeat(400)], ["loop", "l".repeat(400)]]), mcpInstructions([["claude.ai One", "## 1"], ["claude.ai Two", "## 2"]]), reply({})]);
    await run(b, ["--apply", "skills", "--yes"]);
    await run(b, ["--apply", "connectors", "--yes"]);
    const user = join(b.config, "settings.json");
    writeFileSync(user, JSON.stringify({ ...(json(user) as object), theme: "dark" }));
    expect((await run(b, ["--undo"])).code).toBe(0);
    expect(json(user)).toEqual({ theme: "dark" });
  });

  it("refuses a file changed while its undo record was being written", async () => {
    const b = box();
    const file = join(b.config, "settings.json");
    putFile(file, "{}");
    let written = 0;
    const value = { toJSON: () => (++written === 2 ? writeFileSync(file, '{"theme":"dark"}') : undefined, 1) };
    const plan = { id: "x", title: "x", file, changes: [{ path: ["a"], value }], detail: [], tradeoff: "" };
    expect(await applyPlan(plan, "{}")).toContain("changed while");
    expect(json(file)).toEqual({ theme: "dark" });
    expect((await run(b, ["--undo"])).out).toContain("Nothing to undo");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("forgets the record when the settings cannot be written", async () => {
    const b = box();
    seed(b);
    chmodSync(b.config, 0o500);
    try {
      const failed = await run(b, ["--apply", "skills", "--yes"]);
      expect(failed.code).toBe(1);
      expect(failed.err).toContain("Nothing changed");
    } finally {
      chmodSync(b.config, 0o700);
    }
    expect((await run(b, ["--undo"])).out).toContain("Nothing to undo");
  });

  it("keeps the undo record on uninstall when a setting could not be put back", async () => {
    const b = box();
    seed(b);
    await run(b, ["--apply", "skills", "--yes"]);
    const user = join(b.config, "settings.json");
    const applied = readFileSync(user, "utf8");
    const store = join(b.home, ".tokmizer", "context-settings.json");
    writeFileSync(user, "{ broken");
    expect((await removeContextSettings()).join("\n")).toContain(store);
    expect(existsSync(store)).toBe(true);
    writeFileSync(user, applied);
    expect((await removeContextSettings()).join("\n")).toContain("Undone: skills");
    expect(existsSync(store)).toBe(false);
  });

  it("knows that 1M can be turned off and that 3.x models are not 1M", async () => {
    expect(native1M("claude-3-5-haiku-20241022")).toBe(false);
    expect(native1M("claude-3-7-sonnet-20250219")).toBe(false);
    expect(native1M("claude-sonnet-5-20260101")).toBe(true);

    const b = box();
    seed(b);
    const env = { CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" };
    expect((await run(b, [], { env })).out).toContain("claude-opus-5-5: 2 requests, 200k window");
    const window = await run(b, ["--apply", "auto-compact-window", "--yes"], { env });
    expect(window.out).toContain("Not offered");
    const skills = await run(b, ["--apply", "skills", "--yes"], { env });
    expect(skills.out).toContain("200k models are used");
    expect(skills.out).not.toContain('SLASH_COMMAND_TOOL_CHAR_BUDGET = "20000"');
  });

  it("refuses a corrupted journal by name instead of crashing", async () => {
    const b = box();
    seed(b);
    const journal = join(b.home, ".tokmizer", "context-settings.json");
    for (const broken of ["{bad", '{"a":1}']) {
      putFile(journal, broken);
      const undo = await run(b, ["--undo"]);
      expect(undo.code).toBe(1);
      expect(undo.out).toContain(journal);
      const apply = await run(b, ["--apply", "skills", "--yes"]);
      expect(apply.code).toBe(1);
      expect(apply.err).toContain(journal);
      expect(readFileSync(journal, "utf8")).toBe(broken);
      expect(existsSync(join(b.config, "settings.json"))).toBe(false);
    }
  });
});
