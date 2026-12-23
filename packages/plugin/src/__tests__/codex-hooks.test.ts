import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configBackupFile } from "../config-backup";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureCodexHook, codexHooksFile, codexHookInstalled } from "../codex-hooks";
import { captureForRestore, captureOriginalForRestore, pruneContentCache, restoreCommand, spareCacheDirs } from "../content-cache";
import { processOutput, type LoadedFilter } from "../engine";
import { rewriteShellCommand } from "../hooks-host/pre-tool-rewrite";

let dir: string;
let orig: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tok-codex-"));
  orig = process.env.CODEX_HOME;
  process.env.CODEX_HOME = dir;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (orig === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = orig;
});

const read = () => JSON.parse(readFileSync(codexHooksFile(), "utf8"));

describe("ensureCodexHook", () => {
  it("creates the hooks file with a Bash PreToolUse entry", async () => {
    expect(await ensureCodexHook("/bin/tkr-codex-hook")).toBe("added");
    const pre = read().hooks.PreToolUse;
    expect(pre).toEqual([{ matcher: "Bash", hooks: [{ type: "command", command: "/bin/tkr-codex-hook", timeout: 10 }] }]);
    expect(codexHookInstalled()).toBe(true);
  });

  it("keeps every existing hook and backs the file up first", async () => {
    const existing = {
      hooks: {
        PreToolUse: [{ hooks: [{ type: "command", command: "orca-hook.sh", timeout: 10 }] }],
        Stop: [{ hooks: [{ type: "command", command: "orca-stop.sh" }] }]
      }
    };
    writeFileSync(codexHooksFile(), JSON.stringify(existing));
    expect(await ensureCodexHook("/bin/tkr-codex-hook")).toBe("added");
    const after = read();
    expect(after.hooks.Stop).toEqual(existing.hooks.Stop);
    expect(after.hooks.PreToolUse[0]).toEqual(existing.hooks.PreToolUse[0]);
    expect(after.hooks.PreToolUse).toHaveLength(2);
    expect(JSON.parse(readFileSync(configBackupFile(codexHooksFile()), "utf8"))).toEqual(existing);
  });

  it("is idempotent and refreshes an outdated command", async () => {
    await ensureCodexHook("/old/tkr-codex-hook");
    expect(await ensureCodexHook("/new/tkr-codex-hook")).toBe("updated");
    expect(await ensureCodexHook("/new/tkr-codex-hook")).toBe("present");
    const pre = read().hooks.PreToolUse;
    expect(pre).toHaveLength(1);
    expect(pre[0].hooks[0].command).toBe("/new/tkr-codex-hook");
  });

  it("refuses to touch an unreadable hooks file", async () => {
    writeFileSync(codexHooksFile(), "{ not json");
    expect(await ensureCodexHook("/bin/tkr-codex-hook")).toBe("error");
    expect(readFileSync(codexHooksFile(), "utf8")).toBe("{ not json");
    expect(existsSync(configBackupFile(codexHooksFile()))).toBe(false);
  });

  it("reports not installed when there is no hooks file", () => {
    expect(codexHookInstalled()).toBe(false);
  });
});

const stableHook = async (mark: string): Promise<string> => {
  const { hookLauncherFile } = await import("../shim/launcher");
  return `[ ! -f '${hookLauncherFile()}' ] || exec /bin/sh '${hookLauncherFile()}' ${mark}`;
};

describe.skipIf(process.platform === "win32")("codexHookCommand", () => {
  it("points the hook at the stable launcher, which records the install", async () => {
    const { codexHookCommand } = await import("../codex-hooks");
    const { readLauncher, hookLauncherFile } = await import("../shim/launcher");
    expect(codexHookCommand("/nonexistent", "/x y/dist/bin/tkr-codex-hook.js")).toBe(await stableHook("tkr-codex-hook"));
    expect(readLauncher(hookLauncherFile())?.target.js).toBe("/x y/dist/bin/tkr-shim.js");
  });

  it("keeps the same command string across installs so Codex never sees a changed hook", async () => {
    const { codexHookCommand } = await import("../codex-hooks");
    expect(codexHookCommand("/a", "/one/dist/bin/tkr-codex-hook.js")).toBe(codexHookCommand("/b", "/two/dist/bin/tkr-codex-hook.js"));
  });
});

