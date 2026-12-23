#!/usr/bin/env node
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { reducerConfigured } from "./quick-settings";
import { payloadSignals } from "./payload-host";
import { readStdin } from "../stdin";
import { isEntryModule } from "../entry";
import { sessionFile } from "../session-log";

const REMINDER_EVERY = 20;

function reminderFile(sessionId: string): string {
  return sessionFile(sessionId).replace(/jsonl$/, "reducer");
}

export function reminderDue(sessionId: string, level: string): boolean {
  try {
    const file = reminderFile(sessionId);
    let state = "";
    try {
      state = readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
    const [last, count] = state.split(" ");
    const since = Number(count) + 1;
    const due = last !== level || !(since < REMINDER_EVERY);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${level} ${due ? 0 : since}`, { mode: 0o600 });
    return due;
  } catch {
    return true;
  }
}

export function forgetReminder(sessionId: string): void {
  try {
    rmSync(reminderFile(sessionId), { force: true });
  } catch {}
}

function claudeSession(raw: string): string | null {
  try {
    const payload = JSON.parse(raw) as { session_id?: unknown };
    if (payloadSignals(payload).some((host) => host !== "claude-code")) return null;
    return typeof payload.session_id === "string" && payload.session_id ? payload.session_id : null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const raw = process.stdin.isTTY ? "" : await readStdin(2000);
  const sessionId = claudeSession(raw);
  const ctx = reducerConfigured() ? await (await import("../bonuses")).reducerContext("prompt") : null;
  if (!ctx) {
    if (sessionId) forgetReminder(sessionId);
    return;
  }
  if (sessionId && !reminderDue(sessionId, ctx.level)) return;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: ctx.text
      }
    })
  );
}

if (isEntryModule(process.argv[1] ?? "", import.meta.url, "reducer-prompt-submit")) {
  main().catch(() => {});
}
