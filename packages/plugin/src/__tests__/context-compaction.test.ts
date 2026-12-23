import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { harness, run } from "./context-apply-helpers";
import { reply, writeSession } from "./context-fixture";

const h = harness();
afterEach(h.clean);

const settings = (b: { config: string }) => join(b.config, "settings.json");

describe("tkr context idle compaction", () => {
  it("sets the idle threshold when the 1-hour cache and a recent version are seen", async () => {
    const b = h.box();
    writeSession(b.config, b.project, [reply({ write1h: 150_000 })]);
    const done = await run(b, ["--apply", "idle-compaction", "--yes"]);
    expect(done.code).toBe(0);
    expect(JSON.parse(readFileSync(settings(b), "utf8"))).toEqual({ env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: "130000" } });
  });

  it("is not offered without the 1-hour cache, on an old version or when turned off", async () => {
    const short = h.box();
    writeSession(short.config, short.project, [reply({ write: 10 })]);
    expect((await run(short, ["--apply", "idle-compaction", "--yes"])).out).toContain("1-hour");

    const old = h.box();
    writeSession(old.config, old.project, [reply({ write1h: 150_000 })], { version: "2.1.200" });
    expect((await run(old, ["--apply", "idle-compaction", "--yes"])).out).toContain("2.1.290");

    const off = h.box();
    writeSession(off.config, off.project, [reply({ write1h: 10 })]);
    writeFileSync(settings(off), '{"idleCompaction":false}');
    expect((await run(off, ["--apply", "idle-compaction", "--yes"])).out).toContain("Not offered");
    expect(readFileSync(settings(off), "utf8")).toBe('{"idleCompaction":false}');
  });
});

describe("tkr context compaction on small conversations", () => {
  it("offers nothing when only a subagent grew large", async () => {
    const b = h.box();
    writeSession(b.config, b.project, [reply({ write1h: 90_000 })]);
    writeSession(b.config, b.project, [reply({ read: 400_000 })], { sub: true });
    expect((await run(b, ["--apply", "idle-compaction", "--yes"])).out).toContain("no main conversation reached 130k");
    expect((await run(b, ["--apply", "auto-compact-window", "--yes"])).out).toContain("no main conversation reached 217k");
    expect(existsSync(settings(b))).toBe(false);
  });
});

describe("tkr context auto-compact window", () => {
  it("proposes 250000 with its trade-off to users on the default", async () => {
    const b = h.box();
    writeSession(b.config, b.project, [reply({ read: 300_000 })]);
    const done = await run(b, ["--apply", "auto-compact-window", "--yes"]);
    expect(done.out).toContain("Trade-off");
    expect(JSON.parse(readFileSync(settings(b), "utf8"))).toEqual({ autoCompactWindow: 250000 });
  });

  it.each([
    ["environment", {}, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000" }],
    ["setting", { autoCompactWindow: 500000 }, {}],
    ["per-model setting", { modelSettings: { "claude-opus-5-5": { autoCompactWindow: 300000 } } }, {}],
    ["auto-compaction off", { autoCompactEnabled: false }, {}]
  ])("leaves a choice made through the %s alone", async (_label, content, env) => {
    const b = h.box();
    writeSession(b.config, b.project, [reply({})]);
    writeFileSync(settings(b), JSON.stringify(content));
    const res = await run(b, ["--apply", "auto-compact-window", "--yes"], { env: env as Record<string, string> });
    expect(res.out).toContain("Not offered");
    expect(readFileSync(settings(b), "utf8")).toBe(JSON.stringify(content));
  });

  it("is not offered on a version that does not know the setting", async () => {
    const b = h.box();
    writeSession(b.config, b.project, [reply({ read: 300_000 })], { version: "2.1.300" });
    expect((await run(b, ["--apply", "auto-compact-window", "--yes"])).out).toContain("needs Claude Code 2.1.334");
  });

  it("is not offered on 200k models", async () => {
    const b = h.box();
    writeSession(b.config, b.project, [reply({ model: "claude-sonnet-4-5-20250929" })]);
    expect((await run(b, ["--apply", "auto-compact-window", "--yes"])).out).toContain("Not offered");
    expect(existsSync(settings(b))).toBe(false);
  });
});
