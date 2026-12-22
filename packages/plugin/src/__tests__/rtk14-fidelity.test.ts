import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFilters, processOutput, selectFilter, setFilterResolver } from "../engine";
import { __resetCache } from "../engine/loader";
import { __resetMatcherCache } from "../engine/matcher";
import { captureForRestore } from "../content-cache";
import { processCapturedOutput } from "../exec/wrapper";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tkr-fid14-"));
  vi.stubEnv("TOKMIZER_HOME", home);
  vi.stubEnv("TOKMIZER_DEV", "1");
  __resetCache();
  __resetMatcherCache();
  setFilterResolver(async (cmd, allowed) => selectFilter(cmd, (await loadFilters()).values(), allowed));
});

afterEach(() => {
  setFilterResolver(null);
  __resetCache();
  __resetMatcherCache();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const LEVELS = ["compact", "minimal"] as const;

async function run(cmd: string, output: string, verbosity: "normal" | "compact" | "minimal" = "compact", exitCode: number | null = 0) {
  return processOutput(cmd, output, null, { verbosity, exitCode });
}

async function delivered(cmd: string, output: string, verbosity: "compact" | "minimal" = "compact"): Promise<string> {
  const r = await run(cmd, output, verbosity);
  return r.output === output ? output : captureForRestore(r.droppedTail ?? null, r.output, process.env, { raw: output, label: cmd, quiet: true });
}

describe("data rows stay data", () => {
  const rows = "id,qty\nbolt,3\nbolt,3\nbolt,3\n\n\nnut,1\n";

  it.each(["sort c.csv", "sed 's/a/b/' c.csv", "cut -d, -f1,2 c.csv", "awk -F, '{print $1}' c.csv", "grep -h bolt a b", "cat a | grep -o bolt", "python dump.py"])("%s keeps repeated and blank lines", async (cmd) => {
    for (const level of LEVELS) expect((await run(cmd, rows, level)).output, level).toBe(rows);
  });

  it.each(["sort c.csv", "uniq c.csv", "tr a b", "cut -d, -f1 c.csv", "awk '{print}' c.csv"])("%s keeps long runs", async (cmd) => {
    const out = `id\n${"bolt,3\n".repeat(12)}\n\n\n\nnut,1\n`;
    for (const level of LEVELS) expect((await run(cmd, out, level)).output, level).toBe(out);
  });

  it("still folds a long run of identical lines, and says how to get them back", async () => {
    const noisy = `start\n${"waiting for the port to open\n".repeat(400)}done\n`;
    const text = await delivered("python wait.py", noisy);
    expect(text).toContain("waiting for the port to open ×400");
    expect(text).toMatch(/\[tkr restore [0-9a-f]{16}\]/);
  });

  it("keeps the log lines a search or a diff was asked for", async () => {
    const info = Array.from({ length: 12 }, (_, i) => `INFO start step ${i}`);
    const found = `${info.join("\n")}\n`;
    expect((await run("grep INFO app.log", found, "minimal")).output).toBe(found);
    const diff = `diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,13 +1,13 @@\n${info.map((l) => ` ${l}`).join("\n")}\n-a\n+b\n`;
    expect((await run("git diff f", diff, "minimal")).output).toContain(info.map((l) => ` ${l}`).join("\n"));
  });

  it("keeps underlines printed by a script", async () => {
    const out = "Title\n~~~~~\nPart\n^^^^\n";
    for (const level of ["normal", ...LEVELS] as const) expect((await run("python doc.py", out, level)).output.trimEnd(), level).toBe(out.trimEnd());
    const trace = `Traceback (most recent call last):\n  File "a.py", line 1, in <module>\n    f(1)\n    ~^^^\nTypeError: no\n`;
    expect((await run("python a.py", trace)).output).not.toContain("~^^^");
  });

  it("keeps INFO lines out of a filtered log only with a way back", async () => {
    const log = Array.from({ length: 80 }, (_, i) => `INFO worker ${i} handled request ${i * 7}`).join("\n") + "\nready\n";
    const text = await delivered("python serve.py", log, "minimal");
    expect(text).not.toBe(log);
    expect(text).toMatch(/\[tkr restore [0-9a-f]{16}\]/);
  });
});

describe("JSON stays valid", () => {
  const json = `${JSON.stringify({ name: "s", weights: Array.from({ length: 60 }, () => 1), rows: Array.from({ length: 20 }, () => ({ a: 0, b: 0 })) }, null, 2)}\n`;

  it.each(["jq . s.json", "curl -s https://example.com/a", "gh api repos/a/b", "aws s3api list-buckets", "cat s.json | python -m json.tool", "python dump.py"])("%s", async (cmd) => {
    for (const level of ["normal", ...LEVELS] as const) {
      const { output } = await run(cmd, json, level);
      expect(JSON.parse(output), level).toEqual(JSON.parse(json));
    }
  });
});

describe("JSON too large to be compacted whole", () => {
  it("does not fold its rows", async () => {
    const big = `${JSON.stringify(Array(100).fill("y".repeat(50)), null, 2)}\n`;
    const { output } = await run("jq . s.json", big);
    expect(output).not.toContain("×");
    expect(JSON.parse(output)).toHaveLength(100);
  });
});

describe("diffs and searches", () => {
  it("shows a change of line endings", async () => {
    const diff = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\r\n+a\n";
    for (const level of LEVELS) expect((await run("git diff f", diff, level)).output).toContain("-a\r\n+a\n");
  });

  it.each(["git log -p", "gh pr diff 3", "diff -u a b", "git diff f"])("%s shows a change of line endings", async (cmd) => {
    const hunk = cmd === "git diff f" ? "@@@ -1 -1 +1 @@@\n--a\r\n++a\n" : "@@ -1 +1 @@\n-a\r\n+a\n";
    const diff = `--- a/f\n+++ b/f\n${hunk}`;
    for (const level of ["normal", ...LEVELS] as const) expect((await run(cmd, diff, level)).output, level).toContain(hunk.trimEnd());
  });

  it("keeps blank and repeated lines of a merge diff", async () => {
    const diff = `diff --cc f\n--- a/f\n+++ b/f\n@@@ -1,5 -1,5 +1,14 @@@\n  a\n  \n  \n  \n  \n${"++0,\n".repeat(10)}`;
    for (const level of LEVELS) expect((await run("git diff f", diff, level)).output, level).toContain(`  a\n  \n  \n  \n  \n${"++0,\n".repeat(9)}`);
  });

  it("gives a way back when a long line is cut", async () => {
    const long = "x".repeat(900);
    const diff = `diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-${long}\n+${long}CHANGED\n`;
    expect(await delivered("git diff f", diff)).toMatch(/…\n[\s\S]*\[tkr restore [0-9a-f]{16}\]/);
  });

  it("gives a way back when repeated lines of a script are folded", async () => {
    const out = `start\n${"tick\n".repeat(40)}done\n`;
    const r = await run("python tick.py", out, "normal");
    expect(r.output).toContain("… (repeated 40x)");
    expect(await captureForRestore(out, r.output, process.env, { raw: out, label: "python tick.py", quiet: true })).toMatch(/\[tkr restore [0-9a-f]{16}\]/);
  });

  it("does not take an ellipsis of the command itself for a cut", async () => {
    expect(await captureForRestore("x".repeat(200), "Loading…\nok\n", process.env, { raw: `Loading…\n${"x".repeat(200)}\nok\n`, quiet: true })).not.toContain("tkr restore");
  });
});

describe("file content at a revision", () => {
  const body = "title\nindex 1234567..89abcde\nx x x\nx x x\nx x x\n\n\nend\n";

  it.each(["git show 3f2a9c1d", 'git show "HEAD:sp ace.txt"', "git cat-file -p HEAD:dup.txt", "git cat-file blob 3f2a9c1d"])("%s is exact", async (cmd) => {
    expect((await run(cmd, body)).output).toBe(body);
  });

  it("says that a cut file is only a partial view", async () => {
    const big = `${Array.from({ length: 2000 }, (_, i) => `row ${i} of the generated table`).join("\n")}\n`;
    for (const argv of [["git", "show", "HEAD:big.txt"], ["git", "cat-file", "-p", "HEAD:big.txt"]]) {
      const r = await processCapturedOutput({ argv, stdout: big, stderr: "", exitCode: 0, truncated: false, stderrTruncated: false }, { yolo: false, env: process.env });
      expect(r.stdout.length).toBeLessThan(big.length);
      expect(r.stdout).toContain("[tkr: partial view;");
    }
  });

  it("still shortens a commit", async () => {
    const commit = `commit ${"a".repeat(40)}\nAuthor: A <a@example.com>\n\n    msg\n\ndiff --git a/f b/f\nindex 1234567..89abcde 100644\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n+b\n`;
    expect((await run("git show 3f2a9c1d", commit)).output).not.toContain("index 1234567");
  });
});

describe("pytest", () => {
  const failing = (extra = "") => `============================= test session starts ==============================
collected 3 items

test_m.py F.s                                                            [100%]

=================================== FAILURES ===================================
____________________________________ test_f ____________________________________

    def test_f():
>       assert 1 == 2
E       assert 1 == 2

test_m.py:4: AssertionError
----------------------------- Captured stdout call -----------------------------
${extra}`;

  it("keeps the final counts whatever the width of the banner", async () => {
    const out = `${failing("hello\n")}=========================== short test summary info ============================
FAILED test_m.py::test_f - assert 1 == 2
= 1 failed, 1 passed, 1 skipped, 1 xfailed, 1 xpassed, 1 warning, 1 error in 0.02s =
`;
    const r = await run("pytest", out, "compact", 1);
    expect(r.output).toContain("1 failed, 1 passed, 1 skipped, 1 xfailed, 1 xpassed, 1 warning, 1 error");
  });

  it.each(["= 5 passed in 0.01s =", "== 3 errors found =="])("does not take a captured %s for the final counts", async (captured) => {
    const out = `${failing(`${captured}\n`)}=========================== short test summary info ============================
FAILED test_m.py::test_f - assert 1 == 2
1 failed, 1 passed in 0.02s
`;
    const r = await run("pytest -q", out, "compact", 1);
    expect(r.failureSummary).toBe(true);
    expect(r.output).toMatch(/1 failed, 1 passed\n?$/);
  });

  it("does not turn a captured banner into a failure", async () => {
    const noise = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
    const out = `${failing(`___ startup banner ___\n${noise}\n`)}=========================== short test summary info ============================
FAILED test_m.py::test_f - assert 1 == 2
========================= 1 failed, 1 passed in 0.02s ==========================
`;
    const r = await run("pytest", out, "compact", 1);
    expect(r.failureSummary).toBe(true);
    expect(r.output).not.toMatch(/× .*startup banner/);
    expect(r.output).toContain("test_f");
  });

  it("does not take the line between two frames for a new failure", async () => {
    const rule = Array(40).fill("_").join(" ");
    const out = `${failing()}${rule}

    def helper():
>       raise ValueError(1)
E       ValueError: 1

test_m.py:9: ValueError
=========================== short test summary info ============================
FAILED test_m.py::test_f - assert 1 == 2
========================= 1 failed, 1 passed in 0.02s ==========================
`;
    expect((await run("pytest", out, "compact", 1)).output.match(/^× /gm)).toHaveLength(1);
  });

  it("keeps both details when two files fail in a test of the same name", async () => {
    const block = (file: string, a: number) => `____________________________________ test_same ____________________________________

    def test_same():
>       assert ${a} == 0
E       assert ${a} == 0

${file}:2: AssertionError
`;
    const out = `============================= test session starts ==============================
collected 2 items

=================================== FAILURES ===================================
${block("test_a.py", 11)}${block("test_b.py", 22)}=========================== short test summary info ============================
FAILED test_a.py::test_same - assert 11 == 0
FAILED test_b.py::test_same - assert 22 == 0
============================== 2 failed in 0.02s ===============================
`;
    const { output } = await run("pytest", out, "compact", 1);
    expect(output).toContain("test_a.py:2");
    expect(output).toContain("test_b.py:2");
  });
});

describe("many pytest failures", () => {
  it("are read in linear time", async () => {
    const n = 40_000;
    const blocks = Array.from({ length: n }, (_, i) => `____________________________________ test_${i} ____________________________________\n\nE   assert ${i}\n\ntest_m.py:${i + 1}: AssertionError`).join("\n");
    const entries = Array.from({ length: n }, (_, i) => `FAILED test_m.py::test_${i} - assert ${i}`).join("\n");
    const out = `=================================== FAILURES ===================================\n${blocks}\n=========================== short test summary info ============================\n${entries}\n========================= ${n} failed in 9.02s ==========================\n`;
    const start = performance.now();
    await run("pytest", out, "compact", 1);
    expect(performance.now() - start).toBeLessThan(2500);
  });
});

describe("kubectl", () => {
  it("never hides a pod in trouble inside the cut", async () => {
    const pods = Array.from({ length: 120 }, (_, i) => `worker-${String(i).padStart(3, "0")}   1/1     Running   0   3d`);
    pods[46] = "worker-046   0/1     CrashLoopBackOff   17   3d";
    pods[48] = "worker-048   1/2     Running   0   3d";
    pods[50] = "worker-050   0/1     Completed   0   3d";
    const out = `NAME         READY   STATUS    RESTARTS   AGE\n${pods.join("\n")}\n`;
    for (const cmd of ["kubectl get pods", "oc get pods"]) {
      const { output } = await run(cmd, out);
      expect(output, cmd).toContain("worker-046");
      expect(output, cmd).toContain("worker-048");
      expect(output, cmd).not.toContain("worker-050");
    }
  });
});

describe("kubectl nodes", () => {
  it("never hides a node that is not ready inside the cut", async () => {
    const nodes = Array.from({ length: 150 }, (_, i) => `node-${String(i).padStart(3, "0")}   ${i === 70 ? "NotReady" : "Ready"}   worker   3d   v1.33.1`);
    const out = `NAME       STATUS   ROLES    AGE   VERSION\n${nodes.join("\n")}\n`;
    const { output } = await run("kubectl get nodes", out);
    expect(output).toContain("node-070");
    expect(output).not.toContain("node-080");
  });
});

describe("a file read inside a compound command", () => {
  const code = `${Array.from({ length: 60 }, (_, i) => `export function f${i}(a: number): number {\n  const b = a + ${i};\n  const c = b * 2;\n  const d = c - a;\n  return d;\n}`).join("\n\n")}\n`;

  it.each(["cat a.ts; ls scripts", "wc -l a.ts; cat a.ts", "bash-tool: cd x && cat a.ts && git status", "head -200 a.ts; echo ---; sed -n 1,20p b.ts"])("%s is complete", async (cmd) => {
    expect(code.length).toBeLessThan(16_384);
    expect((await run(cmd, code)).output).toBe(code);
    expect((await run(cmd, code, "normal")).output).toBe(code);
  });

  it("is still shortened at the highest level or after a noisy command", async () => {
    expect((await run("bash-tool: cat a.ts; ls scripts", code, "minimal")).output.length).toBeLessThan(code.length);
    expect((await run("bash-tool: npm run build; cat a.ts", code)).output.length).toBeLessThan(code.length);
  });
});
