import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { harness, run } from "./context-apply-helpers";
import { attachment, mcpInstructions, reply, toolCall, writeSession } from "./context-fixture";

const h = harness();
afterEach(h.clean);

const delivered = () => [
  mcpInstructions([["claude-artifacts", "## claude-artifacts\npages"], ["claude.ai Claude Docs", "## docs"], ["claude.ai Slack", "## slack"]]),
  attachment({ type: "deferred_tools_delta", addedNames: [], addedLines: ["mcp__claude-artifacts__guide"] })
];

describe("tkr context connectors", () => {
  it("turns Artifacts off for this project only when it never used them", async () => {
    const b = h.box();
    writeSession(b.config, b.project, [...delivered(), reply({})]);
    const done = await run(b, ["--apply", "artifacts", "--yes"]);
    expect(done.code).toBe(0);
    expect(JSON.parse(readFileSync(join(b.project, ".claude", "settings.local.json"), "utf8"))).toEqual({ enableArtifact: false });
    expect(done.out).toContain("not verified");
    await run(b, ["--undo", "artifacts"]);
    expect(existsSync(join(b.project, ".claude", "settings.local.json"))).toBe(false);
  });

  it("is not offered when the project or one of its folders used them", async () => {
    const b = h.box();
    writeSession(b.config, b.project, [...delivered(), reply({})]);
    writeSession(b.config, join(b.project, "site"), [reply({ tools: [toolCall("mcp__claude-artifacts__guide", {})] })]);
    const res = await run(b, ["--apply", "artifacts", "--yes"]);
    expect(res.out).toContain("Not offered");
    expect(existsSync(join(b.project, ".claude"))).toBe(false);
  });

  it("denies only claude.ai connectors never called anywhere", async () => {
    const b = h.box();
    writeSession(b.config, b.project, [...delivered(), reply({ tools: [toolCall("mcp__claude_ai_Slack__send", {})] })]);
    const done = await run(b, ["--apply", "connectors", "--yes"]);
    expect(done.code).toBe(0);
    expect(JSON.parse(readFileSync(join(b.config, "settings.json"), "utf8"))).toEqual({ deniedMcpServers: [{ serverName: "claude.ai Claude Docs" }] });
  });

  it.each([
    ["claude.ai Atlassian - Rovo", "mcp__claude_ai_Atlassian_-_Rovo__search"],
    ["claude.ai Foo (Beta)", "mcp__claude_ai_Foo_Beta__read"],
    ["claude.ai Foo (Beta)", "mcp__claude_ai_Foo__Beta___read"],
    ["claude.ai Two__Parts", "mcp__claude_ai_Two__Parts__read__all"]
  ])("never offers to block %s once %s was called", async (name, tool) => {
    const b = h.box();
    writeSession(b.config, b.project, [reply({ tools: [toolCall(tool, {})] })]);
    writeSession(b.config, b.project, [mcpInstructions([[name, "## it"], ["claude.ai Idle", "## idle"]]), reply({})]);
    await run(b, ["--apply", "connectors", "--yes"]);
    expect(JSON.parse(readFileSync(join(b.config, "settings.json"), "utf8"))).toEqual({ deniedMcpServers: [{ serverName: "claude.ai Idle" }] });
  });

  it("counts a call for every connector its tool name may belong to", async () => {
    const b = h.box();
    writeSession(b.config, b.project, [mcpInstructions([["claude.ai A", "## a"], ["claude.ai A B", "## b"]]), reply({ tools: [toolCall("mcp__claude_ai_A__B__read", {})] })]);
    expect((await run(b, ["--apply", "connectors", "--yes"])).out).toContain("Not offered");
  });

  it("keeps existing deny entries and undoes only its own", async () => {
    const b = h.box();
    writeSession(b.config, b.project, [...delivered(), reply({})]);
    const { writeFileSync } = await import("node:fs");
    const file = join(b.config, "settings.json");
    writeFileSync(file, JSON.stringify({ deniedMcpServers: [{ serverName: "mine" }] }));
    await run(b, ["--apply", "connectors", "--yes"]);
    const now = JSON.parse(readFileSync(file, "utf8"));
    expect(now.deniedMcpServers).toEqual([{ serverName: "mine" }, { serverName: "claude.ai Claude Docs" }, { serverName: "claude.ai Slack" }]);
    now.deniedMcpServers.push({ serverName: "later" });
    writeFileSync(file, JSON.stringify(now));
    await run(b, ["--undo"]);
    expect(JSON.parse(readFileSync(file, "utf8")).deniedMcpServers).toEqual([{ serverName: "mine" }, { serverName: "later" }]);
  });

  it("never writes project settings from the home folder", async () => {
    const b = h.box();
    writeSession(b.config, b.home, [...delivered(), reply({})]);
    const res = await run({ ...b, project: b.home }, ["--apply", "artifacts", "--yes"]);
    expect(res.out).toContain("Not offered");
    expect(existsSync(join(b.home, ".claude"))).toBe(false);
  });
});
