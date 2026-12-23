import { afterEach, describe, expect, it } from "vitest";
import { existsSync, lstatSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { harness, run } from "./context-apply-helpers";
import { fingerprint, instructions, putFile, reply, skillListing, toolCall, writeSession } from "./context-fixture";

const h = harness();
afterEach(h.clean);

const BIG: [string, string][] = [["dataviz", "d".repeat(400)], ["claude-api", "c".repeat(400)], ["loop", "l".repeat(400)], ["plug:often", "o".repeat(12000)], ["plug:rare", "r".repeat(12000)]];

function seed(b: { config: string; project: string }, model = "claude-opus-5-5"): void {
  writeSession(b.config, b.project, [
    skillListing(BIG),
    instructions([["/r/CLAUDE.md", "Use the loop skill."]]),
    reply({ model, tools: [toolCall("Skill", { skill: "plug:often" })] })
  ]);
}

describe("tkr context --apply skills", () => {
  it("previews, needs consent, writes through a symlink and undoes byte for byte", async () => {
    const b = h.box();
    seed(b);
    const real = join(b.home, "dotfiles", "settings.json");
    const original = '{\n    "model": "opus",\n    "env": { "KEEP": "1" }\n}\n';
    putFile(real, original);
    symlinkSync(real, join(b.config, "settings.json"));
    const before = fingerprint(b.home);

    const dry = await run(b, ["--apply", "skills"]);
    expect(dry.code).toBe(1);
    expect(dry.out).toContain("SLASH_COMMAND_TOOL_CHAR_BUDGET");
    expect(dry.out).toContain(real);
    expect(dry.out).toContain("plug:rare");
    expect(dry.out).toContain("dataviz");
    expect(dry.out).toContain("Nothing changed");
    expect(fingerprint(b.home)).toBe(before);

    expect((await run(b, ["--apply", "skills"], { answer: false })).out).toContain("Nothing changed");
    expect(fingerprint(b.home)).toBe(before);

    const done = await run(b, ["--apply", "skills"], { answer: true });
    expect(done.code).toBe(0);
    expect(lstatSync(join(b.config, "settings.json")).isSymbolicLink()).toBe(true);
    const written = JSON.parse(readFileSync(real, "utf8"));
    expect(written.env).toEqual({ KEEP: "1", SLASH_COMMAND_TOOL_CHAR_BUDGET: "20000" });
    expect(written.skillOverrides).toEqual({ dataviz: "user-invocable-only", "claude-api": "user-invocable-only" });
    expect(written.model).toBe("opus");

    expect((await run(b, ["--apply", "skills", "--yes"])).out).toContain("Not offered");

    expect((await run(b, ["--undo"])).code).toBe(0);
    expect(readFileSync(real, "utf8")).toBe(original);
    expect((await run(b, ["--undo"])).out).toContain("Nothing to undo");
  });

  it("keeps later edits of the user when undoing and removes a file it created", async () => {
    const b = h.box();
    seed(b);
    const file = join(b.config, "settings.json");
    await run(b, ["--apply", "skills", "--yes"]);
    await run(b, ["--undo", "skills"]);
    expect(existsSync(file)).toBe(false);

    await run(b, ["--apply", "skills", "--yes"]);
    const edited = JSON.parse(readFileSync(file, "utf8"));
    edited.theme = "dark";
    edited.skillOverrides.dataviz = "on";
    writeFileSync(file, JSON.stringify(edited));
    const undone = await run(b, ["--undo"]);
    expect(undone.out).toContain("changed since");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ theme: "dark", skillOverrides: { dataviz: "on" } });
  });

  it("refuses invalid JSON and a file changed between preview and consent", async () => {
    const b = h.box();
    seed(b);
    const file = join(b.config, "settings.json");
    writeFileSync(file, "{ broken");
    const bad = await run(b, ["--apply", "skills", "--yes"]);
    expect(bad.code).toBe(1);
    expect(bad.out + bad.err).toContain("not valid JSON");
    expect(readFileSync(file, "utf8")).toBe("{ broken");

    writeFileSync(file, "{}");
    const raced = await run(b, ["--apply", "skills"], { answer: true, onAsk: () => writeFileSync(file, '{"theme":"dark"}') });
    expect(raced.code).toBe(1);
    expect(raced.err).toContain("changed while");
    expect(readFileSync(file, "utf8")).toBe('{"theme":"dark"}');
    expect((await run(b, ["--undo"])).out).toContain("Nothing to undo");
  });

  it("is not offered with 200k models, a small list or a budget already set", async () => {
    const small = h.box();
    seed(small, "claude-haiku-4-5-20251001");
    const refused = await run(small, ["--apply", "skills", "--yes"]);
    expect(refused.out).toContain("200k");
    expect(JSON.parse(readFileSync(join(small.config, "settings.json"), "utf8")).env).toBeUndefined();

    const tiny = h.box();
    writeSession(tiny.config, tiny.project, [skillListing([["plug:a", "short"]]), reply({})]);
    expect((await run(tiny, ["--apply", "skills", "--yes"])).out).toContain("Not offered");

    const set = h.box();
    seed(set);
    const res = await run(set, ["--apply", "skills", "--yes"], { env: { SLASH_COMMAND_TOOL_CHAR_BUDGET: "50000" } });
    expect(res.out).not.toContain('SLASH_COMMAND_TOOL_CHAR_BUDGET = "20000"');
  });

  it("counts the built-in descriptions that stay listed before naming the ones that go", async () => {
    const b = h.box();
    writeSession(b.config, b.project, [
      skillListing([["loop", "l".repeat(6000)], ["plug:often", "o".repeat(15000)], ["plug:rare", "r".repeat(3000)]]),
      reply({ tools: [toolCall("Skill", { skill: "loop" }), toolCall("Skill", { skill: "plug:often" })] })
    ]);
    expect((await run(b, ["--apply", "skills"])).out).toMatch(/lose their description \(1;.*: plug:often$/m);
  });

  it("lists the settings and rejects an unknown one", async () => {
    const b = h.box();
    seed(b);
    const listed = await run(b, ["--apply"]);
    expect(listed.out).toContain("skills");
    expect(listed.out).toContain("auto-compact-window");
    expect((await run(b, ["--apply", "nope"])).code).toBe(1);
  });
});
