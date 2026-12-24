import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { processCapturedOutput, streamsSplit } from "../exec/wrapper";
import { selectFilter, setFilterResolver, type FilterResolver, type LoadedFilter } from "../engine";
import { readFilterDir } from "../engine/loader";
import { Settings } from "../contracts";
import { loadSettingsCache } from "../settings-cache";
import { readContentCache } from "../content-cache";
import { setYoloMode } from "../yolo-mode";

vi.mock("../state", () => ({ loadState: vi.fn().mockResolvedValue({ token: "fixture", plan: "pro", allowedFilters: null }) }));
vi.mock("../settings-cache", () => ({ loadSettingsCache: vi.fn() }));
vi.mock("../learn/recorder", () => ({ recordEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../learn/telemetry", () => ({ recordTelemetry: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../daemon/resolver", () => ({ installDaemonResolver: vi.fn(), closeDaemonResolver: vi.fn() }));

let filters: Map<string, LoadedFilter>;
let resolver: FilterResolver;
let home: string;

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./fixtures/test-failures/${name}`, import.meta.url)), "utf8");
}

function restored(text: string): Promise<string | null> {
  const hash = /\[tkr restore ([0-9a-f]+)\]\n?$/.exec(text.trimEnd())?.[1];
  expect(hash).toBeDefined();
  return readContentCache(hash!);
}

beforeAll(async () => {
  filters = await readFilterDir(fileURLToPath(new URL("../../filters", import.meta.url)));
  resolver = async (cmd, allowed) => selectFilter(cmd, filters.values(), allowed, filters);
});

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "tkr-test-failures-"));
  vi.stubEnv("TOKMIZER_HOME", home);
  vi.stubEnv("CLAUDE_CODE_SESSION_ID", "");
  vi.mocked(loadSettingsCache).mockResolvedValue(Settings.parse({ outputVerbosity: "compact", telemetryOptIn: false }));
  setFilterResolver(resolver);
  await setYoloMode(false);
});

afterEach(() => {
  setFilterResolver(null);
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("failing test runs through the command wrapper", () => {
  const run = (argv: string[], stdout: string, stderr: string, exitCode = 1) => processCapturedOutput(
    { argv, stdout, stderr, exitCode, truncated: false, stderrTruncated: false },
    { yolo: false, env: process.env, resolver }
  );

  it("reports each vitest failure once when the run is split over both streams, and restores both", async () => {
    const stdout = fixture("vitest-stdout.txt");
    const stderr = fixture("vitest-stderr.txt");
    const result = await run(["npx", "vitest", "run"], stdout, stderr);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout.match(/^× .*builds admin/gm)).toHaveLength(1);
    expect(result.stdout).toContain("user > builds admin :7:50");
    expect(result.stdout).toContain("TypeError: cannot read properties of undefined (reading 'x')");
    expect(result.stdout).toContain("Tests 9 failed | 26 passed (35)");
    expect(result.stdout.match(/\[tkr restore/g)).toHaveLength(1);
    const original = await restored(result.stdout);
    expect(original).toContain(stdout);
    expect(original).toContain(stderr);
    expect(result.rawBytes).toBeGreaterThanOrEqual(Buffer.byteLength(stdout) + Buffer.byteLength(stderr));
  });

  it("keeps a stderr that is not the test report next to the vitest summary", async () => {
    const stderr = "Error: DATABASE_URL is not set\n    at src/db.ts:4:9\n";
    const result = await run(["npx", "vitest", "run"], fixture("vitest-stdout.txt"), stderr);
    expect(result.stderr).toBe(stderr);
    expect(result.stdout).toContain("Tests 9 failed | 26 passed (35)");
  });

  it("keeps both streams when their reports do not add up to one", async () => {
    const stderr = fixture("vitest-stderr.txt");
    const partial = fixture("vitest-stdout.txt").replace("9 failed | 26 passed (35)", "11 failed | 24 passed (35)");
    const apart = await run(["npx", "vitest", "run"], partial, stderr);
    expect(apart.stderr).toContain("builds admin");
    const twoRuns = await run(["npm", "test"], fixture("vitest-stdout.txt"), stderr + stderr);
    expect(twoRuns.stderr).not.toBe("");
  });

  it("shows what stderr says around the vitest report, short or long", async () => {
    const stdout = fixture("vitest-stdout.txt");
    const report = fixture("vitest-stderr.txt");
    const before = "stderr | src/db.test.ts > db > loads\n[db] query failed: connect ECONNREFUSED 127.0.0.1:5432\n";
    const after = "Error: close timed out after 10000ms\nnpm error code 1\n";
    const result = await run(["npx", "vitest", "run"], stdout, before + report + after);
    expect(result.stdout.match(/^× .*builds admin/gm)).toHaveLength(1);
    expect(result.stderr).toContain("[db] query failed: connect ECONNREFUSED 127.0.0.1:5432");
    expect(result.stderr).toContain("Error: close timed out after 10000ms");
    expect(result.stderr).toContain("npm error code 1");
    expect(result.stderr).not.toContain("Failed Tests");
    expect(await restored(result.stdout)).toContain(before + report + after);
  });

  it("keeps two restorable streams when together they pass the entry limit", async () => {
    const stdout = fixture("vitest-stdout.txt");
    const stderr = fixture("vitest-stderr.txt");
    const limit = Math.max(Buffer.byteLength(stdout), Buffer.byteLength(stderr)) + 100;
    const result = await processCapturedOutput(
      { argv: ["npx", "vitest", "run"], stdout, stderr, exitCode: 1, truncated: false, stderrTruncated: false },
      { yolo: false, env: { ...process.env, TOKMIZER_CCR_ENTRY_MAX_BYTES: String(limit) }, resolver }
    );
    expect(result.stderr).toContain("builds admin");
    expect(`${result.stdout}${result.stderr}`).not.toContain("too large to keep");
  });

  it("keeps the vitest report on stderr when each stream has its own reader", async () => {
    const result = await processCapturedOutput(
      { argv: ["npx", "vitest", "run"], stdout: fixture("vitest-stdout.txt"), stderr: fixture("vitest-stderr.txt"), exitCode: 1, truncated: false, stderrTruncated: false },
      { yolo: false, env: process.env, resolver, splitStreams: true }
    );
    expect(result.stderr).toContain("builds admin");
    const target = (kind: "file" | "pipe" | "null" | "tty", ino: number) => ({
      dev: 1, ino, isFile: () => kind === "file", isCharacterDevice: () => kind === "null" || kind === "tty"
    });
    const split = (out: ReturnType<typeof target>, err: ReturnType<typeof target>, tty: number[] = []) =>
      streamsSplit((fd) => (fd === 1 ? out : err), (fd) => tty.includes(fd));
    expect(split(target("pipe", 1), target("pipe", 2))).toBe(false);
    expect(split(target("file", 1), target("file", 1))).toBe(false);
    expect(split(target("tty", 1), target("tty", 1), [1, 2])).toBe(false);
    expect(split(target("file", 1), target("file", 2))).toBe(true);
    expect(split(target("null", 1), target("pipe", 2))).toBe(true);
    expect(split(target("tty", 1), target("file", 2), [1])).toBe(true);
    expect(streamsSplit(() => { throw new Error("closed"); })).toBe(true);
  });

  it("does not merge a cut stream", async () => {
    const result = await processCapturedOutput(
      { argv: ["npx", "vitest", "run"], stdout: fixture("vitest-stdout.txt"), stderr: fixture("vitest-stderr.txt"), exitCode: 1, truncated: false, stderrTruncated: true },
      { yolo: false, env: process.env, resolver }
    );
    expect(result.stderr).toContain("builds admin");
  });

  const WARNING = [
    "warning: unused variable: `unused`",
    " --> src/lib.rs:2:45",
    "  |",
    "2 | pub fn total() -> i32 { let unused = 1; 0 }",
    "  |                             ^^^^^^ help: prefix it with an underscore: `_unused`",
    "",
    "warning: `bench` (lib) generated 1 warning"
  ].join("\n") + "\n";
  const COMPILING = "   Compiling bench v0.1.0 (/w/rs)\n";
  const FINISHED = "    Finished `test` profile [unoptimized + debuginfo] target(s) in 0.45s\n";
  const RUNNING = "     Running unittests src/lib.rs (target/debug/deps/bench-0716a7d4c4ad07db)\n";

  it("drops cargo progress from stderr and keeps warnings and errors", async () => {
    const error = "error: test failed, to rerun pass `--lib`\n";
    const failed = await run(["cargo", "test"], fixture("cargo.txt"), COMPILING + WARNING + FINISHED + RUNNING + error, 101);
    expect(failed.stderr).toBe(WARNING + error);
    const built = await run(["cargo", "build"], "", COMPILING + WARNING + FINISHED, 0);
    expect(built.stderr).toBe(WARNING);
    expect(built.stdout).toBe("");
    expect(built.filteredBytes).toBe(0);
  });

  it("keeps what the program run by cargo prints on stderr", async () => {
    const own = "Running job 5\n    Checking schema.sql: MISSING column users.email\n    Finished with 3 failed uploads: a.png\n    Updating row 5: constraint violated\n     Running job 7\n";
    const progress = COMPILING + FINISHED + "     Running `target/debug/app`\n";
    const result = await run(["cargo", "run"], "done\n", progress + own, 0);
    expect(result.stderr).toBe(own);
    expect(result.stdout).toBe("done\n");
    expect((await run(["cargo", "run"], "", progress + own, 1)).stderr).toBe(own);
  });

  it("keeps the versions cargo update reports", async () => {
    const stderr = "     Locking 1 package to latest compatible version\n    Updating serde v1.0.100 -> v1.0.200\n";
    for (const args of [["update"], ["update", "--dry-run"], ["install", "ripgrep"], ["xtask", "build"]]) {
      expect((await run(["cargo", ...args], "", stderr, 0)).stderr).toBe(stderr);
    }
    expect((await run(["cargo", "build"], "", stderr, 0)).stderr).toBe("    Updating serde v1.0.100 -> v1.0.200\n");
  });

  it("keeps the running test target when cargo is stopped", async () => {
    const stderr = WARNING + FINISHED + RUNNING;
    expect((await run(["cargo", "test"], "", stderr, 143)).stderr).toBe(stderr);
  });

  it("says cargo: ok once when a build prints nothing but progress", async () => {
    for (const argv of [["cargo", "build"], ["cargo", "+nightly", "clippy"], ["cargo", "b", "--release"]]) {
      const result = await run(argv, "", COMPILING + FINISHED, 0);
      expect(`${result.stdout}${result.stderr}`).toBe("cargo: ok\n");
    }
    const settled = await processCapturedOutput(
      { argv: ["cargo", "build"], stdout: "", stderr: COMPILING + FINISHED, exitCode: null, truncated: false, stderrTruncated: false },
      { yolo: false, env: process.env, resolver, assumeSuccess: true }
    );
    expect(`${settled.stdout}${settled.stderr}`).toBe("cargo: ok\n");
  });

  it("keeps cargo progress for a verbose run, a bare failure and other commands", async () => {
    for (const flag of ["-v", "-vv", "-rv", "--verbose"]) {
      expect((await run(["cargo", "build", flag], "", COMPILING + FINISHED, 0)).stderr).toBe(COMPILING + FINISHED);
    }
    const bare = await run(["cargo", "build"], "", COMPILING, 101);
    expect(bare.stderr).toBe(COMPILING);
    const other = await run(["node", "build.js"], "", COMPILING + FINISHED, 0);
    expect(other.stderr).toBe(COMPILING + FINISHED);
  });

  it("keeps the last lines of a long cargo failure and can restore the whole stderr", async () => {
    const many = Array.from({ length: 80 }, (_, i) => `   Compiling crate${i} v1.0.${i}\n`).join("");
    const error = "error[E0308]: mismatched types\n --> src/lib.rs:3:5\n";
    const result = await run(["cargo", "build"], "", many + error, 101);
    expect(result.stderr).toContain(error.trim());
    expect(result.stderr).not.toContain("Compiling");
    expect(await restored(result.stderr)).toBe(many + error);
  });

  it("summarises jest, which reports only on stderr", async () => {
    const stderr = fixture("jest.txt");
    const result = await processCapturedOutput(
      { argv: ["npx", "jest", "--ci"], stdout: "", stderr, exitCode: 1, truncated: false, stderrTruncated: false },
      { yolo: false, env: process.env, resolver }
    );
    expect(result.stderr).toContain("cart › lookup missing src/cart.js:2:41");
    expect(result.stderr).toContain("Expected: 11");
    expect(await restored(result.stderr)).toBe(stderr);
  });

  it("keeps stderr of other failing commands untouched", async () => {
    const stderr = fixture("jest.txt");
    const result = await processCapturedOutput(
      { argv: ["node", "build.js"], stdout: "", stderr, exitCode: 1, truncated: false, stderrTruncated: false },
      { yolo: false, env: process.env, resolver }
    );
    expect(result.stderr).toBe(stderr);
  });
});
