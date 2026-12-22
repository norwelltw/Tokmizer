import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPreToolUseOutput, bundledRestore, rewrite, rewriteAllowed, rewriteShellCommand, ruleMatchesCommand, type HookHost } from "../hooks-host/pre-tool-rewrite";
import { claudeConfigDir } from "../claude-config-dir";

let root: string;
let home: string;
let project: string;

function write(path: string, content: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
}

function claudeSettings(permissions: Record<string, string[]>): void {
  write(join(home, ".claude", "settings.json"), { permissions });
}

function claudeHook(command: string, permission_mode = "default"): Record<string, unknown> | null {
  const out = buildPreToolUseOutput(
    { tool_name: "Bash", tool_input: { command }, session_id: "s", cwd: project, permission_mode },
    "claude-code", "TKR", () => {}, {}, process.env.PATH, () => "claude"
  );
  return out ? JSON.parse(out).hookSpecificOutput : null;
}

function rewriteFor(host: HookHost, command: string): string | null {
  return rewriteShellCommand(command, { host, sessionId: "s", cwd: project }, "TKR", () => {});
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tkr-perm14-"));
  home = join(root, "home");
  project = join(root, "project");
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  for (const name of ["CLAUDE_CONFIG_DIR", "CLAUDE_PROJECT_DIR", "XDG_CONFIG_HOME", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "OPENCODE_PERMISSION"]) vi.stubEnv(name, "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("file rules of Claude Code keep applying to shell file commands", () => {
  it("leaves file readers as typed when a Read rule denies or asks", () => {
    claudeSettings({ deny: ["Read(./.env)"], allow: ["Bash(cat:*)", "Bash(grep:*)"] });
    expect(claudeHook("cat .env")).toBeNull();
    expect(claudeHook("grep -r SECRET .env")).toBeNull();
    for (const command of ["cat .env", "head -5 .env", "ls && tail .env", "timeout 5 cat .env", "sed -n 1,5p .env"]) {
      expect(claudeHook(command, "bypassPermissions"), command).toBeNull();
    }
  });

  it("leaves file writers as typed when an Edit or Write rule denies", () => {
    claudeSettings({ deny: ["Edit(./.env)"] });
    expect(claudeHook("truncate -s0 .env", "bypassPermissions")).toBeNull();
    expect(claudeHook("echo a | tee .env", "bypassPermissions")).toBeNull();
    claudeSettings({});
    expect(claudeHook("echo a | tee .env", "bypassPermissions")).not.toBeNull();
    claudeSettings({ ask: ["Write(./.env)"] });
    expect(claudeHook("echo a | tee .env", "bypassPermissions")).toBeNull();
  });

  it("still shortens commands that read no named file", () => {
    claudeSettings({ deny: ["Read(./.env)"] });
    expect(claudeHook("git status", "bypassPermissions")).not.toBeNull();
    for (const command of ["git diff", "npm run install", "cargo install ripgrep", "docker compose ls", "npx vitest run src/file", "git commit -m 'sort the ls output'"]) {
      const ruled = claudeHook(command, "bypassPermissions");
      claudeSettings({});
      expect(ruled, command).toEqual(claudeHook(command, "bypassPermissions"));
      claudeSettings({ deny: ["Read(./.env)"] });
    }
    expect(claudeHook("git diff", "bypassPermissions")).not.toBeNull();
    for (const command of ["git diff --no-index .env other", "npm test && cat .env", "sudo cat .env", "env A=1 timeout 5 cat .env", "bash -c 'cat .env'", "echo .env | xargs cat", "npm exec -c 'cat .env'", "pnpm exec cat .env", "git -c alias.x='!cat .env' x", "doppler run -- cat .env", "if true; then /bin/cat .env; fi"]) {
      expect(claudeHook(command, "bypassPermissions"), command).toBeNull();
    }
  });

  it("still shortens file readers without a file rule", () => {
    claudeSettings({ deny: ["Bash(git push:*)"], allow: ["Read(./src/**)"] });
    expect(claudeHook("cat notes.txt", "bypassPermissions")).not.toBeNull();
  });
});

