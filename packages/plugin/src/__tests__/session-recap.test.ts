import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleSessionStart, RESTORE_NOTE } from "../hooks-host/session-recap";
import { forgetReminder, reminderDue } from "../hooks-host/reducer-prompt-submit";
import { recordSessionEvent, sessionFile } from "../session-log";
import { rememberOutput } from "../repeat-guard";
import { Settings } from "../contracts";

const out = `x\n${"y".repeat(3000)}`;

beforeAll(() => {
  process.env.TOKMIZER_HOME = mkdtempSync(join(tmpdir(), "tkr-recap-"));
});

describe("restore hint", () => {
  const hint = "Originals of trimmed outputs stay recoverable";

  it("is cited once after a compaction", async () => {
    recordSessionEvent("hint-compact", { tool: "Read", target: "/src/a.ts" });
    const out = (await handleSessionStart({ session_id: "hint-compact", source: "compact" }))!;
    expect(out).toContain("/src/a.ts");
    expect(out).toContain(RESTORE_NOTE);
    expect(out).not.toContain(hint);
  });

  it("stays in the recap on resume, where the full note is not sent", async () => {
    recordSessionEvent("hint-resume", { tool: "Read", target: "/src/a.ts" });
    const out = (await handleSessionStart({ session_id: "hint-resume", source: "resume" }))!;
    expect(out).toContain(hint);
    expect(out).not.toContain(RESTORE_NOTE);
  });
});

describe("reducer reminder spacing", () => {
  const due = (session: string, level: string, times: number): boolean[] =>
    Array.from({ length: times }, () => reminderDue(session, level));

  it("speaks on the first message and then every 20 messages", () => {
    const sent = due("spacing", "light", 45).flatMap((d, i) => (d ? [i + 1] : []));
    expect(sent).toEqual([1, 21, 41]);
  });

  it("speaks again as soon as the level changes", () => {
    due("level", "light", 3);
    expect(due("level", "max", 2)).toEqual([true, false]);
  });

  it("speaks again after the reducer was switched off", () => {
    due("off", "light", 2);
    forgetReminder("off");
    expect(reminderDue("off", "light")).toBe(true);
  });

  it("speaks when the state cannot be read", () => {
    due("broken", "light", 1);
    writeFileSync(sessionFile("broken").replace(/jsonl$/, "reducer"), "garbage");
    expect(reminderDue("broken", "light")).toBe(true);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("speaks when the state cannot be saved", () => {
    due("frozen", "light", 1);
    chmodSync(sessionFile("frozen").replace(/jsonl$/, "reducer"), 0o400);
    expect(due("frozen", "light", 2)).toEqual([true, true]);
  });
});

describe("reducer prompt-submit hook", () => {
  let home: string;
  let hook: string;

  const settings = (reducer: string): void =>
    writeFileSync(join(home, "settings-cache.json"), JSON.stringify(Settings.parse({ reducer, telemetryOptIn: true })));
  const speaks = (payload: Record<string, unknown>): boolean =>
    execFileSync(process.execPath, [hook], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...process.env, TOKMIZER_HOME: home, TOKMIZER_NETWORK: "0", TOKMIZER_BASE_URL: "http://127.0.0.1:9" }
    }).includes("additionalContext");

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "tkr-prompt-"));
    hook = join(home, "reducer-prompt-submit.mjs");
    mkdirSync(join(home, "skills"));
    const state = { token: "t", jwt: "j", signingSecret: "s", plan: "pro", status: "active", trialEndsAt: null, subEndsAt: null, jwtVersion: 1, installId: "i", lastHeartbeatOkAt: Date.now() };
    writeFileSync(join(home, "state.json"), JSON.stringify(state));
    writeFileSync(join(home, "skills", "reducer-light.md"), "RULESET");
    await build({
      entryPoints: [fileURLToPath(new URL("../hooks-host/reducer-prompt-submit.ts", import.meta.url))],
      outfile: hook,
      bundle: true,
      platform: "node",
      format: "esm",
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
      logLevel: "silent"
    });
  }, 60_000);

  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("spaces the reminder within a Claude session", () => {
    settings("light");
    expect([speaks({ session_id: "claude" }), speaks({ session_id: "claude" })]).toEqual([true, false]);
  });

  it("speaks on every message for another host or without a session", () => {
    settings("light");
    const codex = { session_id: "codex", turn_id: "t1" };
    expect([speaks(codex), speaks(codex), speaks({}), speaks({})]).toEqual([true, true, true, true]);
  });

  it("speaks again after the reducer was switched off and on", () => {
    settings("light");
    speaks({ session_id: "toggle" });
    settings("off");
    expect(speaks({ session_id: "toggle" })).toBe(false);
    settings("light");
    expect(speaks({ session_id: "toggle" })).toBe(true);
  });
});

describe("handleSessionStart", () => {
  it("forgets repeated outputs after a compaction so nothing is stubbed against lost context", async () => {
    const s = `sr-${Date.now()}-1`;
    rememberOutput(s, "main", out, "cat a.md");
    await handleSessionStart({ session_id: s, source: "compact" });
    expect(rememberOutput(s, "main", out, "cat a.md")).toBeNull();
  });

  it("keeps the memory on a fresh startup event", async () => {
    const s = `sr-${Date.now()}-2`;
    rememberOutput(s, "main", out, "cat a.md");
    await handleSessionStart({ session_id: s, source: "startup" });
    expect(rememberOutput(s, "main", out, "cat a.md")).toEqual({ cmd: "cat a.md" });
  });
});
