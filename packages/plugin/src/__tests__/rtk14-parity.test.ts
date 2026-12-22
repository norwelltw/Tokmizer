import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadFilters, processOutput, selectFilter, setFilterResolver } from "../engine";
import { __resetCache } from "../engine/loader";
import { __resetMatcherCache } from "../engine/matcher";

const LEVELS = ["normal", "compact", "minimal"] as const;
type Level = (typeof LEVELS)[number];

const fixture = (name: string): string => readFileSync(fileURLToPath(new URL(`./fixtures/test-failures/${name}.txt`, import.meta.url)), "utf8");

beforeEach(() => {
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
});

async function run(cmd: string, output: string, verbosity: Level, exitCode = 0): Promise<string> {
  return (await processOutput(cmd, output, null, { verbosity, exitCode })).output;
}

function unfold(output: string): string[] {
  return output.trimEnd().split("\n").flatMap((line) => {
    const m = /^(\S*\/)(?: \(\*(\.\S+)\))?: (.+)$/.exec(line);
    return m ? m[3]!.split(" ").map((name) => `${m[1] === "./" ? "" : m[1]}${name}${m[2] ?? ""}`) : [line];
  });
}

describe("path lists", () => {
  const paths = [
    ".gitignore", "README.md", "package.json",
    ...Array.from({ length: 90 }, (_, i) => `packages/app/src/m${Math.floor(i / 9)}/part${i}.ts`),
    "packages/app/src/m9/deep/one.test.ts", "packages/app/src/m9/deep/two.test.ts",
    "packages/app/src/styles/base.css", "packages/app/src/styles/index.ts",
    "tools/run"
  ];
  const raw = `${paths.join("\n")}\n`;

  it.each([
    "git ls-files", "git ls-files packages/app", "git ls-files -co --exclude-standard", "git ls-files --others --exclude-standard",
    "git ls-tree -r --name-only HEAD", "git ls-tree --name-only -r HEAD packages/app", "git ls-tree -r --name-status HEAD",
    "git diff --name-only main", "git diff --cached --name-only", "jj file list", "jj file list -r @-", "jj --no-pager file list"
  ])("%s keeps every path, in order, in far fewer bytes", async (cmd) => {
    for (const level of LEVELS) {
      const output = await run(cmd, raw, level);
      expect(unfold(output), level).toEqual(paths);
      expect(output.length, level).toBeLessThan(raw.length / 2);
    }
  });

  it("leaves names it cannot fold safely on their own line", async () => {
    const odd = ["src/lib/one.ts", "src/lib/two.ts", "\"src/lib/caf\\303\\251.ts\"", "src/lib/with space.ts", "src/lib/three.ts", "src/lib/four.ts", "a/x.ts", "a/y.ts", "build/"];
    const output = await run("git ls-files -o --directory", `${odd.join("\n")}\n`, "minimal");
    expect(output).toBe("src/lib/ (*.ts): one two\n\"src/lib/caf\\303\\251.ts\"\nsrc/lib/with space.ts\nsrc/lib/ (*.ts): three four\na/x.ts\na/y.ts\nbuild/\n");
  });

  it("keeps a flat listing whole", async () => {
    const flat = `${Array.from({ length: 60 }, (_, i) => `entry-${i}`).join("\n")}\n`;
    for (const level of LEVELS) expect(unfold(await run("git ls-tree --name-only HEAD", flat, level)), level).toEqual(flat.trimEnd().split("\n"));
  });

  it.each([
    "git ls-files -z", "git ls-files -s", "git ls-files --stage", "git ls-files -t", "git ls-files -v", "git ls-files -ct", "git ls-files --eol",
    "git ls-files --format='%(path)'", "git ls-tree -r HEAD", "git ls-tree -rz --name-only HEAD", "git ls-tree -r --name-only -z HEAD",
    "git diff --name-only -z", "git diff --name-status main", "git diff --name-only --stat main"
  ])("%s is not taken for a path list", async (cmd) => {
    const { filterId } = await processOutput(cmd, "a/b.ts\na/c.ts\n", null, { verbosity: "minimal", exitCode: 0 });
    expect(filterId).not.toBe("path-list");
  });

  it("says nothing when the list is empty", async () => {
    for (const cmd of ["git ls-files -m", "git diff --name-only", "git ls-tree -r --name-only HEAD none"]) expect(await run(cmd, "", "minimal"), cmd).toBe("");
  });
});