describe("rules holding quotes, variables or braces match anywhere in the command", () => {
  it.each([
    ['git commit -m "wip" *', 'ls && git commit -m "wip"'],
    ['git commit -m "wip" *', 'timeout 5 git commit -m "wip" --no-verify'],
    ['git commit -m "wip" *', 'ls; (git commit -m "wip")'],
    ["cat $HOME/.netrc", "ls; cat $HOME/.netrc"],
    ["git reset --hard HEAD@{1}", "git status && git reset --hard HEAD@{1}"]
  ])("%s", (rule, command) => {
    expect(ruleMatchesCommand(rule, command)).toBe(true);
  });

  it("sees a word cut by a line continuation", () => {
    expect(ruleMatchesCommand("git push *", "git pu\\\nsh origin main")).toBe(true);
    expect(ruleMatchesCommand("git push *", "git \\\n  push origin main")).toBe(true);
  });

  it("answers fast for many rules and a long message", () => {
    const words = Array.from({ length: 480 }, (_, i) => `word${i}`).join(" ");
    claudeSettings({ deny: Array.from({ length: 200 }, (_, i) => `Bash(tool${i} push *)`) });
    const start = performance.now();
    expect(claudeHook(`git commit -m '${words}'`, "bypassPermissions")).not.toBeNull();
    expect(performance.now() - start).toBeLessThan(1500);
  });

  it("answers fast for a rule with many stars", () => {
    expect(ruleMatchesCommand("*a*a*a*a*b", "a".repeat(2000))).toBe(false);
    expect(ruleMatchesCommand("*a*b", "xaxxb y")).toBe(true);
    expect(ruleMatchesCommand("npm run *:prod", "npm run build:prod --x")).toBe(true);
    expect(ruleMatchesCommand("npm run *:prod", "npm run build:production")).toBe(false);
    expect(ruleMatchesCommand("npm*", "npmx test")).toBe(true);
  });

  it("survives thousands of backslashes before line breaks", () => {
    expect(ruleMatchesCommand("git push *", `echo ${"\\".repeat(30_000)}${"\n".repeat(30_000)}`)).toBe(false);
  });

  it("does not match a different command", () => {
    expect(ruleMatchesCommand('git commit -m "wip" *', 'ls && git commit -m "done"')).toBe(false);
  });
});

describe("a shell comment cannot hide the next command", () => {
  const hidden = "ls # '\nrm -rf x # '";

  it("never approves it for Codex, Cursor or Antigravity", () => {
    vi.stubEnv("CODEX_HOME", join(home, ".codex"));
    for (const host of ["codex", "cursor", "antigravity"] as const) {
      expect(rewriteAllowed(hidden, host, project), host).toBe(false);
      expect(rewriteFor(host, hidden), host).toBeNull();
    }
  });

  it("keeps rewriting a command whose hash is an argument", () => {
    expect(rewriteAllowed("grep -rn '#include' src", "cursor", project)).toBe(true);
  });
});

describe("configuration folders", () => {
  it("reads the deny rules of OPENCODE_CONFIG_DIR", () => {
    const dir = join(root, "opencode");
    write(join(dir, "opencode.json"), { permission: { bash: { "cat *": "deny" } } });
    expect(rewriteAllowed("cat a", "opencode", project)).toBe(true);
    vi.stubEnv("OPENCODE_CONFIG_DIR", dir);
    expect(rewriteAllowed("cat a", "opencode", project)).toBe(false);
    expect(rewriteAllowed("ls", "opencode", project)).toBe(true);
  });

  it("resolves CLAUDE_CONFIG_DIR against the home folder or the project", () => {
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "~/alt" }, home)).toBe(join(home, "alt"));
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "alt", CLAUDE_PROJECT_DIR: project }, home)).toBe(join(project, "alt"));
  });
});

describe("bundled restore", () => {
  it("does not replace a command a rule denies", () => {
    const script = join(root, "tkr.js");
    write(script, "");
    const command = "tkr restore 0123456789abcdef";
    expect(bundledRestore(command, project, "", script)).not.toBeNull();
    write(join(root, "alt", "settings.json"), { permissions: { deny: ["Bash(tkr:*)"] } });
    expect(bundledRestore(command, project, "", script, { configDir: join(root, "alt") })).toBeNull();
    claudeSettings({ deny: ["Bash(tkr:*)"] });
    expect(bundledRestore(command, project, "", script)).toBeNull();
    write(join(home, ".claude", "settings.json"), "{,}");
    expect(bundledRestore(command, project, "", script)).not.toBeNull();
  });
});

describe("commands that must keep streaming or keep their file intact", () => {
  it.each(["nice npm run dev", "timeout 9 npm run dev", "timeout -s INT 9 npm run dev", "timeout --signal INT 9 npm run dev", "timeout --kill-after 5 9 npm run dev", "nice --adjustment 5 npm run dev", "stdbuf --output L tail -f x", "nice -n 5 tail -f x", "stdbuf -oL tail -f x", "nohup npm run dev", "time npm run dev"])("%s", (command) => {
    expect(rewrite(command, "TKR")).toBe(command);
  });

  it.each(["{ exec >f; }; ls", "if true; then exec > log; fi; ls"])("%s", (command) => {
    expect(rewrite(command, "TKR")).toBe(command);
  });

  it("still wraps a finite command behind the same prefixes", () => {
    expect(rewrite("timeout 9 npm test", "TKR")).toBe("TKR timeout 9 npm test");
  });
});

describe("linked worktree", () => {
  it("leaves a quoted script that starts with git", () => {
    write(join(project, ".git"), "gitdir: /elsewhere\n");
    expect(claudeHook("bash -c 'git status; ls'", "bypassPermissions")).toBeNull();
    expect(claudeHook("bash -c 'ls; wc -l a'", "bypassPermissions")).not.toBeNull();
  });
});
