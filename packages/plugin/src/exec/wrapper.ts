import spawn from "cross-spawn";
import { windowsCommand } from "./windows-command";
import { existsSync, fstatSync, readFileSync, writeFileSync, mkdirSync, type Stats } from "node:fs";
import { join } from "node:path";
import { constants as osConstants } from "node:os";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { isUtf8 } from "node:buffer";
import { spawnSync } from "node:child_process";
import { isatty } from "node:tty";
import { processOutput, type FilterResolver } from "../engine";
import { readTarget, recordCut, takeReread } from "../reread-ledger";
import { slugKey } from "../contracts";
import { resolveAllowedFilters } from "../default-rules";
import { loadState } from "../state";
import { tokmizerHome } from "../paths";
import { graceExceeded } from "../entitlement";
import { recordEvent } from "../learn/recorder";
import { recordTelemetry } from "../learn/telemetry";
import { OVERSIZED_SHELL_BYTES, recordStat, countedSaving, statCmdLabel, statOutcome } from "../stats";
import { recordSessionEvent } from "../session-log";
import { loadSettingsCache } from "../settings-cache";
import { detectHost, hostOutputCapBytes } from "../host-detect";
import { envWithoutShimDir } from "../shim/install";
import { installDaemonResolver, closeDaemonResolver } from "../daemon/resolver";
import { captureForRestore, captureOriginalForRestore, cleanSuccess, contentCacheLimits, neutralizeMarkers } from "../content-cache";
import { FOLD_MARKER_RE } from "../engine/transforms/smart-code";
import { READ_EDIT_NOTICE } from "../engine/read-notice";
import { normalizeHead, producingSegment } from "../engine/routing";
import { aroundVitestReport } from "../engine/test-failures";
import { stripAnsi } from "../engine/transforms/strip-ansi";
import { yoloEnabled } from "../yolo-mode";
import { selfInvocation, singleBinary } from "../self-command";
import { networkEnabled, networkNoticeMarker } from "../network";
import { shQuote } from "../shim/sh";
import { videoModeEnabled } from "../video-mode";
import { formatTips, unseenTips, videoTips } from "../video-tips";
import { appendPathList, videoLaunch } from "../video-launch";
import { claudeCodePersistChars, PREVIEW_BUDGET_CHARS, previewExcerpt, withoutRestoreHints } from "./host-budget";

const MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const RESTORE_HINT_RE = /\[tkr restore [0-9a-f]+\]\n?$/;
const MIN_STDERR_FILTER_BYTES = 1024;
const ENROLL_KICK_THROTTLE_MS = 60_000;

function shorter(candidate: string, original: string): boolean {
  return candidate.length < original.length && Buffer.byteLength(candidate, "utf8") < Buffer.byteLength(original, "utf8");
}
// Once the direct child has exited, a background descendant may still hold the
// pipes open. Like a shell, stop waiting after a short quiet period (or a hard
// cap if it keeps writing) and keep the child's exit code.
export const POST_EXIT_IDLE_MS = 200;
export const POST_EXIT_MAX_MS = 1000;
export const CAPTURING_ENV = "TOKMIZER_EXEC_CAPTURING";

export function underCapturingExec(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[CAPTURING_ENV] === "1";
}

const TAIL_BYTES = 4096;

function keepTail(tail: Buffer, chunk: Buffer): Buffer {
  return Buffer.concat([tail, chunk.subarray(Math.max(0, chunk.length - TAIL_BYTES))]).subarray(-TAIL_BYTES);
}

function lastLines(tail: Buffer): Buffer {
  let from = tail.length < TAIL_BYTES ? 0 : tail.indexOf(10) + 1;
  if (from === tail.length) from = 0;
  while (from < tail.length && (tail[from]! & 0xc0) === 0x80) from += 1;
  return tail.subarray(tail[from] === 10 ? from + 1 : from);
}

function lastLinesText(tail: Buffer): string {
  const text = lastLines(tail).toString("utf8");
  return text.trim() ? `\n… (last lines)\n${neutralizeMarkers(text, null)}` : "";
}

function decodeBuffered(chunks: Buffer[], truncated: boolean): string {
  const decoder = new StringDecoder("utf8");
  const text = decoder.write(Buffer.concat(chunks));
  return truncated ? text : text + decoder.end();
}

