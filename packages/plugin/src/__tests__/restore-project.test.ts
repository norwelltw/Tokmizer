import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listContentCache, restoreCommand } from "../content-cache";
import { Settings } from "../contracts";
import type { FilterResolver } from "../engine";
import { FilterDef } from "../engine/schema";
import { processCapturedOutput } from "../exec/wrapper";
import { processToolOutput } from "../hooks-host/post-tool-process";

vi.mock("../state", () => ({ loadState: vi.fn().mockResolvedValue({ token: "fixture", plan: "pro", allowedFilters: ["captured"] }) }));
vi.mock("../settings-cache", () => ({ loadSettingsCache: vi.fn(async () => Settings.parse({ outputVerbosity: "minimal", telemetryOptIn: false })) }));
vi.mock("../learn/recorder", () => ({ recordEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../learn/telemetry", () => ({ recordTelemetry: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../daemon/resolver", () => ({ installDaemonResolver: vi.fn(), closeDaemonResolver: vi.fn() }));

const lines = (name: string): string => Array.from({ length: 400 }, (_, i) => `${name} ${i}: detail ${i * 19}`).join("\n");
const definition = FilterDef.parse({ slug: "captured", match_command: ".*", max_lines: 20 });
const resolver: FilterResolver = async () => ({ ...definition, matchRegex: /.*/ });
let home: string;
let project: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "tkr-restore-project-")));
  project = join(home, "other");
  mkdirSync(join(project, ".git"), { recursive: true });
  vi.stubEnv("TOKMIZER_HOME", join(home, "state"));
  vi.stubEnv("CLAUDE_CODE_SESSION_ID", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("a saved output belongs to the project of its command", () => {
  it.each([["stdout", 0], ["stderr", 0], ["stderr", 1]] as const)("for %s with exit code %i, whatever the folder of the process that saves it", async (stream, exitCode) => {
    const output = { stdout: "", stderr: "", [stream]: lines(stream) };
    await processCapturedOutput({ argv: ["demo"], ...output, exitCode, truncated: false, stderrTruncated: false }, { yolo: false, env: process.env, resolver, cwd: project });
    expect((await listContentCache()).map((entry) => entry.project)).toEqual([project]);
    expect((await restoreCommand(["--list"], project)).stdout).toContain("demo");
  });

  it.each([
    ["Read", { file_path: "/x/a.log" }, { file: { content: lines("read") } }],
    ["Glob", { pattern: "**/*" }, lines("src/file")],
    ["Bash", { command: "demo" }, { stdout: lines("bash"), stderr: "" }]
  ])("for the %s tool", async (tool_name, tool_input, tool_response) => {
    const shown = await processToolOutput({ tool_name, tool_input, tool_response, cwd: project } as Parameters<typeof processToolOutput>[0], { resolver, inferCwd: false });
    expect(shown).not.toBeNull();
    expect((await listContentCache()).map((entry) => entry.project)).toEqual([project]);
  });

  it("names no project when the folder is unknown", async () => {
    await processToolOutput({ tool_name: "Read", tool_input: { file_path: "/x/a.log" }, tool_response: { file: { content: lines("read") } } } as Parameters<typeof processToolOutput>[0], { resolver, inferCwd: false });
    expect((await listContentCache()).map((entry) => entry.project)).toEqual([null]);
  });
});
