import { readStdin } from "../stdin";
import { isEntryModule } from "../entry";
import { readSessionEvents, buildSessionRecap, pruneSessions, RESTORE_HINT } from "../session-log";
import { forgetSession } from "../repeat-guard";
import { telemetryNoticeLine } from "../telemetry-hint";
import { codexHookNoticeLine } from "../codex-hook-notice";

type SessionStartPayload = {
  session_id?: string;
  source?: string;
};

export async function recapForSessionStart(payload: SessionStartPayload): Promise<string | null> {
  if (payload.source !== "compact" && payload.source !== "resume") return null;
  if (!payload.session_id) return null;
  const events = readSessionEvents(payload.session_id);
  const recap = buildSessionRecap(events);
  return recap || null;
}

async function main(): Promise<void> {
  const raw = await readStdin();
  if (!raw) process.exit(0);
  let payload: SessionStartPayload;
  try {
    payload = JSON.parse(raw) as SessionStartPayload;
  } catch {
    process.exit(0);
  }
  const notices = [await telemetryNoticeLine().catch(() => null), codexHookNoticeLine()].filter((n): n is string => n !== null);
  const output = sessionStartOutput(await handleSessionStart(payload), notices.length ? notices.join("\n") : null);
  if (output) process.stdout.write(output);
}

export function sessionStartOutput(recap: string | null, notice: string | null): string | null {
  if (!notice) return recap;
  return JSON.stringify({
    systemMessage: notice,
    ...(recap ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: recap } } : {})
  });
}

export async function handleSessionStart(payload: SessionStartPayload): Promise<string | null> {
  try {
    pruneSessions();
  } catch {}
  if (payload.session_id && payload.source !== "startup") forgetSession(payload.session_id);
  const recap = await recapForSessionStart(payload);
  const note = payload.source !== "resume" && (await compressionOn()) ? RESTORE_NOTE : null;
  const body = note ? recap?.replace(`\n${RESTORE_HINT}`, "") ?? null : recap;
  return [body, note].filter((part): part is string => part !== null).join("\n\n") || null;
}

export const RESTORE_NOTE = "Tokmizer cuts long command output. `[tkr restore <id>]` marks a cut: run `tkr restore <id>` (`--lines a:b` for a range) instead of re-running the command. Clean successes carry no marker; `tkr restore --list` shows their saved originals.";

async function compressionOn(): Promise<boolean> {
  try {
    const { loadSettingsCache } = await import("../settings-cache");
    return (await loadSettingsCache()).enabled;
  } catch {
    return false;
  }
}

const entry = process.argv[1] ?? "";
if (isEntryModule(entry, import.meta.url, "session-recap")) {
  main().catch(() => {
    process.exit(0);
  });
}