/** A capture cut at the size cap may end inside a character: that tail does not make it another encoding. */
function validUtf8(chunks: Buffer[], truncated: boolean): boolean {
  const bytes = Buffer.concat(chunks);
  if (isUtf8(bytes)) return true;
  if (!truncated) return false;
  for (let cut = 1; cut <= 3 && cut <= bytes.length; cut++) if (isUtf8(bytes.subarray(0, bytes.length - cut))) return true;
  return false;
}

export function kickBackgroundEnroll(): void {
  try {
    if (!networkEnabled() || !existsSync(networkNoticeMarker())) return;
    const tkrBin = process.env.TOKMIZER_TKR_BIN || fileURLToPath(new URL("../bin/tkr.js", import.meta.url));
    if (!singleBinary() && !existsSync(tkrBin)) return;
    const marker = join(tokmizerHome(), "enroll-kick");
    try {
      const last = Number(readFileSync(marker, "utf8"));
      if (Number.isFinite(last) && Date.now() - last < ENROLL_KICK_THROTTLE_MS) return;
    } catch {}
    mkdirSync(tokmizerHome(), { recursive: true, mode: 0o700 });
    writeFileSync(marker, String(Date.now()));
    const [command, ...args] = selfInvocation(tkrBin);
    const child = spawn(command!, [...args, "heartbeat"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true
    });
    child.unref();
  } catch {}
}
export function resolveExecTimeoutMs(env: Record<string, string | undefined>): number {
  const explicit = Number(env.TOKMIZER_EXEC_TIMEOUT_MS);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const host = Number(env.BASH_MAX_TIMEOUT_MS);
  if (Number.isFinite(host) && host > 600000) return host;
  return 600000;
}

const DEFAULT_TIMEOUT_MS = resolveExecTimeoutMs(process.env);

const SIGNALS: Record<string, number> = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6, SIGBUS: 7,
  SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10, SIGSEGV: 11, SIGUSR2: 12, SIGPIPE: 13,
  SIGALRM: 14, SIGTERM: 15
};
export function signalNumber(sig: string): number {
  return (osConstants.signals as Record<string, number | undefined>)[sig] ?? SIGNALS[sig] ?? 15;
}

const SAFE_WORD_RE = /^[A-Za-z0-9_@%+=:,./-]+$/;

// Rebuild a command line from argv for routing/labels without losing the
// word boundaries: arguments holding shell metacharacters (`|`, `;`, spaces…)
// are single-quoted so they are not mistaken for pipelines or separators.
export function commandLine(argv: string[]): string {
  return argv.map((arg) => (SAFE_WORD_RE.test(arg) ? arg : shQuote(arg))).join(" ");
}

function readsFile(cmdLine: string): boolean {
  const segment = producingSegment(cmdLine);
  if (segment === null) return false;
  const command = normalizeHead(segment);
  if (/^git\s+(?:show\s+\S*:|cat-file\s)/.test(command)) return true;
  const [head, ...args] = command.split(/\s+/);
  return /^(?:cat|head|nl)(?:\.exe)?$/i.test(head?.split(/[\\/]/).pop() ?? "") && args.some((arg) => arg !== "" && !arg.startsWith("-"));
}