describe.skipIf(process.platform === "win32")("removeCodexHook", () => {
  it("removes only the tokmizer hook", async () => {
    const { removeCodexHook, codexHooksFile } = await import("../codex-hooks");
    const { mkdirSync, writeFileSync: wf, readFileSync: rf } = await import("node:fs");
    mkdirSync(join(codexHooksFile(), ".."), { recursive: true });
    wf(codexHooksFile(), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "mine" }, { type: "command", command: "/x/tkr-codex-hook" }] }] } }));
    expect(await removeCodexHook()).toBe("removed");
    expect(JSON.parse(rf(codexHooksFile(), "utf8")).hooks.PreToolUse).toEqual([{ matcher: "Bash", hooks: [{ type: "command", command: "mine" }] }]);
    expect(await removeCodexHook()).toBe("absent");
  });
});

describe("Codex source reads and strict sed", () => {
  const context = { host: "codex" as const, sessionId: "s", cwd: process.cwd() };
  const route = (cmd: string): string | null => rewriteShellCommand(cmd, context, "tkr-exec", () => {});

  it.each([
    "cat src/index.ts",
    "nl -ba notes.txt",
    "cat Makefile",
    "cat app.log src/index.ts",
    "bash -lc 'cat src/index.ts'",
    "cd src && cat index.ts",
    "cat 'my notes.txt'",
    'cat "src dir/index.ts"',
    "cat my\\ module.py",
    "cat package.json"
  ])("leaves the source read %s as typed", (cmd) => {
    expect(route(cmd)).toBeNull();
  });

  it("still routes a log read and the other segments", () => {
    expect(route("cat build.log")).toBe("tkr-exec cat build.log");
    expect(route("cat src/index.ts && git status")).toBe("cat src/index.ts && tkr-exec git status");
  });

  it.each([
    "cat package-lock.json",
    "cat yarn.lock",
    "cat dist/app.min.js",
    "cat /var/log/syslog",
    "cat app.log.1",
    "cat server.out.2",
    "cat 'my build.log'",
    'cat "logs dir/app.log"',
    "cat my\\ build.log"
  ])("still routes the data read %s", (cmd) => {
    expect(route(cmd)).toBe(`tkr-exec ${cmd}`);
  });

  it("keeps routing source reads for other hosts", () => {
    expect(rewriteShellCommand("cat src/index.ts", { ...context, host: "cursor" }, "tkr-exec", () => {})).toBe("tkr-exec cat src/index.ts");
  });

  it.each(["grep -n 'f(x)' a.ts", 'grep -n "f(x)" a.ts', "find . \\( -name a -o -name b \\)", "cat a\\(1\\).log"])("accepts the quoted parentheses of %s", (cmd) => {
    expect(route(`${cmd} && git status`)).toContain("tkr-exec git status");
  });

  it.each(["sed -n 1p src/été/a+b@2.ts", "sed -n '1,80p' a.ts", "sed -n 12p a.ts b.ts", 'sed -n "3,9p" a.ts'])("accepts %s as inspection only", (sed) => {
    expect(route(`${sed} && git status`)).toBe(`${sed} && tkr-exec git status`);
  });

  it.each([
    "sed -i '1d' a.ts",
    "sed -n '1p' -i a.ts",
    "sed -n 1p a.ts --in-place",
    "sed -n '1,2p;w out' a.ts",
    "sed -n '1p' -- a.ts",
    "sed -n -e 1p a.ts",
    "sed -n 'w out' a.ts",
    "sed -n '1e id' a.ts",
    "sed -n 1p *",
    "sed -n 1p \\-i a.ts",
    "sed -n 1p {-i,a.ts}",
    "sed '1,80p' a.ts",
    "sed -n 1p a.ts > out",
    "sed -n '1p ;w out' a.ts",
    "sed -n '1p ;e id' a.ts",
    'sed -n "1p ;w out" a.ts',
    "sed -n 1p' ;w out' a.ts",
    "sed -n '1p\nw out' a.ts",
    "sed -n '1p' 'a.ts\n-i' b.ts",
    "sed -n '1p ;w out' a.ts | head",
    "sed -n 1p a.ts(e:'touch pwned':)",
    "sed -n 1p a.ts(+f)",
    "sed -n 1p =id",
    "cat a.ts(e:'touch pwned':)",
    "cat a.log(+f)",
    'head -5 "a b".log(e:"id":)',
    "ls (#qN) src"
  ])("refuses the whole line for %s", (sed) => {
    expect(route(`${sed} && git status`)).toBeNull();
  });
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("restore cache when the Tokmizer home is read-only", () => {
  const saved = { home: process.env.TOKMIZER_HOME, tmp: process.env.TMPDIR, spare: process.env.TOKMIZER_SPARE_DIR };
  let locked: string;
  let tmp: string;
  const original = Array.from({ length: 300 }, (_, i) => `line ${i} é ${"x".repeat(20)}`).join("\n") + "\n";

  beforeEach(() => {
    locked = mkdtempSync(join(tmpdir(), "tok-locked-"));
    tmp = mkdtempSync(join(tmpdir(), "tok-tmp-"));
    chmodSync(locked, 0o500);
    process.env.TOKMIZER_HOME = join(locked, "home");
    process.env.TMPDIR = tmp;
    process.env.TOKMIZER_SPARE_DIR = tmp;
  });
  afterEach(() => {
    if (saved.spare === undefined) delete process.env.TOKMIZER_SPARE_DIR;
    else process.env.TOKMIZER_SPARE_DIR = saved.spare;
    if (saved.tmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved.tmp;
    if (saved.home === undefined) delete process.env.TOKMIZER_HOME;
    else process.env.TOKMIZER_HOME = saved.home;
    chmodSync(locked, 0o700);
    rmSync(locked, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  });

  const capture = async (): Promise<string> =>
    /\[tkr restore ([0-9a-f]+)\]/.exec(await captureOriginalForRestore(original, "short\n"))![1]!;
  const fallback = (): string => join(tmp, `tokmizer-cache-${process.getuid!()}`);

  it("keeps the original under TMPDIR and restores it byte for byte", async () => {
    delete process.env.TOKMIZER_SPARE_DIR;
    const id = await capture();
    expect((await restoreCommand([id])).stdout).toBe(original);
    expect((await restoreCommand([id, "--lines", "2:2"])).stdout).toBe(`line 1 é ${"x".repeat(20)}\n`);
    expect(statSync(fallback()).mode & 0o077).toBe(0);
    expect(statSync(join(fallback(), id)).mode & 0o077).toBe(0);
  });

  it("refuses a tampered, linked or shared fallback", async () => {
    const id = await capture();
    const file = join(fallback(), id);
    writeFileSync(file, "planted\n");
    expect((await restoreCommand([id])).code).toBe(1);
    rmSync(file);
    const outside = join(tmp, "outside");
    writeFileSync(outside, original);
    symlinkSync(outside, file);
    expect((await restoreCommand([id])).code).toBe(1);
    rmSync(file);
    writeFileSync(file, original);
    chmodSync(fallback(), 0o777);
    expect((await restoreCommand([id])).code).toBe(1);
  });

  const age = (file: string): void => {
    const past = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000);
    utimesSync(file, past, past);
  };
  const store = async (text: string): Promise<string> =>
    /\[tkr restore ([0-9a-f]+)\]/.exec(await captureOriginalForRestore(text, "short\n"))![1]!;

  it("purges expired fallback entries when pruning", async () => {
    const id = await store(original);
    age(join(fallback(), id));
    await pruneContentCache();
    expect(readdirSync(fallback())).toEqual([]);
  });

  it("purges expired fallback entries when it writes a new one", async () => {
    const id = await store(original);
    age(join(fallback(), id));
    const next = await store(`${original}more\n`);
    expect(readdirSync(fallback()).sort()).toEqual([next, `${next}.meta`]);
  });

  it("caps the size of the fallback directory", async () => {
    const id = await store(original);
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(fallback(), id), past, past);
    process.env.TOKMIZER_CCR_DIR_CAP_BYTES = String(Buffer.byteLength(original) + 100);
    const next = await store(`${original}more\n`);
    delete process.env.TOKMIZER_CCR_DIR_CAP_BYTES;
    expect(readdirSync(fallback()).sort()).toEqual([next, `${next}.meta`]);
  });

  it("warns that a fallback entry holding only the cut part is partial", async () => {
    const shown = await captureForRestore(original, "head part\n");
    const id = /\[tkr restore ([0-9a-f]+)\]/.exec(shown)![1]!;
    expect((await restoreCommand([id])).stderr).toContain("partial entry");
  });

  it("uses only TOKMIZER_SPARE_DIR when it is set", async () => {
    const chosen = mkdtempSync(join(tmpdir(), "tok-chosen-"));
    process.env.TOKMIZER_SPARE_DIR = chosen;
    const id = await capture();
    expect(existsSync(fallback())).toBe(false);
    expect(await spareCacheDirs()).toEqual([join(chosen, `tokmizer-cache-${process.getuid!()}`)]);
    expect((await restoreCommand([id])).stdout).toBe(original);
    rmSync(chosen, { recursive: true, force: true });
  });

  it("lists and searches only its own directory when it can write there", async () => {
    const id = await store(original);
    chmodSync(locked, 0o700);
    expect((await restoreCommand(["--list"])).stdout).not.toContain(id);
    expect((await restoreCommand(["--grep", "line 5 é"])).code).toBe(1);
    expect((await restoreCommand([id])).stdout).toBe(original);
  });

  it("prints a stored label without control characters", async () => {
    const id = await store(original);
    const file = join(fallback(), `${id}.meta`);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), label: "npm\u001b]0;x\u0007" }));
    expect((await restoreCommand(["--list"])).stdout).toContain("npm?]0;x?");
  });

  it("lists and searches fallback entries", async () => {
    const id = await store(original);
    expect((await restoreCommand(["--list"])).stdout).toContain(id);
    expect((await restoreCommand(["--grep", "line 5 é"])).stdout).toContain(`${id}:6:line 5 é`);
    expect((await restoreCommand([id.slice(0, 10)])).stdout).toBe(original);
  });

  it("does not use a fallback directory that is a link", async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "tok-else-"));
    symlinkSync(elsewhere, fallback());
    expect(await captureOriginalForRestore(original, "short\n")).toBe(original);
    expect(readdirSync(elsewhere)).toEqual([]);
    const stray = join(elsewhere, "0123456789abcdef");
    writeFileSync(stray, original, { mode: 0o600 });
    age(stray);
    await pruneContentCache();
    expect(existsSync(stray)).toBe(true);
    rmSync(elsewhere, { recursive: true, force: true });
  });
});

describe("Read of a large text or diff file", () => {
  const readTool = { slug: "read-tool", match_command: "^read-tool:", matchRegex: /^read-tool:/, priority: 70, transform: "smart-read", preserve_exact: true, max_lines: 400, scale_with_level: false, strip_lines_matching: [] } as unknown as LoadedFilter;
  const resolver = async (): Promise<LoadedFilter> => readTool;
  const rows = Array.from({ length: 1500 }, (_, i) => `row ${i} ${"x".repeat(30)}`).join("\n") + "\n";

  it.each(["a.txt", "a.diff", "a.patch"])("is delivered whole: %s", async (name) => {
    const result = await processOutput(`read-tool: read /w/${name}`, rows, null, { resolver, exitCode: 0 });
    expect(result.output).toBe(rows);
  });

  it("keeps only the head under YOLO so no shown line is renumbered", async () => {
    const result = await processOutput("read-tool: read /w/a.csv", rows, null, { resolver, exitCode: 0, yolo: true });
    const source = rows.split("\n");
    const shown = result.output.split("\n");
    expect(shown.at(-1)).toBe("[YOLO: omitted]");
    shown.slice(0, -2).forEach((line, index) => expect(line).toBe(source[index]));
  });
});
