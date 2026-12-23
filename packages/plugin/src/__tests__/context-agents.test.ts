import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { harness, run } from "./context-apply-helpers";
import { agentListing, putFile, reply, toolCall, writeSession } from "./context-fixture";

const h = harness();
afterEach(h.clean);

describe("tkr context subagent depth", () => {
  it("proposes depth 1 for a project whose subagents never launched an agent, and undoes twice safely", async () => {
    const b = h.box();
    writeSession(b.config, b.project, [agentListing([["general-purpose", "x"], ["plug:never", "y".repeat(500)]]), reply({ tools: [toolCall("Agent", {})] })]);
    writeSession(b.config, b.project, [reply({ tools: [toolCall("Bash", { command: "ls" })] })], { sub: true });
    const file = join(b.project, ".claude", "settings.local.json");
    putFile(file, '{"env":{"A":"1"}}\n');
    const done = await run(b, ["--apply", "subagent-depth", "--yes"]);
    expect(done.code).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ env: { A: "1", CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1" } });
    expect((await run(b, ["--undo"])).code).toBe(0);
    expect((await run(b, ["--undo"])).out).toContain("Nothing to undo");
    expect(readFileSync(file, "utf8")).toBe('{"env":{"A":"1"}}\n');
    const report = await run(b, []);
    expect(report.out).toContain("never launched");
    expect(report.out).toContain("plug:never");
  });

  it("is not offered when a subagent launched one, or none ever ran", async () => {
    const nested = h.box();
    writeSession(nested.config, nested.project, [reply({})]);
    writeSession(nested.config, nested.project, [reply({ tools: [toolCall("Agent", {})] })], { sub: true });
    const res = await run(nested, ["--apply", "subagent-depth", "--yes"]);
    expect(res.out).toContain("1 nested launch");
    expect(existsSync(join(nested.project, ".claude"))).toBe(false);

    const none = h.box();
    writeSession(none.config, none.project, [reply({})]);
    expect((await run(none, ["--apply", "subagent-depth", "--yes"])).out).toContain("Not offered");
  });
});