const CARGO_BUILD_RE = /^(?:b|build|c|check|clippy|t|test|bench|d|doc|r|run)$/;
const CARGO_PROGRESS_RE = new RegExp(`^ *(?:${[
  "(?:Compiling|Checking|Fresh|Downloaded) \\S+ v\\d\\S*(?: \\(.*\\))?",
  "Finished (?:`[^`]+` profile|\\S+) \\[[^\\]]*\\] target\\(s\\) in .*",
  "Running (?:`.*`|unittests \\S+ \\(.*\\)|\\S+\\.rs \\(.*\\))",
  "Updating (?:crates\\.io index|git repository `.*`|`[^`]+` index)",
  "Locking \\d+ packages? to .*",
  "Downloading (?:crates \\.\\.\\.|\\d+ crates?.*)"
].join("|")})$`);

function withoutCargoProgress(argv: string[], stderr: string, env: NodeJS.ProcessEnv): string {
  const start = argv.findIndex((arg) => /(?:^|[\\/])cargo(?:\.exe)?$/.test(arg));
  const stop = argv.indexOf("--");
  const args = start < 0 ? [] : argv.slice(start + 1, stop < 0 ? undefined : stop);
  if (!CARGO_BUILD_RE.test(args.find((arg) => !/^[-+]/.test(arg)) ?? "")) return stderr;
  if (env.CARGO_TERM_VERBOSE === "true" || args.some((arg) => /^(?:-[A-Za-z]*v[A-Za-z]*|--verbose)$/.test(arg))) return stderr;
  return stderr.split("\n").filter((line) => !CARGO_PROGRESS_RE.test(stripAnsi(line).trimEnd())).join("\n");
}

export function streamsSplit(
  stat: (fd: number) => Pick<Stats, "dev" | "ino" | "isFile" | "isCharacterDevice"> = fstatSync,
  tty: (fd: number) => boolean = isatty
): boolean {
  try {
    const [out, err] = [stat(1), stat(2)];
    if (out.dev === err.dev && out.ino === err.ino) return false;
    return out.isFile() || err.isFile() || (out.isCharacterDevice() && !tty(1)) || (err.isCharacterDevice() && !tty(2));
  } catch {
    return true;
  }
}

export type WrapResult = {
  stdout: string;
  stderr: string;
  code: number;
  filterId: string | null;
  rawBytes: number;
  filteredBytes: number;
  truncated: boolean;
};

export async function runWrapped(written: string[]): Promise<WrapResult> {
  let cwd: string | null = null;
  try {
    cwd = process.cwd();
  } catch {}
  const launch = cwd ? videoLaunch(written, cwd) : { argv: written, notice: "", appendPathEnv: {} };
  const argv = launch.argv;
  const notice = launch.notice;
  const [cmd, ...args] = argv;
  if (!cmd) throw new Error("tkr-exec: missing command");
  const yolo = yoloEnabled();

  const env: NodeJS.ProcessEnv = { ...envWithoutShimDir(), [CAPTURING_ENV]: "1" };
  for (const [name, dir] of Object.entries(launch.appendPathEnv)) env[name] = appendPathList(env[name], dir);
  const child = spawn(windowsCommand(cmd, env), args, {
    stdio: ["inherit", "pipe", "pipe"],
    env,
    windowsHide: true
  });

  let spawned = false;
  child.on("spawn", () => {
    spawned = true;
  });
  const forward = (sig: NodeJS.Signals): void => {
    try {
      child.kill(sig);
    } catch {}
  };
  const onSigint = (): void => forward("SIGINT");
  const onSigterm = (): void => forward("SIGTERM");
  // A closed terminal or agent session (SIGHUP) or a quit must stop the command too, not orphan it.
  const onSighup = (): void => forward("SIGHUP");
  const onSigquit = (): void => forward("SIGQUIT");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  if (process.platform !== "win32") {
    process.on("SIGHUP", onSighup);
    process.on("SIGQUIT", onSigquit);
  }

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let truncated = false;
  let stderrTruncated = false;
  let stdoutTail: Buffer = Buffer.alloc(0);
  let stderrTail: Buffer = Buffer.alloc(0);

  // Bytes that are not text (an image, an archive, a video piped to a file) go out untouched:
  // decoding them as UTF-8 would corrupt them, and there is nothing to shorten.
  let binary = false;
  child.stdout?.on("data", (chunk: Buffer) => {
    if (!binary && stdoutBytes < 8192 && chunk.includes(0)) {
      binary = true;
      for (const earlier of stdoutChunks) process.stdout.write(earlier);
      stdoutChunks.length = 0;
    }
    if (binary) {
      process.stdout.write(chunk);
      return;
    }
    if (stdoutBytes >= MAX_BUFFER_BYTES) {
      truncated = true;
      stdoutTail = keepTail(stdoutTail, chunk);
      return;
    }
    const remaining = MAX_BUFFER_BYTES - stdoutBytes;
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
    stdoutChunks.push(slice);
    stdoutBytes += slice.length;
    if (chunk.length > remaining) {
      truncated = true;
      stdoutTail = keepTail(stdoutTail, chunk.subarray(remaining));
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrBytes >= MAX_BUFFER_BYTES) {
      stderrTruncated = true;
      stderrTail = keepTail(stderrTail, chunk);
      return;
    }
    const remaining = MAX_BUFFER_BYTES - stderrBytes;
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
    stderrChunks.push(slice);
    stderrBytes += slice.length;
    if (chunk.length > remaining) {
      stderrTruncated = true;
      stderrTail = keepTail(stderrTail, chunk.subarray(remaining));
    }
  });

  let killTimer: NodeJS.Timeout | undefined;
  let timedOut = false;
  let forceKillTimer: NodeJS.Timeout | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let capTimer: NodeJS.Timeout | undefined;
  let exitCode: number;
  try {
    exitCode = await new Promise<number>((resolve, reject) => {
      child.on("error", (err) => {
        if (killTimer) clearTimeout(killTimer);
        if (spawned) {
          resolve(1);
        } else {
          reject(err);
        }
      });
      let exited: number | null = null;
      const finish = (): void => {
        if (exited == null) return;
        if (killTimer) clearTimeout(killTimer);
        if (idleTimer) clearTimeout(idleTimer);
        if (capTimer) clearTimeout(capTimer);
        resolve(exited);
      };
      const release = (): void => {
        // A background descendant still holds the pipes: stop reading and
        // deliver what the command printed, without killing the descendant.
        for (const stream of [child.stdout, child.stderr]) {
          if (stream && !stream.readableEnded && process.platform !== "win32") {
            spawn("/bin/cat", { stdio: [stream, "ignore", "ignore"], detached: true, cwd: "/" }).on("error", () => {}).unref();
          }
          stream?.destroy();
        }
        finish();
      };
      const armIdle = (): void => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(release, POST_EXIT_IDLE_MS);
      };
      child.on("exit", (c, signal) => {
        if (killTimer) clearTimeout(killTimer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        exited = c != null ? c : signal ? 128 + signalNumber(signal) : 0;
        armIdle();
        capTimer = setTimeout(release, POST_EXIT_MAX_MS);
        child.stdout?.on("data", armIdle);
        child.stderr?.on("data", armIdle);
      });
      child.on("close", (c, signal) => {
        if (exited == null) exited = c != null ? c : signal ? 128 + signalNumber(signal) : 0;
        finish();
      });
      killTimer = setTimeout(() => {
        timedOut = true;
        // Children of the command (a dev server started by a script, a test worker...) would outlive it.
        const tree = descendants(child.pid);
        child.kill("SIGTERM");
        signalAll(tree, "SIGTERM");
        forceKillTimer = setTimeout(() => {
          child.kill("SIGKILL");
          signalAll(tree, "SIGKILL");
        }, 2000);
      }, DEFAULT_TIMEOUT_MS);
      killTimer.unref?.();
    });
  } finally {
    if (killTimer) clearTimeout(killTimer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
    if (idleTimer) clearTimeout(idleTimer);
    if (capTimer) clearTimeout(capTimer);
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.off("SIGHUP", onSighup);
    process.off("SIGQUIT", onSigquit);
  }

  // Text in another encoding (Latin-1 source, a legacy log): decoding it as UTF-8 would replace
  // bytes for good, even when nothing is shortened. Both streams go out as they came.
  if (!binary && !(validUtf8(stdoutChunks, truncated) && validUtf8(stderrChunks, stderrTruncated))) {
    await new Promise<void>((resolve) => process.stdout.write(Buffer.concat(truncated ? [...stdoutChunks, Buffer.from("\n… (output truncated at 10MB)\n… (last lines)\n"), lastLines(stdoutTail)] : stdoutChunks), () => resolve()));
    await new Promise<void>((resolve) => process.stderr.write(Buffer.concat(stderrTruncated ? [...stderrChunks, Buffer.from("\n… (stderr truncated at 10MB)\n… (last lines)\n"), lastLines(stderrTail)] : stderrChunks), () => resolve()));
    return { stdout: "", stderr: "", code: exitCode, filterId: null, rawBytes: 0, filteredBytes: 0, truncated: false };
  }
  const stdout = decodeBuffered(stdoutChunks, truncated);
  const stderr = decodeBuffered(stderrChunks, stderrTruncated);
  if (binary) {
    // Wait for the raw bytes to reach the pipe before the caller exits.
    await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
    return { stdout: "", stderr, code: exitCode, filterId: null, rawBytes: 0, filteredBytes: 0, truncated: false };
  }

  const result = await processCapturedOutput({ argv, stdout, stderr, exitCode, truncated, stderrTruncated }, {
    yolo,
    env: process.env,
    onMissingState: kickBackgroundEnroll,
    splitStreams: streamsSplit()
  });
  result.stdout += lastLinesText(stdoutTail);
  result.stderr += lastLinesText(stderrTail);
  if (notice) result.stdout = `${result.stdout}${result.stdout.length === 0 || result.stdout.endsWith("\n") ? "" : "\n"}${notice}\n`;
  // Say why the command stopped: a silent exit 143 reads like a crash of the command itself.
  if (timedOut) {
    const after = DEFAULT_TIMEOUT_MS >= 60_000 ? `${Math.round(DEFAULT_TIMEOUT_MS / 60_000)} min` : `${Math.round(DEFAULT_TIMEOUT_MS / 1000)} s`;
    result.stderr = `${result.stderr}${result.stderr.length === 0 || result.stderr.endsWith("\n") ? "" : "\n"}tkr: stopped after ${after} (TOKMIZER_EXEC_TIMEOUT_MS). Run it in the background for longer jobs.\n`;
  }
  return result;
}

export type CapturedOutput = {
  argv: string[];
  stdout: string;
  stderr: string;
  exitCode: number | null;
  truncated: boolean;
  stderrTruncated: boolean;
};

export type CapturedContext = {
  yolo: boolean;
  env: NodeJS.ProcessEnv;
  resolver?: FilterResolver;
  onMissingState?: () => void;
  deferAccounting?: (commit: () => Promise<void>) => void;
  cwd?: string | undefined;
  assumeSuccess?: boolean;
  splitStreams?: boolean | undefined;
};

export async function processCapturedOutput(
  { argv, stdout, stderr, exitCode, truncated, stderrTruncated }: CapturedOutput,
  { yolo, env, resolver, onMissingState, deferAccounting, assumeSuccess, splitStreams, ...context }: CapturedContext
): Promise<WrapResult> {
  const settledExit = exitCode ?? (assumeSuccess ? 0 : null);
  const cwd = "cwd" in context ? context.cwd : process.cwd();

  const truncMarker = truncated ? `\n… (output truncated at ${MAX_BUFFER_BYTES / (1024 * 1024)}MB)` : "";
  const stderrTruncMarker = stderrTruncated ? `\n… (stderr truncated at ${MAX_BUFFER_BYTES / (1024 * 1024)}MB)` : "";

  const captured = { stdout, stderr };
  const rawResult = (): WrapResult => {
    const out = captured.stdout + truncMarker;
    const bytes = Buffer.byteLength(out, "utf8");
    return { stdout: out, stderr: captured.stderr + stderrTruncMarker, code: exitCode ?? 0, filterId: null, rawBytes: bytes, filteredBytes: bytes, truncated };
  };

  try {
    const state = await loadState();
    if (!state) onMissingState?.();
    const settings = await loadSettingsCache();
    if (!settings.enabled) return rawResult();
    const sessionId = env.CLAUDE_CODE_SESSION_ID;
    if (sessionId && state?.token) {
      recordSessionEvent(sessionId, {
        tool: "Bash",
        target: argv.join(" "),
        ...(exitCode != null && exitCode !== 0 ? { fail: 1 as const } : {})
      });
    }
    const baseAllowed = state ? resolveAllowedFilters(state.allowedFilters, graceExceeded(state)) : null;
    const disabledKeys = new Set(settings.filters.disabled.map(slugKey));
    const allowed = baseAllowed && disabledKeys.size > 0
      ? new Set([...baseAllowed].filter((s) => !disabledKeys.has(s)))
      : baseAllowed;
    const cmdLine = commandLine(argv);
    if (state && !resolver) installDaemonResolver();
    const processOptions = { verbosity: settings.outputVerbosity, resolver, yolo, exitCode };
    let processed = await processOutput(cmdLine, stdout, allowed, processOptions);
    const around = !yolo && !splitStreams && processed.failureSummary && !truncated && !stderrTruncated ? aroundVitestReport(stderr) : null;
    if (around !== null) {
      const report = `${stdout}${stdout.endsWith("\n") ? "" : "\n"}${stderr}`;
      const merged = await processOutput(cmdLine, report, allowed, processOptions);
      if (merged.failureSummary && Buffer.byteLength(report, "utf8") <= contentCacheLimits(env).entryMaxBytes) {
        processed = merged;
        stdout = report;
        stderr = around;
      }
    }
    const cargo = !yolo && processed.filterId === "cargo";
    const quietStderr = cargo && settledExit !== null && settledExit < 128 ? withoutCargoProgress(argv, stderr, env) : stderr;
    const stderrText = settledExit !== 0 && quietStderr.trim() === "" ? stderr : quietStderr;
    let stderrOut = neutralizeMarkers(stderrText, stderr);
    if (stderrText !== stderr) {
      try {
        const quiet = settledExit === 0 || stderr.length - stderrText.length < MIN_STDERR_FILTER_BYTES;
        stderrOut = await captureForRestore(stderr, stderrText, env, { raw: stderrTruncated ? null : stderr, label: statCmdLabel(cmdLine), cwd, quiet });
      } catch {}
    }
    let stderrRawBytes = 0;
    let stderrFilteredBytes = 0;
    if ((yolo || exitCode === 0 || exitCode == null) && Buffer.byteLength(stderrText, "utf8") >= (yolo ? 1 : MIN_STDERR_FILTER_BYTES)) {
      const errProcessed = await processOutput(cmdLine, stderrText, allowed, {
        verbosity: settings.outputVerbosity,
        resolver,
        yolo,
        exitCode
      });
      if (yolo || errProcessed.output !== stderrText) stderrOut = neutralizeMarkers(errProcessed.output, stderr);
      if (!yolo && errProcessed.output !== stderrText) {
        try {
          stderrOut = await captureForRestore(errProcessed.droppedTail ?? null, errProcessed.output, env, { raw: stderrTruncated ? null : stderr, label: statCmdLabel(cmdLine), cwd, quiet: !errProcessed.failureSummary && cleanSuccess(settledExit, stderr) });
        } catch {}
      }
      stderrRawBytes = errProcessed.rawBytes;
      stderrFilteredBytes = errProcessed.filteredBytes;
    } else if (!yolo && exitCode !== 0 && Buffer.byteLength(stderrText, "utf8") >= MIN_STDERR_FILTER_BYTES) {
      const errProcessed = await processOutput(cmdLine, stderrText, allowed, {
        verbosity: settings.outputVerbosity,
        resolver,
        exitCode
      });
      if (errProcessed.failureSummary || errProcessed.output !== stderrText) {
        try {
          stderrOut = await captureForRestore(errProcessed.droppedTail ?? null, errProcessed.output, env, errProcessed.failureSummary && stderrText === stderr ? { cwd } : { raw: stderrTruncated ? null : stderr, label: statCmdLabel(cmdLine), cwd });
        } catch {
          stderrOut = neutralizeMarkers(errProcessed.output, stderr);
        }
        stderrRawBytes = errProcessed.rawBytes;
        stderrFilteredBytes = errProcessed.filteredBytes;
      }
    }
    if (!stderrTruncated && stderr.length > 0 && !shorter(stderrOut, stderr)) {
      stderrOut = neutralizeMarkers(stderr, stderr);
      stderrRawBytes = 0;
      stderrFilteredBytes = 0;
    }

    const partialRead = !yolo && processed.output !== stdout && readsFile(cmdLine);
    const shown = partialRead
      ? `${processed.output}${processed.output.endsWith("\n") ? "" : "\n"}${READ_EDIT_NOTICE}`
      : processed.output;
    let delivered = neutralizeMarkers(shown, stdout);
    if (!yolo && processed.filteredBytes < processed.rawBytes) {
      try {
        delivered = new RegExp(FOLD_MARKER_RE.source, "m").test(processed.output)
          ? await captureOriginalForRestore(stdout, shown, env, { label: statCmdLabel(cmdLine), cwd })
          : await captureForRestore(processed.droppedTail ?? null, shown, env, { raw: truncated ? null : stdout, label: statCmdLabel(cmdLine), cwd, quiet: !processed.failureSummary && cleanSuccess(settledExit, stdout) });
      } catch {}
    }
    if (!truncated && stdout.length > 0 && !shorter(delivered, stdout)) delivered = neutralizeMarkers(stdout, stdout);
    if (cargo && stdout.length === 0 && stderrOut.trim() !== "") {
      processed = { ...processed, output: "", filteredBytes: 0 };
      delivered = "";
    }
    let tipBlock = "";
    if (exitCode === 0 || exitCode == null) {
      try {
        const candidates = videoTips(cmdLine, `${stdout}\n${stderr}`);
        if (candidates.length > 0 && videoModeEnabled(cwd)) {
          const tips = unseenTips(candidates, sessionId);
          if (tips.length > 0) tipBlock = `${delivered.length === 0 || delivered.endsWith("\n") ? "" : "\n"}${formatTips(tips)}\n`;
        }
      } catch {}
    }
    let deliveredStdout = delivered + truncMarker + tipBlock;
    let deliveredStderr = stderrOut + stderrTruncMarker;
    const host = detectHost(env).host;
    // Claude Code persists an output above its limit and shows a ~2 KB preview:
    // never hand it more than that, with the whole output kept for tkr restore.
    let budgeted = false;
    if (!yolo && host === "claude-code" && stdout.length + stderr.length > claudeCodePersistChars(env) &&
      deliveredStdout.length + deliveredStderr.length > PREVIEW_BUDGET_CHARS) {
      const combined = [stdout, stderr].filter(Boolean).join("\n");
      const shownText = withoutRestoreHints([delivered, stderrOut].filter(Boolean).join("\n"));
      try {
        const capped = await captureOriginalForRestore(combined, previewExcerpt(shownText, PREVIEW_BUDGET_CHARS - truncMarker.length - tipBlock.length), env, { label: statCmdLabel(cmdLine), cwd });
        if (RESTORE_HINT_RE.test(capped)) {
          deliveredStdout = capped + truncMarker + tipBlock;
          deliveredStderr = stderrTruncMarker;
          budgeted = true;
        }
      } catch {}
    }
    const counted = countedSaving(
      processed.rawBytes + Buffer.byteLength(stderr, "utf8"),
      Buffer.byteLength(deliveredStdout, "utf8") + Buffer.byteLength(deliveredStderr, "utf8"),
      hostOutputCapBytes(host)
    );

    let recorded = false;
    const account = async (): Promise<void> => {
      if (recorded) return;
      recorded = true;
      try {
        recordStat(counted.raw, counted.filtered, undefined, false, host, "sh", statCmdLabel(cmdLine), cwd, statOutcome(processed));
        const target = sessionId && !yolo ? readTarget(argv, cwd) : null;
        if (sessionId && target) {
          const reshown = takeReread(sessionId, target, deliveredStdout);
          if (reshown > 0) recordStat(0, reshown, undefined, false, host, "restore", "reread", cwd);
          if (counted.raw <= OVERSIZED_SHELL_BYTES) recordCut(sessionId, target, stdout, deliveredStdout, counted.raw - counted.filtered);
        }

        if (state) {
          await recordEvent({
            cmd: cmdLine,
            filterId: processed.filterId,
            rawBytes: processed.rawBytes,
            filteredBytes: processed.filteredBytes
          });
        }

        await recordTelemetry({
          cmd: cmdLine,
          tokensSaved: Math.max(0, Math.round((counted.raw - counted.filtered) / 4)),
          rawTokens: Math.round(counted.raw / 4),
          optimized: processed.filterId != null,
          telemetryOptIn: settings.telemetryOptIn && (!deferAccounting || (await loadSettingsCache()).telemetryOptIn),
          sessionId,
          host
        });
      } catch {}
    };
    if (deferAccounting) deferAccounting(account);
    else await account();

    return {
      stdout: deliveredStdout,
      stderr: deliveredStderr,
      code: exitCode ?? 0,
      filterId: processed.filterId,
      rawBytes: budgeted ? processed.rawBytes + Buffer.byteLength(stderr, "utf8") : processed.rawBytes + stderrRawBytes,
      filteredBytes: budgeted
        ? Buffer.byteLength(deliveredStdout, "utf8") + Buffer.byteLength(deliveredStderr, "utf8")
        : processed.filteredBytes + stderrFilteredBytes,
      truncated
    };
  } catch {
    return rawResult();
  } finally {
    if (!resolver) closeDaemonResolver();
  }
}

/** Every process below `root`, read once from `ps`; empty on Windows or when `ps` is missing. */
export function descendants(root: number | undefined): number[] {
  if (root == null || process.platform === "win32") return [];
  const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 2000 });
  if (ps.status !== 0 || !ps.stdout) return [];
  const children = new Map<number, number[]>();
  for (const line of ps.stdout.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!pid || ppid == null || Number.isNaN(ppid)) continue;
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const out: number[] = [];
  const queue = [...(children.get(root) ?? [])];
  while (queue.length > 0 && out.length < 4096) {
    const pid = queue.shift()!;
    out.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return out;
}

function signalAll(pids: number[], sig: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, sig);
    } catch {}
  }
}
