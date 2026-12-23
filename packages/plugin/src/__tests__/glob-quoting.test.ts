import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildPreToolUseOutput, quoteZshGlobs } from "../hooks-host/pre-tool-rewrite";

let root: string;
let project: string;
let config: string;
let pathEnv: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "tkr-glob-")));
  project = join(root, "project");
  config = join(root, "config");
  const bin = join(root, "bin");
  for (const dir of [project, config, bin]) mkdirSync(dir, { recursive: true });
  for (const tool of ["grep", "rg", "head"]) {
    writeFileSync(join(bin, tool), "#!/bin/sh\n");
    chmodSync(join(bin, tool), 0o755);
  }
  pathEnv = bin;
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function settings(permissions: Record<string, string[]>) {
  writeFileSync(join(config, "settings.json"), JSON.stringify({ permissions }));
}

function run(command: string, options: { shell?: string; host?: "claude-code" | "codex"; mode?: string; exec?: string | null } = {}) {
  const out = buildPreToolUseOutput(
    { tool_name: "Bash", permission_mode: options.mode ?? "default", session_id: "s", cwd: project, tool_input: { command, description: "d" } },
    options.host ?? "claude-code",
    options.exec === undefined ? "tkr-exec" : options.exec,
    () => {},
    { configDir: config },
    pathEnv,
    () => "",
    options.shell ?? "/bin/zsh"
  );
  return out ? JSON.parse(out).hookSpecificOutput : null;
}

describe("zsh glob quoting", () => {
  it.each([
    ["grep -rn foo --include=*.ts .", "grep -rn foo --include='*.ts' ."],
    ["grep -rn foo . --exclude=*.min.js --exclude-dir=node_modules*", "grep -rn foo . --exclude='*.min.js' --exclude-dir='node_modules*'"],
    ["grep -rn 'a|b' src --include=*.ts 2>/dev/null | head -20", "grep -rn 'a|b' src --include='*.ts' 2>/dev/null | head -20"],
    ["cd src && grep -rn foo --include=*.t? --include=[ab].js .; grep -c x --include=*.md -r .", "cd src && grep -rn foo --include='*.t?' --include='[ab].js' .; grep -c x --include='*.md' -r ."],
    ["grep -rn 'x$|`y`|>#{a}' . --include=*.ts; echo ---; grep -c z -r . --include=*.ts", "grep -rn 'x$|`y`|>#{a}' . --include='*.ts'; echo ---; grep -c z -r . --include='*.ts'"],
    ["rg -n foo --glob=!*.test.ts --glob=*.ts", "rg -n foo --glob='!*.test.ts' --glob='*.ts'"]
  ])("quotes %s", (cmd, expected) => {
    expect(run(cmd)).toEqual({ hookEventName: "PreToolUse", updatedInput: { command: expected, description: "d" } });
  });

  it.each([
    "grep -rn foo --include=*.{ts,tsx} .",
    "grep -rn foo --include=\\*.ts .",
    "grep -rn foo --include=$EXT* .",
    "grep -rn foo --include=~/x* .",
    "grep -rn foo --include=*.`echo ts` .",
    "grep -rn foo --include='*.ts' .",
    "grep -rn foo --include=*.'ts' .",
    "grep -rn foo --include=*.(ts|js) .",
    "grep -rn foo --include=*.<1-9> .",
    "grep -rn foo --include=a.ts .",
    "grep -rn 'x --include=*.ts y' .",
    "grep -rn \"x --include=*.ts\" .",
    "grep -rn x\\ --include=*.ts .",
    "ssh h 'grep -rn foo --include=*.ts .'",
    "bash -c 'grep -rn foo --include=*.ts .'",
    "cat <<EOF\ngrep --include=*.ts\nEOF",
    "grep -rl foo --include=*.ts . | xargs sed -i '' s/a/b/",
    "grep -rl foo --include=*.ts . && rm x",
    "grep -rn foo --include=*.ts . > out.txt",
    "grep -rn \"$(rm x)\" . --include=*.ts",
    "grep -rn \"it's $(rm x)\" . --include=*.ts",
    "grep -rn \\' . --include=*.ts; rm $F \\'",
    "find . '-delete'; grep -r x . --include=*.ts",
    "sh -c 'rm \"$F\"'; grep -r x . --include=*.ts",
    "grep -r x . --include=*.ts; echo y > f",
    "grep -r x . --include=*.ts; echo $(rm x)",
    "rg foo --include=*.ts",
    "grep foo --glob=*.ts",
    "echo --include=*.ts",
    "grep -rn foo --include=*.json ~/.claude/"
  ])("leaves %s", (cmd) => {
    expect(run(cmd)).toBeNull();
  });

  it("only acts in Claude Code on zsh, never during fail-open", () => {
    const cmd = "grep -rn foo --include=*.ts .";
    expect(run(cmd, { shell: "/bin/bash" })).toBeNull();
    expect(run(cmd, { shell: "" })).toBeNull();
    expect(run(cmd, { exec: null })).toBeNull();
    expect(run(cmd, { host: "codex" })?.updatedInput?.command ?? cmd).not.toContain("'*.ts'");
  });

  it("adds no permission decision, whatever the permission mode", () => {
    for (const mode of ["default", "acceptEdits", "dontAsk", "plan", "auto", "bypassPermissions"]) {
      const out = run("grep -rn foo --include=*.ts .", { mode });
      expect(out.permissionDecision).toBeUndefined();
      expect(out.updatedInput.command).toContain("--include='*.ts'");
    }
  });

  it("leaves a command that a deny or ask rule names, but not one an allow rule covers", () => {
    const cmd = "grep -rn foo --include=*.ts .";
    for (const permissions of [{ deny: ["Bash(grep:*)"] }, { ask: ["Bash(grep:*)"] }]) {
      settings(permissions);
      expect(run(cmd)).toBeNull();
    }
    settings({ allow: ["Bash(grep:*)"] });
    expect(run(cmd)?.updatedInput.command).toBe("grep -rn foo --include='*.ts' .");
  });

  it.each([16_000, 64_000, 200_000])("stays fast on a run of %i glob characters that never becomes a word", (size) => {
    const cmd = `grep x --include=${"*".repeat(size)}"`;
    const started = performance.now();
    expect(quoteZshGlobs(cmd, project, { configDir: config }, "/bin/zsh")).toBe(cmd);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