describe("jj", () => {
  const diff = `Modified regular file src/a.txt:\n${Array.from({ length: 400 }, (_, i) => `   ${i + 1}    ${i + 1}: line ${i} \u001b[31mold\u001b[39m\u001b[32mnew\u001b[39m\n\n`).join("")}`;

  it.each([
    "jj diff", "jj diff --git", "jj diff --stat", "jj show @-", "jj status", "jj file show a.txt", "jj file annotate a.txt", "jj interdiff --from a --to b",
    "jj log -p", "jj log -r 'all()' -s", "jj log --stat", "jj log --git -r @", "jj log -T commit_id --no-graph", "jj op log -p", "jj op log -d -n 20", "jj op show", "jj evolog -p", "jj", "jj --no-pager diff", "jj --no-pager log -p"
  ])("%s is complete", async (cmd) => {
    for (const level of LEVELS) expect(await run(cmd, diff, level), level).toBe(diff);
  });

  it.each(["jj log", "jj log -r 'all()'", "jj log --no-graph", "jj op log", "jj operation log", "jj --no-pager log", "jj -R /repo --color=never log -n 200"])("%s is still shortened", async (cmd) => {
    const log = `${Array.from({ length: 150 }, (_, i) => `○  change${i} me@example.com 2026-12-22 14:40:27 0875b2dc\n│  change number ${i}`).join("\n")}\n`;
    for (const level of LEVELS) expect((await run(cmd, log, level)).length, level).toBeLessThan(log.length / 2);
  });
});

describe("vitest 5", () => {
  it("does not repeat values the message already gives", async () => {
    for (const level of LEVELS) {
      const output = await run("npx vitest run", fixture("vitest5-failures"), level, 1);
      expect(output, level).toContain("expected 'a' to be 'b'");
      expect(output, level).not.toMatch(/^\s*(?:Expected: "b"|Received: "a")$/m);
      expect(output.match(/^× /gm), level).toHaveLength(6);
    }
  });

  it("keeps values the message does not give", async () => {
    const report = (message: string, expected: string, received: string) => ` FAIL  a.test.js > t\nAssertionError: ${message}\n\nExpected: ${expected}\nReceived: ${received}\n\n ❯ a.test.js:3:1\n\n⎯⎯⎯⎯[1/1]⎯\n\n Test Files  1 failed (1)\n      Tests  1 failed (1)\n`;
    for (const [message, expected, received] of [
      ["expected 'aaaa…' to be 'aaab…' // Object.is equality", "\"aaaab\"", "\"aaabb\""],
      ["step 10 failed", "1", "0"],
      ["expected 10 to be 21", "1", "0"],
      ["expected 1 to be 0", "1", "0"]
    ] as const) {
      const output = await run("npx vitest run", report(message, expected, received), "minimal", 1);
      expect(output, message).toContain(`Expected: ${expected}`);
      expect(output, message).toContain(`Received: ${received}`);
    }
    expect(await run("npx vitest run", report("step 10: expected 0 to be 1 // Object.is equality", "1", "0"), "minimal", 1)).not.toContain("Expected:");
  });

  it("shows a single hidden line rather than a marker for it", async () => {
    const output = await run("npx vitest run", fixture("vitest5-cart"), "minimal", 1);
    expect(output).not.toContain("(1 more lines omitted)");
  });

  it("summarizes a file that does not load", async () => {
    const raw = fixture("vitest5-suite");
    for (const level of LEVELS) {
      const output = await run("npx vitest run", raw, level, 1);
      expect(output, level).toContain("src/broken.test.js");
      expect(output, level).toContain("Cannot find module './nope.js'");
      expect(output, level).toContain("import { missing } from \"./nope.js\";");
      expect(output.length, level).toBeLessThan(raw.length / 2);
    }
  });

  it("does not summarize suites when tests failed without details", async () => {
    const raw = fixture("vitest5-suite").replace("Tests  no tests", "Tests  2 failed (2)");
    expect(await run("npx vitest run", raw, "minimal", 1)).toContain("2 failed (2)");
    expect((await processOutput("npx vitest run", raw, null, { verbosity: "minimal", exitCode: 1 })).failureSummary).toBeUndefined();
  });

  it("reduces an all-passing run to its counts", async () => {
    expect(await run("npx vitest run", fixture("vitest5-pass"), "minimal")).toMatch(/^ Test Files {2}1 passed \(1\)\n {6}Tests {2}12 passed \(12\)\n {3}Duration {2}\d+ms\n$/);
  });
});

describe("several commands in one line", () => {
  const names = (sign: string) => Array.from({ length: 6 }, (_, i) => `${sign}src/generated/part${i}.ts`);
  const mixed = `src/a/one.ts\nsrc/a/two.ts\ndiff --git a/list.txt b/list.txt\n@@ -1,6 +1,6 @@\n${[...names("-"), ...names("+")].join("\n")}\n`;

  it.each([
    "git diff --name-only main && git diff main", "bash-tool: git diff --name-only main\ngit diff main", "git ls-files src; git diff", "git ls-files src && cat list.txt",
    "git ls-files src | ./scripts/check.sh", "git diff --name-only main | while read f; do grep -Hn foo $f; done", "jj file list src && jj diff",
    "find src -name '*.ts' && git diff", "fd ts src; git diff", "ls src && git diff"
  ])("%s never rewrites the lines of the other command", async (cmd) => {
    const lines = new Set(mixed.split("\n"));
    for (const level of LEVELS) {
      const output = await run(cmd, mixed, level);
      expect(output.split("\n").filter((line) => !lines.has(line) && !line.startsWith("…")), level).toEqual([]);
    }
  });

  it.each([
    "cd app && git ls-files", "git ls-files src; git ls-files lib", "git ls-files src\ngit ls-files lib", "git ls-files && echo ok", "git ls-files 'src/*.ts|x;y'", "git ls-files \\\n  src", "FOO=1 git ls-files src"
  ])("%s is still folded", async (cmd) => {
    const raw = `${Array.from({ length: 20 }, (_, i) => `src/generated/part${i}.ts`).join("\n")}\n`;
    const result = await processOutput(cmd, raw, null, { verbosity: "minimal", exitCode: 0 });
    expect(result.filterId).toBe("path-list");
    expect(unfold(result.output)).toEqual(raw.trimEnd().split("\n"));
  });

  it("keeps a jj diff whole after a jj log", async () => {
    const raw = Array.from({ length: 300 }, (_, i) => `    ${i}: line ${i}\n`).join("");
    for (const cmd of ["jj log -n 1 && jj diff", "bash-tool: jj log -n 1\njj diff", "jj log -n 3; jj status"]) {
      for (const level of LEVELS) expect(await run(cmd, raw, level), `${cmd} ${level}`).toBe(raw);
    }
  });

  it("still condenses tests and builds run after a jj command", async () => {
    const failures = fixture("vitest5-failures");
    expect((await run("jj new && npx vitest run", failures, "minimal", 1)).length).toBeLessThan(failures.length / 2);
    const build = Array.from({ length: 900 }, (_, i) => `built module ${i} in ${i % 7} ms\n`).join("");
    expect((await run("bash-tool: jj st\nnpm run build", build, "minimal")).length).toBeLessThan(build.length / 2);
  });
});

describe("exact outputs", () => {
  it("does not fold a list holding a name that reads like a fold", async () => {
    const raw = "docs/ (*.md): a b\nsrc/generated/one.ts\nsrc/generated/two.ts\nsrc/generated/three.ts\n";
    expect(await run("git ls-files", raw, "minimal")).toBe(raw);
  });

  it("keeps blank lines that follow a fold marker in a file", async () => {
    const raw = "x\n… 4 lines folded …\n\n\n\ny\n";
    for (const level of LEVELS) expect(await run("jj file show a.txt", raw, level), level).toBe(raw);
  });
});

describe("failures outside the test report", () => {
  it("stays raw when fewer failed files are listed than counted", async () => {
    const raw = fixture("vitest5-suite").replace(/Test Files {2}.*/, "Test Files  2 failed | 3 passed (5)").replace("Tests  no tests", "Tests  9 passed (9)");
    expect(raw).toContain("2 failed | 3 passed (5)");
    expect((await processOutput("npx vitest run", raw, null, { verbosity: "minimal", exitCode: 1 })).failureSummary).toBeUndefined();
  });

  it.each([
    ["node:test", "✖ refunds the full amount (1.2ms)\nℹ tests 3\nℹ pass 2\nℹ fail 1\n"],
    ["node:test TAP", "not ok 1 - refunds the full amount\n# tests 3\n# pass 2\n# fail 1\n"],
    ["tsc", "src/pay.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.\n"],
    ["eslint", "/work/app/src/pay.ts\n  1:1  error  'refund' is not defined  no-undef\n\n✖ 1 problem (1 error, 0 warnings)\n"],
    ["pytest", readFileSync(fileURLToPath(new URL("./fixtures/test-failures/pytest-quiet.txt", import.meta.url)), "utf8")]
  ])("does not hide a %s failure next to a vitest one", async (_name, other) => {
    for (const name of ["vitest5-suite", "vitest5-cart"]) {
      for (const raw of [`${other}${fixture(name)}`, `${fixture(name)}${other}`]) {
        for (const level of LEVELS) {
          const output = await run("npm test --workspaces", raw, level, 1);
          expect(output, `${name} ${level}`).toContain(other.split("\n").find((l) => /refund|TS2322|FAILED/.test(l))!.trim());
        }
      }
    }
  });
});
