import { ensureRunLauncherSync } from "../shim/launcher";
import { claudeConfigDir } from "../claude-config-dir";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve, win32 } from "node:path";
import { parse as parseToml } from "smol-toml";
import { recordUsageSync } from "../usage";
import { selfInvocation, singleBinary } from "../self-command";
import { shQuote } from "../shim/sh";
import { execUsable } from "./exec-health";
import { claudeShellNames, resolvableHead, shadowedByShell, type ShellNames } from "./shell-heads";

const EXCEPTIONS = new Set([
  "tkr", "tkr-exec", "token", "claude",
  "cd", "export", "source", "echo", "mkdir", "rm", "mv", "cp", "chmod", "ln",
  "true", "false", ":", "test", "[", "exit", "return",
  "nohup", "sudo", "doas", "env"
]);

const SHELL_WORDS = new Set([
  "for", "while", "until", "if", "then", "else", "elif", "fi", "do", "done",
  "case", "esac", "select", "function", "time", "coproc", "in",
  "!", "[[", "]]", "{", "}", ".",
  "declare", "typeset", "local", "readonly", "unset", "set", "shift", "trap",
  "wait", "read", "eval", "exec", "break", "continue", "pushd", "popd", "dirs",
  "alias", "unalias", "hash", "ulimit", "umask", "getopts", "let", "shopt",
  "builtin", "command", "compgen", "complete", "disown", "suspend", "jobs",
  "fg", "bg", "kill", "history", "fc", "bind", "enable", "caller", "type",
  "printf", "pwd", "times", "logout", "mapfile", "readarray", "help", "which",
  "print", "whence", "where", "autoload", "zmodload", "setopt", "unsetopt", "emulate", "noglob",
  "rehash", "functions", "bindkey", "zle", "vared", "sched", "limit", "unlimit", "zstyle", "zparseopts", "ttyctl"
]);

const INTERPRETERS = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "fish",
  "python", "python3", "python2", "node", "ruby", "perl", "php", "awk", "sed",
  "deno", "bun"
]);

const LONG_RUNNING = "(?:dev|start|serve|watch|preview)";
const INTERPRETER_TOOL_RE = new RegExp(
  "^(?:\\S*/)?(?:" +
  "bun\\s+(?:install|i|add|remove|rm|update|outdated|audit|test|build|pm|x)(?:\\s|$)" +
  `|bun\\s+run\\s+(?!${LONG_RUNNING}(?:\\s|$))[A-Za-z0-9:_-]+(?:\\s|$)` +
  "|deno\\s+(?:test|lint|fmt|check|compile|install|info|doc|bench|outdated)(?:\\s|$)" +
  `|deno\\s+task\\s+(?!${LONG_RUNNING}(?:\\s|$))[A-Za-z0-9:_-]+(?:\\s|$)` +
  "|python[0-9.]*\\s+-m\\s+(?:pytest|unittest|mypy|ruff|pylint|flake8|black|tox|nox)(?:\\s|$)" +
  "|php\\s+-l(?:\\s|$)" +
  "|php\\s+(?:\\S*/)?(?:phpunit|pest|paratest|phpstan|pint|ecs|php-cs-fixer|psalm|rector|run-tests\\.php)(?:\\s|$)" +
  "|php\\s+artisan\\s+(?!(?:serve|tinker|queue:work|queue:listen|horizon|octane:start|reverb:start|schedule:work|pail|dev)(?:\\s|$))\\S" +
  ")"
);
const WATCH_FLAG_RE = /(?:^|\s)--watch(?:\s|=|$)/;

function interpreterTool(trimmed: string): boolean {
  return INTERPRETER_TOOL_RE.test(trimmed) && !WATCH_FLAG_RE.test(trimmed);
}

const SHELL_C_RE = /^((?:\S*\/)?(sh|bash|zsh|dash|ksh|fish)\s+(-[elux]*c[elux]*)\s+)(['"])/;
const FISH_UNSAFE_RE = /[()$]|(?:^|[;&|\n]\s*)(?:and|or|not|begin|end|if|else|switch|case|while|for|function|return)(?:\s|;|$)/;
const MAX_SHELL_DEPTH = 3;

type ShellScript = { script: string; start: number; end: number; quote: string };

function shellScript(trimmed: string): ShellScript | null {
  const m = SHELL_C_RE.exec(trimmed);
  if (!m) return null;
  const fish = m[2] === "fish";
  if (fish && m[3] !== "-c") return null;
  const quote = m[4]!;
  const start = m[1]!.length + 1;
  const end = trimmed.indexOf(quote, start);
  if (end <= start) return null;
  const rest = trimmed.slice(end + 1);
  if (rest && !/^\s/.test(rest)) return null;
  const script = trimmed.slice(start, end);
  if (quote === '"' && /[$`\\!]/.test(script)) return null;
  if (fish && FISH_UNSAFE_RE.test(script)) return null;
  return { script, start, end, quote };
}

const SCRIPT_SETUP_HEADS = new Set(["cd", "export", "set", "unset", "source", ".", "true", ":", "pushd", "popd"]);

function scriptChainsOutput(script: string): boolean {
  const producing = splitTopLevel(script).filter((seg) => {
    if (seg.kind !== "cmd" || seg.unsafe) return false;
    const head = firstWord(seg.text);
    return head !== "" && !SCRIPT_SETUP_HEADS.has(head) && !ASSIGN_RE.test(head);
  });
  return producing.length > 1;
}

type HeadCheck = { (head: string, segment?: string): boolean; refuses?: (segment: string) => boolean };

function unwrapShellScript(trimmed: string, exec: string, depth: number, headOk: HeadCheck, onWrap?: WrapSink): string | null {
  if (depth >= MAX_SHELL_DEPTH) return null;
  const parsed = shellScript(trimmed);
  if (!parsed) return null;
  const { script, start, end, quote } = parsed;
  const wrapped: string[] = [];
  const inner = rewriteAt(script, exec, depth + 1, headOk, (segment) => wrapped.push(segment));
  if (inner === script) return null;
  if (quote === '"' && /["$`]/.test(inner)) return null;
  const embedded = quote === "'" ? inner.replace(/'/g, "'\\''") : inner;
  const unwrapped = `${trimmed.slice(0, start)}${embedded}${trimmed.slice(end)}`;
  const chained = scriptChainsOutput(script);
  if (onWrap) for (const segment of chained ? [trimmed, ...wrapped] : wrapped) onWrap(segment);
  return chained ? `${exec} ${unwrapped}` : unwrapped;
}

const STREAM_FOLLOW_RE = /(?:^|\s)(?:--follow|-[0-9a-zA-Z]*f[a-zA-Z]*)(?:\s|=|$)/;
const TAIL_FOLLOW_RE = /(?:^|\s)(?:--follow|-[0-9a-zA-Z]*[fF][a-zA-Z]*)(?:\s|=|$)/;
const STREAM_LOG_HEADS = new Set(["docker", "podman", "kubectl", "nerdctl", "docker-compose", "stern", "flyctl"]);
// Mirrors shim/runner.ts PACKAGE_MANAGERS / LONG_RUNNING_SCRIPTS: tkr-exec buffers until exit.
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const LONG_RUNNING_SCRIPT_RE = /^(?:dev|start|serve|preview|watch)(?::\S*)?$/;
const PM_VALUE_FLAGS = new Set(["--filter", "-F", "--dir", "-C", "--prefix", "--workspace", "-w", "--cwd"]);
const PACKAGE_RUNNERS = new Set(["npx", "pnpx", "bunx"]);
const ALWAYS_INTERACTIVE = new Set(["nodemon", "top", "htop", "btop", "watch"]);
const SHORT_WATCH_HEADS = new Set([
  "tsc", "vitest", "jest", "webpack", "rollup", "esbuild", "tsup", "babel", "sass", "tailwindcss", "mocha", "swc", "parcel", "nest"
]);
const WATCH_OPTION_RE = /(?:^|\s)--watch(?:All)?(?:\s|=(?!false(?:\s|$))|$)/;
const SHORT_WATCH_RE = /(?:^|\s)-w(?:\s|$)/;

function isLongRunningCommand(words: string[]): boolean {
  let w = words.map((word) => word.replace(/['"]/g, ""));
  while (w.length > 1 && (w[0] === "env" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]!))) w = w.slice(1);
  let base = basename(w[0] ?? "");
  if (PACKAGE_RUNNERS.has(base) || (PACKAGE_MANAGERS.has(base) && (w[1] === "exec" || w[1] === "dlx"))) {
    w = w.slice(PACKAGE_RUNNERS.has(base) ? 1 : 2).filter((word, i, all) => !(word.startsWith("-") && all.slice(0, i).every((x) => x.startsWith("-"))));
    base = basename(w[0] ?? "");
  } else if (PACKAGE_MANAGERS.has(base)) {
    const positional = w.slice(1).filter((a, i, all) => !a.startsWith("-") && !PM_VALUE_FLAGS.has(all[i - 1] ?? ""));
    if (positional[0] === "workspace") positional.splice(0, 2);
    const script = positional[0] === "run" || positional[0] === "run-script" ? positional[1] : positional[0];
    return script !== undefined && LONG_RUNNING_SCRIPT_RE.test(script);
  }
  const args = w.slice(1);
  const line = args.join(" ");
  const sub = args.find((a) => !a.startsWith("-"));
  if (ALWAYS_INTERACTIVE.has(base)) return true;
  if (WATCH_OPTION_RE.test(line)) return true;
  if (SHORT_WATCH_HEADS.has(base) && SHORT_WATCH_RE.test(line)) return true;
  switch (base) {
    case "next": return sub === "dev" || sub === "start";
    case "vite": return !args.includes("build") && !args.includes("optimize");
    case "vitest": return sub === "watch" || sub === "dev";
    case "cargo": case "dotnet": return sub === "watch";
    case "turbo": {
      const task = sub === "run" ? args.filter((a) => !a.startsWith("-"))[1] : sub;
      return task !== undefined && LONG_RUNNING_SCRIPT_RE.test(task);
    }
    case "nx": {
      const target = sub === "run" ? args.filter((a) => !a.startsWith("-"))[1]?.split(":")[1] : sub;
      return target !== undefined && /^(?:serve|dev|start|watch)$/.test(target);
    }
    case "ping": return !args.some((a) => /^-[a-zA-Z]*c/.test(a));
    case "docker": case "podman": case "nerdctl": case "docker-compose": {
      const compose = base === "docker-compose" ? args : sub === "compose" ? args.slice(args.indexOf("compose") + 1) : null;
      if (compose) return compose.includes("up") && !compose.some((a) => a === "--detach" || /^-[a-zA-Z]*d[a-zA-Z]*$/.test(a));
      return (sub === "stats" && !args.includes("--no-stream")) || sub === "events";
    }
    case "kubectl": return sub === "port-forward" || ((sub === "get" || sub === "rollout") && SHORT_WATCH_RE.test(line)) || /(?:^|\s)--watch-only(?:\s|=|$)/.test(line);
    default: return false;
  }
}

const STREAM_WRAPPERS = new Set(["nice", "timeout", "gtimeout", "stdbuf", "nohup", "time", "command"]);

function withoutStreamWrappers(segment: string): string {
  const words = segment.trim().split(/\s+/);
  let i = 0;
  while (i < words.length - 1 && STREAM_WRAPPERS.has(basename(words[i]!))) {
    const wrapper = basename(words[i]!);
    i += 1;
    while (i < words.length - 1 && words[i]!.startsWith("-")) {
      const valued = (wrapper === "nice" && /^(?:-n|--adjustment)$/.test(words[i]!)) || (wrapper.endsWith("timeout") && /^(?:-[ks]|--kill-after|--signal)$/.test(words[i]!)) || (wrapper === "stdbuf" && /^(?:-[ioe]|--input|--output|--error)$/.test(words[i]!));
      i += valued ? 2 : 1;
    }
    if (wrapper.endsWith("timeout")) i += 1;
  }
  return words.slice(i).join(" ");
}

function isStreamingCommand(segment: string): boolean {
  const trimmed = withoutStreamWrappers(segment);
  const base = basename(firstWord(trimmed));
  if (base === "tail") return TAIL_FOLLOW_RE.test(trimmed);
  if (base === "journalctl") return STREAM_FOLLOW_RE.test(trimmed);
  if (base === "stern") return true;
  if (STREAM_LOG_HEADS.has(base) && /\blogs?\b/.test(trimmed) && STREAM_FOLLOW_RE.test(trimmed)) return true;
  return isLongRunningCommand(trimmed.split(/\s+/));
}

const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const FUNC_DEF_RE = /^[A-Za-z_][A-Za-z0-9_-]*\s*\(\s*\)/;
const FUNC_DEF_ANYWHERE = /(?:^|[;&|\n({])\s*(?:[A-Za-z_][A-Za-z0-9_-]*\s*\(\s*\)|function\s+[A-Za-z_])/;

function basename(word: string): string {
  const slash = word.lastIndexOf("/");
  return slash === -1 ? word : word.slice(slash + 1);
}

function topLevelMask(cmd: string): boolean[] | null {
  const mask: boolean[] = new Array<boolean>(cmd.length).fill(false);
  const stack: string[] = [];
  let i = 0;
  while (i < cmd.length) {
    const c = cmd[i]!;
    const next = cmd[i + 1];
    const ctx = stack[stack.length - 1];
    if (ctx === "'") {
      if (c === "'") stack.pop();
      i += 1;
      continue;
    }
    if (c === "\\") {
      if (next === undefined) return null;
      i += 2;
      continue;
    }
    if (ctx === "$'") {
      if (c === "'") stack.pop();
      i += 1;
      continue;
    }
    if (c === "$" && (next === "(" || next === "{")) {
      stack.push(next === "(" ? ")" : "}");
      i += 2;
      continue;
    }
    if (c === "`") {
      if (ctx === "`") stack.pop();
      else stack.push("`");
      i += 1;
      continue;
    }
    if (ctx === '"') {
      if (c === '"') stack.pop();
      i += 1;
      continue;
    }
    if (c === "$" && next === "'") {
      stack.push("$'");
      i += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      stack.push(c);
      i += 1;
      continue;
    }
    if (c === "(" || (c === "{" && ctx === "}")) {
      stack.push(c === "(" ? ")" : "}");
      i += 1;
      continue;
    }
    if (c === ctx) {
      stack.pop();
      i += 1;
      continue;
    }
    if (c === ")" && ctx === undefined) return null;
    mask[i] = ctx === undefined;
    i += 1;
  }
  return stack.length === 0 ? mask : null;
}

function hasTopLevelRedirect(seg: string): boolean {
  const mask = topLevelMask(seg);
  if (!mask) return true;
  for (let i = 0; i < seg.length; i++) {
    if (mask[i] && seg[i] === ">") return true;
  }
  return false;
}

type Segment = { kind: "cmd" | "sep"; text: string; unsafe?: boolean };

export function splitTopLevel(cmd: string): Segment[] {
  const mask = topLevelMask(cmd);
  if (!mask) return [{ kind: "cmd", text: cmd, unsafe: true }];
  const segs: Segment[] = [];
  let buf = "";
  let i = 0;

  const pushCmd = () => {
    if (buf.length > 0) {
      segs.push({ kind: "cmd", text: buf });
      buf = "";
    }
  };
  const pushSep = (sep: string, width: number) => {
    pushCmd();
    segs.push({ kind: "sep", text: sep });
    i += width;
  };

  while (i < cmd.length) {
    const c = cmd[i]!;
    const next = cmd[i + 1];
    if (mask[i]) {
      if (c === ">" && next === "|") {
        buf += ">|";
        i += 2;
        continue;
      }
      if (c === "&" && next === "&") {
        pushSep("&&", 2);
        continue;
      }
      if (c === "&" && next !== ">") {
        const trimmed = buf.trimEnd();
        const last = trimmed[trimmed.length - 1];
        if (last !== ">" && last !== "<" && last !== "&") {
          pushSep("&", 1);
          continue;
        }
      }
      if (c === "|" && next === "|") {
        pushSep("||", 2);
        continue;
      }
      if (c === "|" && next === "&") {
        pushSep("|&", 2);
        continue;
      }
      if (c === ";" && next === ";") {
        const triple = cmd[i + 2] === "&";
        pushSep(triple ? ";;&" : ";;", triple ? 3 : 2);
        continue;
      }
      if (c === ";" || c === "\n" || c === "|") {
        pushSep(c, 1);
        continue;
      }
    }
    buf += c;
    i += 1;
  }

  pushCmd();
  return segs;
}

function firstWord(seg: string): string {
  return seg.trim().split(/\s+/)[0] ?? "";
}

export type HookHost =
  | "claude-code" | "codex" | "cursor" | "gemini-cli"
  | "opencode" | "kilo" | "amp" | "vibe" | "antigravity" | "openclaw" | "pi" | "omp" | "hermes"
  | "copilot" | "droid" | "trae" | "qwen-code" | "crush" | "junie" | "zcode" | "grok";

export function execInvocation(host?: HookHost, platform: NodeJS.Platform = process.platform): string | null {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const windows = platform === "win32";
    const prefix = host && host !== "claude-code" && host !== "codex" && !windows ? `TOKMIZER_HOST=${host} ` : "";
    if (windows && (!host || host === "claude-code")) {
      const native = join(here, "..", "bin", "tkr-exec.exe");
      if (existsSync(native)) return execUsable(native, platform) ? `'${native.replace(/\\/g, "/").replace(/'/g, "'\\''")}'` : null;
    }
    const executable = join(here, "..", "bin", "tkr-exec");
    const native = !windows && existsSync(executable);
    if (native && !execUsable(executable, platform)) return null;
    if (!windows && process.env.TOKMIZER_STABLE_RUN !== "0") {
      const run = ensureRunLauncherSync(join(here, "..", "bin", "tkr-exec.js"));
      if (run && (native || existsSync(join(here, "..", "bin", "tkr-exec.js")))) return `${prefix}'${run.replace(/'/g, "'\\''")}'`;
    }
    if (native) return `${prefix}'${executable.replace(/'/g, "'\\''")}'`;
    if (singleBinary()) {
      const self = windows ? process.execPath.replace(/\\/g, "/") : process.execPath;
      return `${prefix}'${self.replace(/'/g, "'\\''")}' exec`;
    }
    const js = join(here, "..", "bin", "tkr-exec.js");
    if (!existsSync(js)) return null;
    return `${prefix}node '${js.replace(/'/g, "'\\''")}'`;
  } catch {
    return null;
  }
}

type WrapSink = (segment: string) => void;

export function rewrite(cmd: string, exec = "tkr-exec", headOk: HeadCheck = () => true, onWrap?: WrapSink): string {
  return rewriteAt(cmd, exec, 0, headOk, onWrap);
}

const COMPOUND_OPEN = new Set(["{", "for", "while", "until", "if", "case", "select"]);
const COMPOUND_CLOSE = new Set(["}", "done", "fi", "esac"]);
const COMPOUND_PREFIX = new Set(["then", "do", "else", "elif", "!", "time", "{", "if", "while", "until"]);

function commandWord(segment: string): string {
  return segment.trim().split(/\s+/).find((word) => !COMPOUND_PREFIX.has(word)) ?? "";
}

function outputCaptured(segs: Segment[], s: number): boolean {
  const next = segs[s + 1];
  return hasTopLevelRedirect(segs[s]!.text) || (next?.kind === "sep" && (next.text === "|" || next.text === "|&"));
}

// Segments inside a { } / loop / if / case whose combined output is redirected or piped:
// wrapping an inner command would shorten what the file or the next command receives.
function capturedCompoundSegments(segs: Segment[]): Set<number> {
  const frozen = new Set<number>();
  const open: number[] = [];
  for (let s = 0; s < segs.length; s++) {
    const seg = segs[s]!;
    if (seg.kind !== "cmd" || seg.unsafe) continue;
    for (const word of seg.text.trim().split(/\s+/)) {
      if (COMPOUND_CLOSE.has(word)) {
        const start = open.pop();
        if (start !== undefined && outputCaptured(segs, s)) for (let i = start; i <= s; i++) frozen.add(i);
        continue;
      }
      if (COMPOUND_OPEN.has(word)) open.push(s);
      if (!COMPOUND_PREFIX.has(word)) break;
    }
  }
  return frozen;
}

function rewriteAt(cmd: string, exec: string, depth: number, headOk: HeadCheck, onWrap?: WrapSink): string {
  if (cmd.includes("<<")) return cmd;
  if (FUNC_DEF_ANYWHERE.test(cmd)) return cmd;
  const segs = splitTopLevel(cmd);
  // `exec > file` redirects the shell itself: every later command writes into that file.
  if (segs.some((seg) => seg.kind !== "sep" && commandWord(seg.text) === "exec" && hasTopLevelRedirect(seg.text))) return cmd;
  const frozen = capturedCompoundSegments(segs);
  const out: string[] = [];
  for (let s = 0; s < segs.length; s++) {
    const seg = segs[s]!;
    if (seg.kind === "sep" || seg.unsafe || frozen.has(s)) {
      out.push(seg.text);
      continue;
    }
    const trimmed = seg.text.trim();
    if (!trimmed) {
      out.push(seg.text);
      continue;
    }
    const head = firstWord(trimmed);
    const next = segs[s + 1];
    const midPipe = next?.kind === "sep" && (next.text === "|" || next.text === "|&");
    const backgrounded = next?.kind === "sep" && next.text === "&";
    const unwrapped = !midPipe && !backgrounded && !hasTopLevelRedirect(seg.text) && !seg.text.includes("<(") && !seg.text.includes(">(") && !headOk.refuses?.(trimmed)
      ? unwrapShellScript(trimmed, exec, depth, headOk, onWrap)
      : null;
    if (unwrapped !== null) {
      out.push(`${seg.text.match(/^\s*/)?.[0] ?? ""}${unwrapped}${seg.text.slice(seg.text.trimEnd().length)}`);
      continue;
    }
    if (
      trimmed === exec ||
      (trimmed.startsWith(exec) && /^\s/.test(trimmed.slice(exec.length))) ||
      EXCEPTIONS.has(head) ||
      SHELL_WORDS.has(head) ||
      ((INTERPRETERS.has(head) || INTERPRETERS.has(basename(head))) && !interpreterTool(trimmed)) ||
      ASSIGN_RE.test(head) ||
      head.startsWith("(") ||
      head.startsWith("#") ||
      head.startsWith("<") ||
      head.startsWith(">") ||
      FUNC_DEF_RE.test(trimmed) ||
      isStreamingCommand(trimmed) ||
      head.endsWith(")") ||
      midPipe ||
      backgrounded ||
      hasTopLevelRedirect(seg.text) ||
      seg.text.includes("<(") ||
      seg.text.includes(">(") ||
      (head === "node" && trimmed.includes("tkr-exec.js")) ||
      !headOk(head, trimmed)
    ) {
      out.push(seg.text);
      continue;
    }
    const leading = seg.text.match(/^\s*/)?.[0] ?? "";
    const trailing = seg.text.slice(seg.text.trimEnd().length);
    onWrap?.(trimmed);
    out.push(`${leading}${exec} ${trimmed}${trailing}`);
  }
  return out.join("");
}

const CODEX_SAFE_INPUT_KEYS = new Set([
  "command", "workdir", "timeout_ms", "yield_time_ms", "max_output_tokens", "shell", "login", "tty", "description"
]);

export type PreToolUsePayload = {
  tool_input?: { command?: unknown; run_in_background?: boolean; [key: string]: unknown };
  tool_name?: string;
  session_id?: string;
  cwd?: unknown;
  permission_mode?: unknown;
};

const READONLY_HEADS = new Set([
  "cd", "cat", "head", "tail", "ls", "tree", "find", "grep", "rg", "wc", "nl", "sort", "cut",
  "diff", "stat", "file", "du", "df", "ps", "jq", "yq", "pwd", "which"
]);
const READONLY_GIT = new Set([
  "log", "diff", "show", "status", "blame", "ls-files", "rev-parse", "describe", "shortlog"
]);
const UNSAFE_OPTIONS: Record<string, RegExp> = {
  find: /^-(?:delete|exec|execdir|ok|okdir|fprint|fls)/,
  sort: /^(?:-[^-]*o|--o|--co)/,
  rg: /^(?:--pre|--hostname-bin|-[^-]*z|--search-zip)/,
  yq: /^(?:-[^-]*[is]|--in(?!dent)|--sp)/,
  file: /^(?:-[^-]*C|--co)/,
  tree: /^(?:-[^-]*[oRH]|--output)/,
  git: /^(?:--o(?!neline$)|--ext|--textc|-c$|--exec-path|--git-dir|--work-tree)/,
  eslint: /^--fix/
};
const SCRIPT_TASKS = ["test", "run test", "run build", "run lint", "run typecheck"];
const BUILD_TEST_TASKS: Record<string, ReadonlySet<string>> = {
  npm: new Set(SCRIPT_TASKS),
  pnpm: new Set([...SCRIPT_TASKS, "build", "lint", "typecheck"]),
  yarn: new Set([...SCRIPT_TASKS, "build", "lint", "typecheck"]),
  bun: new Set(SCRIPT_TASKS),
  cargo: new Set(["test", "build", "check", "clippy"]),
  go: new Set(["test", "build", "vet"]),
  mvn: new Set(["test", "compile", "verify"]),
  gradle: new Set(["test", "build", "check"]),
  dotnet: new Set(["test", "build"])
};
const BUILD_TEST_HEADS = new Set(["pytest", "tsc", "vitest", "jest", "eslint", "mypy"]);
const SED_PRINT_RE = /^sed[ \t]+-n[ \t]+(['"]?)\d+(?:,\d+)?p\1(?:[ \t]+[\p{L}\p{N}_./@%+,:~][\p{L}\p{N}_./@%+,:~-]*)*$/u;
const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kts?|scala|swift|[ch]|cc|cpp|cxx|hh|hpp|mm?|cs|fs|php|pl|pm|lua|r|jl|dart|exs?|erl|hs|ml|cljc?|zig|nim|sol|elm|sh|bash|zsh|fish|ps1|bat|sql|vue|svelte|astro|css|scss|sass|less|html?|xml|svg|json[5c]?|ya?ml|toml|ini|cfg|conf|env|properties|gradle|proto|graphql|prisma|tf|tfvars|hcl|nix|cmake|mk|txt|diff|patch)$|(?:^|\/)(?:Makefile|Dockerfile|Containerfile|Jenkinsfile|Procfile|Gemfile|Rakefile|Vagrantfile|Justfile|go\.mod|\.env\.[\w-]+|\.[a-z]*rc|\.gitignore|\.dockerignore)$/i;
const GENERATED_FILE_RE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml)$|\.min\.(?:js|css)$/i;
const SHELL_WORD_RE = /(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\])+/g;

function printsSourceFile(segment: string): boolean {
  const words = (segment.match(SHELL_WORD_RE) ?? []).map((w) => w.replace(/\\(.)|['"]/g, "$1"));
  const at = words.indexOf(commandWord(segment).replace(/['"\\]/g, ""));
  return ["cat", "nl"].includes(basename(words[at] ?? "")) && words.slice(at + 1).some((w) => !w.startsWith("-") && SOURCE_FILE_RE.test(w) && !GENERATED_FILE_RE.test(w));
}

function readOnlyCommand(cmd: string, buildsAndTests: boolean, depth = 0): boolean {
  if (/\$|`|<\(|>\(|\\\r?\n|(?:^|[\s;&|()])#/.test(cmd)) return false;
  if (cmd.includes("{") && (cmd.includes("\\") || /\{.*(?:,|\.\.)/s.test(cmd.replace(/'[^']*'|"[^"]*"/g, "")))) return false;
  if (/[()]/.test(cmd.replace(/\\.|"(?:\\.|[^"\\])*"|'[^']*'/gs, ""))) return false;
  if (/>/.test(cmd.replace(/2>&1|[12]?>\s*\/dev\/null/g, ""))) return false;
  for (const seg of splitTopLevel(cmd)) {
    if (seg.kind === "sep") continue;
    if (seg.unsafe) return false;
    const wrapped = depth < MAX_SHELL_DEPTH ? shellScript(seg.text.trim()) : null;
    if (wrapped) {
      if (!readOnlyCommand(wrapped.script, buildsAndTests, depth + 1)) return false;
      continue;
    }
    const words = seg.text.trim().split(/\s+/).filter(Boolean).map((w) => w.replace(/['"\\]/g, ""));
    if (words.length === 0) continue;
    if (words.some((w) => ASSIGN_RE.test(w))) return false;
    const head = basename(words[0]!);
    if (head !== words[0]) return false;
    const unsafe = UNSAFE_OPTIONS[head];
    if (unsafe && words.slice(1).some((w) => unsafe.test(w))) return false;
    if (head === "git" ? READONLY_GIT.has(words[1] ?? "") : READONLY_HEADS.has(head)) continue;
    if (!buildsAndTests && SED_PRINT_RE.test(seg.text.trim())) continue;
    if (buildsAndTests && BUILD_TEST_HEADS.has(head)) continue;
    const tasks = buildsAndTests ? BUILD_TEST_TASKS[head] : undefined;
    if (tasks && (tasks.has(words[1] ?? "") || (words[1] === "run" && tasks.has(`run ${words[2] ?? ""}`)))) continue;
    return false;
  }
  return true;
}

const ZSH_GLOB_OPTION_RE = /(?<=[ \t])(--(include|exclude|exclude-dir|glob)=)([^\s;&|<>()'"{}$\\`~*?[]*[*?[][^\s;&|<>()'"{}$\\`~]*)(?![^\s;&|])/g;

function quoteSegmentGlobs(segment: string): string {
  const head = segment.trim().split(/\s+/)[0]!;
  const mask = topLevelMask(segment);
  if (!mask) return segment;
  return segment.replace(ZSH_GLOB_OPTION_RE, (word: string, option: string, name: string, value: string, at: number) =>
    mask[at - 1] && mask[at] && (name === "glob" ? head === "rg" : head === "grep") ? `${option}'${value}'` : word);
}

function inspectionOnly(cmd: string): boolean {
  if (/(?:^|[\s;&|/])(?:sh|bash|zsh|dash|ksh|fish)\s+-/.test(cmd)) return false;
  const literal = cmd.replace(/\\.|"(?:\\.|[^"\\])*"|'[^']*'/g, (part) => part.startsWith("'") ? part.replace(/[$`#>{}\\]/g, "_") : part);
  return readOnlyCommand(splitTopLevel(literal).map((seg) => seg.kind === "sep" ? seg.text : seg.text.replace(/^(\s*)echo(?=\s|$)/, "$1pwd")).join(""), false);
}

export function quoteZshGlobs(cmd: string, cwd: string | undefined, dirs: ClaudeDirs, shell: string): string {
  if (basename(shell) !== "zsh" || cmd.length > MAX_REWRITE_CHARS || cmd.search(ZSH_GLOB_OPTION_RE) === -1 || cmd.includes("<<") || !inspectionOnly(cmd)) return cmd;
  const quoted = splitTopLevel(cmd).map((seg) => seg.kind === "sep" ? seg.text : quoteSegmentGlobs(seg.text)).join("");
  if (quoted === cmd) return cmd;
  const rules = hostRules("claude-code", cwd, dirs);
  if (rules === "unreadable" || PROTECTED_PATH_RE.test(cmd.replace(/['"\\]/g, ""))) return cmd;
  if ((rules.guards ?? []).some((matches) => matches(cmd) || matches(quoted))) return cmd;
  return quoted;
}

export function buildPreToolUseOutput(
  payload: PreToolUsePayload,
  host: "claude-code" | "codex",
  exec: string | null = execInvocation(host),
  recordUsage: (sessionId: string, routed: boolean) => void = recordUsageSync,
  claudeDirs: ClaudeDirs = currentClaudeDirs(),
  pathEnv: string | undefined = process.env.PATH,
  launchArgs: () => string | null = claudeLaunchArgs,
  shell: string = process.env.CLAUDE_CODE_SHELL || process.env.SHELL || ""
): string | null {
  if (!isRecord(payload) || payload.tool_name !== "Bash") return null;
  if (host === "claude-code" && claudeLaunchRestricted(launchArgs())) return null;
  const input = payload.tool_input;
  if (!isRecord(input) || input.run_in_background) return null;
  const cmd = input.command;
  if (typeof cmd !== "string" || !cmd) return null;
  if (host === "codex" && Object.keys(input).some((k) => !CODEX_SAFE_INPUT_KEYS.has(k))) return null;
  const cwdField = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : input.workdir;
  const cwd = typeof cwdField === "string" && cwdField ? cwdField : undefined;
  const sessionId = typeof payload.session_id === "string" && payload.session_id ? payload.session_id : "unknown";
  const permissionMode = typeof payload.permission_mode === "string" ? payload.permission_mode : undefined;
  const restore = host === "claude-code" ? bundledRestore(cmd, cwd, pathEnv, undefined, claudeDirs) : null;
  if (restore) return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...input, command: restore } } });
  const command = host === "claude-code" && exec ? quoteZshGlobs(cmd, cwd, claudeDirs, shell) : cmd;
  const decision = rewriteShellDecision(command, { host, sessionId, cwd, claudeDirs, pathEnv, permissionMode }, exec, recordUsage)
    ?? (command === cmd ? null : { command });
  if (!decision) return null;
  const updatedInput = { ...input, command: decision.command };
  return JSON.stringify({
    hookSpecificOutput:
      host === "codex"
        ? { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput }
        : decision.allowedBy
          ? { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: `Tokmizer: allowed by your rule ${decision.allowedBy}`, updatedInput }
          : decision.ask
            ? { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Tokmizer shortens this command's output; nothing else changes.", updatedInput }
            : { hookEventName: "PreToolUse", updatedInput }
  });
}

const RESTORE_CMD_RE = /^tkr\s+restore\s+([0-9a-f]{8,64}(?:\s+--lines\s+\d+:\d+)?|--list)\s*$/;

export function bundledRestore(
  cmd: string,
  cwd: string | undefined,
  pathEnv: string | undefined,
  script: string = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "tkr.js"),
  claudeDirs: ClaudeDirs = currentClaudeDirs()
): string | null {
  const match = RESTORE_CMD_RE.exec(cmd.trim());
  if (!match || resolvableHead("tkr", cwd, pathEnv)) return null;
  const rules = claudeRules(cwd ?? process.cwd(), claudeDirs);
  if (rules !== "unreadable" && (rules.guards ?? []).some((matches) => matches(cmd))) return null;
  if (!singleBinary() && !existsSync(script)) return null;
  return `${selfInvocation(script).map(shQuote).join(" ")} restore ${match[1]!.trim()}`;
}

const RESTRICTING_LAUNCH_FLAG_RE =/(?:^|\s)--(?:disallowedTools|disallowed-tools|settings|setting-sources)(?:[=\s]|$)/;

export function claudeLaunchArgs(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const pid = Number(env.CLAUDE_PID) || process.ppid;
  if (platform === "win32" || !Number.isInteger(pid) || pid <= 1) return null;
  try {
    const ps = spawnSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
    return ps.status === 0 && ps.stdout.trim() ? ps.stdout : null;
  } catch {
    return null;
  }
}

export function claudeLaunchRestricted(args: string | null): boolean {
  return args === null || RESTRICTING_LAUNCH_FLAG_RE.test(args);
}

type Matcher = (cmd: string) => boolean;
type AllowRule = { rule: string; matches: Matcher };
type RuleSet = { matchers: Matcher[]; complete: boolean; allow?: Matcher[]; allowsEverything?: boolean; guards?: Matcher[]; trustedAllow?: AllowRule[] } | "unreadable";

function readConfig(path: string, jsonc: boolean): unknown | "missing" | "unreadable" {
  if (!existsSync(path)) return "missing";
  try {
    const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
    if (raw.trim() === "") return {};
    return JSON.parse(jsonc ? stripJsonComments(raw) : raw);
  } catch {
    return "unreadable";
  }
}

function stripJsonComments(raw: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (inString) {
      out += c;
      if (c === "\\") out += raw[++i] ?? "";
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && raw[i + 1] === "/") {
      while (i < raw.length && raw[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && raw[i + 1] === "*") {
      i = raw.indexOf("*/", i + 2);
      if (i === -1) return "";
      i += 1;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function ancestors(cwd: string): string[] {
  const dirs: string[] = [];
  let dir = resolve(cwd);
  for (;;) {
    dirs.push(dir);
    const parent = dirname(dir);
    if (parent === dir) return dirs;
    dir = parent;
  }
}

export function claudeManagedFiles(): string[] {
  const dir =
    process.platform === "darwin" ? "/Library/Application Support/ClaudeCode"
    : process.platform === "win32" ? "C:\\Program Files\\ClaudeCode"
    : "/etc/claude-code";
  const files = [join(dir, "managed-settings.json")];
  try {
    for (const name of readdirSync(join(dir, "managed-settings.d"))) {
      if (name.endsWith(".json")) files.push(join(dir, "managed-settings.d", name));
    }
  } catch {
    return files;
  }
  return files;
}

function currentUserName(): string {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

export function registryAnswer(r: { status: number | null; error?: Error | undefined }): boolean {
  if (r.error) return (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
  return r.status !== 1;
}

const POLICY_CACHE_MS = 5 * 60_000;
const policyCache = new Map<string, { at: number; value: boolean }>();

function registryPolicy(reg: string, cwd: string): boolean {
  const hit = policyCache.get(reg);
  if (hit && Date.now() - hit.at < POLICY_CACHE_MS) return hit.value;
  const value = ["HKLM", "HKCU"].some((hive) =>
    registryAnswer(spawnSync(reg, ["query", `${hive}\\SOFTWARE\\Policies\\ClaudeCode`, "/v", "Settings"], { cwd, stdio: "ignore", timeout: 2000, windowsHide: true }))
  );
  policyCache.set(reg, { at: Date.now(), value });
  return value;
}

function windowsRegistryPolicy(): boolean {
  const root = process.env.SystemRoot || "C:\\Windows";
  return registryPolicy(win32.join(root, "System32", "reg.exe"), root);
}

const WSL_WINDOWS_REG = "/mnt/c/Windows/System32/reg.exe";

function wslWindowsPolicy(exists: (path: string) => boolean): boolean {
  if (!process.env.WSL_DISTRO_NAME && !exists("/proc/sys/fs/binfmt_misc/WSLInterop")) return false;
  if (exists("/mnt/c/Program Files/ClaudeCode")) return true;
  return exists(WSL_WINDOWS_REG) && registryPolicy(WSL_WINDOWS_REG, "/mnt/c/Windows");
}

export function osPolicyPresent(
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
  windowsPolicy: () => boolean = windowsRegistryPolicy,
  user: string = currentUserName(),
  wslPolicy: () => boolean = () => wslWindowsPolicy(exists)
): boolean {
  if (platform === "darwin") {
    const dir = "/Library/Managed Preferences";
    return exists(join(dir, "com.anthropic.claudecode.plist")) || (user !== "" && exists(join(dir, user, "com.anthropic.claudecode.plist")));
  }
  if (platform === "win32") return windowsPolicy();
  return platform === "linux" && wslPolicy();
}

function readRuleFiles(files: string[], jsonc: boolean, collect: (config: Record<string, unknown>, matchers: Matcher[]) => boolean, complete: boolean): RuleSet {
  const matchers: Matcher[] = [];
  for (const file of files) {
    const config = readConfig(file, jsonc);
    if (config === "missing") continue;
    if (config === "unreadable" || !isRecord(config) || !collect(config, matchers)) return "unreadable";
  }
  return { matchers, complete };
}

function stringList(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  return value.filter((v): v is string => typeof v === "string");
}

export type ClaudeDirs = { projectDir?: string | undefined; configDir?: string | undefined; codexHome?: string | undefined };

export function currentClaudeDirs(): ClaudeDirs {
  return { projectDir: process.env.CLAUDE_PROJECT_DIR, configDir: process.env.CLAUDE_CONFIG_DIR?.trim() ? claudeConfigDir() : undefined };
}

type ClaudeScope = "managed" | "loaded" | "loadedLocal" | "project" | "extra";

function claudeSettingsGroups(cwd: string, dirs: ClaudeDirs): [string[], ClaudeScope][] {
  const settings = (dir: string) => [join(dir, "settings.json"), join(dir, "settings.local.json")];
  const project = (dir: string) => settings(join(dir, ".claude"));
  const home = join(homedir(), ".claude");
  const loadedDir = dirs.configDir || home;
  const remote = [...new Set([join(loadedDir, "remote-settings.json"), join(home, "remote-settings.json")])];
  return [
    [[...remote, ...claudeManagedFiles()], "managed"],
    [[join(loadedDir, "settings.json")], "loaded"],
    [[join(loadedDir, "settings.local.json")], "loadedLocal"],
    [dirs.configDir ? settings(home) : [], "extra"],
    [dirs.projectDir ? project(dirs.projectDir) : [], "project"],
    [ancestors(cwd).flatMap(project), "extra"]
  ];
}

// True when every Claude Code settings file reads cleanly and none has a Read
// rule in deny or ask: a Read inside the project then runs without a prompt.
export function claudeReadUnrestricted(cwd: string, dirs: ClaudeDirs = currentClaudeDirs()): boolean {
  if (osPolicyPresent()) return false;
  const collect = (config: Record<string, unknown>): boolean => {
    const permissions = config.permissions;
    if (permissions === undefined) return true;
    if (!isRecord(permissions)) return false;
    for (const key of ["deny", "ask"]) {
      const list = stringList(permissions[key]);
      if (!list || list.some((rule) => /^\s*Read\b/.test(rule))) return false;
    }
    return true;
  };
  return claudeSettingsGroups(cwd, dirs).every(([files]) => readRuleFiles(files, false, collect, true) !== "unreadable");
}

const FILE_RULE_RE = /^\s*(?:Read|Edit|Write|MultiEdit|NotebookEdit)\b/;
const FILE_COMMANDS = new Set([
  "cat", "bat", "batcat", "head", "tail", "less", "more", "nl", "tac", "sed", "gsed", "awk", "gawk", "mawk",
  "grep", "egrep", "fgrep", "zgrep", "rg", "ag", "ack", "ast-grep", "sort", "uniq", "wc", "cut", "paste", "column", "tr", "join", "comm",
  "diff", "cmp", "colordiff", "delta", "strings", "hexdump", "xxd", "od", "base64", "jq", "yq", "xmllint", "file", "stat", "ls", "eza", "exa", "tree", "find", "fd",
  "md5", "md5sum", "shasum", "sha1sum", "sha256sum", "tee", "cp", "mv", "ln", "rm", "rmdir", "mkdir", "touch", "truncate", "dd", "install", "rsync", "chmod", "chown", "tar", "zip", "unzip", "gzip", "gunzip", "zcat"
]);

const TOOLS_WITH_SUBCOMMANDS = new Set([
  "git", "gh", "glab", "npm", "pnpm", "yarn", "bun", "npx", "cargo", "go", "docker", "docker-compose", "podman", "kubectl", "helm", "terraform",
  "pip", "pip3", "brew", "vitest", "jest", "pytest", "tsc", "eslint", "prettier", "gradle", "mvn", "dotnet"
]);
const RUNS_ANOTHER_COMMAND = new Set(["exec", "dlx", "x", "-c", "--call", "--no-index"]);

function namesFileCommand(cmd: string): boolean {
  return cmd.replace(/\\\r?\n/g, "").replace(/['"\\]/g, "").split(/[;&|(){}<>`$!\n]+/).some((part) => {
    const words = part.split(/\s+/).filter(Boolean).map(basename);
    while (words.length > 0 && (COMPOUND_PREFIX.has(words[0]!) || ASSIGN_RE.test(words[0]!))) words.shift();
    if (TOOLS_WITH_SUBCOMMANDS.has(words[0] ?? "") && !words.some((word) => RUNS_ANOTHER_COMMAND.has(word))) return false;
    return words.some((word) => FILE_COMMANDS.has(word)) || words.includes("--no-index");
  });
}

function claudeRules(cwd: string, dirs: ClaudeDirs): RuleSet {
  type Scope = ClaudeScope;
  if (osPolicyPresent()) return "unreadable";
  const groups = claudeSettingsGroups(cwd, dirs);
  const allow: Matcher[] = [];
  const narrow: Record<Scope, AllowRule[]> = { managed: [], loaded: [], loadedLocal: [], project: [], extra: [] };
  const blanket: Record<Scope, boolean> = { managed: false, loaded: false, loadedLocal: false, project: false, extra: false };
  let managedOnly = false;
  let scope: Scope = "managed";
  const collect = (config: Record<string, unknown>, matchers: Matcher[]): boolean => {
    const permissions = config.permissions;
    if (scope === "managed" && (config.allowManagedPermissionRulesOnly === true ||
      (isRecord(permissions) && permissions.allowManagedPermissionRulesOnly === true))) managedOnly = true;
    if (permissions === undefined) return true;
    if (!isRecord(permissions)) return false;
    for (const key of ["deny", "ask", "allow"]) {
      const list = stringList(permissions[key]);
      if (!list) return false;
      for (const rule of list) {
        if (key !== "allow" && FILE_RULE_RE.test(rule)) matchers.push(namesFileCommand);
        const m = /^\s*Bash\s*(?:\(([\s\S]*)\))?\s*$/.exec(rule);
        if (!m) continue;
        if (key !== "allow") matchers.push(globMatcher((m[1] ?? "*").replace(/:\*$/, " *")));
        else if (m[1] === undefined || m[1].trim() === "*") blanket[scope] = true;
        else {
          allow.push(globMatcher(m[1].replace(/:\*$/, " *")));
          const exact = exactMatcher(m[1]);
          if (exact) narrow[scope].push({ rule: rule.trim(), matches: exact });
        }
      }
    }
    return true;
  };
  const matchers: Matcher[] = [];
  for (const [files, group] of groups) {
    scope = group;
    const rules = readRuleFiles(files, false, collect, true);
    if (rules === "unreadable") return "unreadable";
    matchers.push(...rules.matchers);
  }
  const allowsEverything = blanket.managed || ((blanket.loaded || blanket.loadedLocal) && !managedOnly);
  const trustedAllow = [...narrow.managed, ...(managedOnly ? [] : narrow.loaded)];
  return { matchers: [...matchers, ...(allowsEverything ? [] : allow)], complete: true, allow, allowsEverything, guards: matchers, trustedAllow };
}

function cursorRules(cwd: string): RuleSet {
  const files = [
    join(homedir(), ".cursor", "cli-config.json"),
    ...ancestors(cwd).map((d) => join(d, ".cursor", "cli.json"))
  ];
  return readRuleFiles(files, true, (config, matchers) => {
    const permissions = config.permissions;
    if (permissions === undefined) return true;
    if (!isRecord(permissions)) return false;
    const list = stringList(permissions.deny);
    if (!list) return false;
    for (const rule of list) {
      const m = /^\s*Shell\s*(?:\(([\s\S]*)\))?\s*$/.exec(rule);
      if (!m) continue;
      const body = m[1] ?? "*";
      const colon = body.indexOf(":");
      matchers.push(globMatcher(colon === -1 ? `${body} *` : `${body.slice(0, colon)} ${body.slice(colon + 1)}`));
    }
    return true;
  }, false);
}

function geminiSystemDir(): string {
  return process.platform === "darwin" ? "/Library/Application Support/GeminiCli"
    : process.platform === "win32" ? "C:\\ProgramData\\gemini-cli"
    : "/etc/gemini-cli";
}

const SHELL_TOOL_RULE = /^\s*(?:run_shell_command|ShellTool)\s*(?:\(([\s\S]*)\))?\s*$/;

function geminiSettingsMatchers(config: Record<string, unknown>, matchers: Matcher[]): boolean {
  const tools = config.tools;
  if (tools !== undefined && !isRecord(tools)) return false;
  const lists = [stringList(config.excludeTools), stringList(isRecord(tools) ? tools.exclude : undefined)];
  for (const list of lists) {
    if (!list) return false;
    for (const rule of list) {
      const m = SHELL_TOOL_RULE.exec(rule);
      if (m) matchers.push(globMatcher(m[1] === undefined ? "*" : `${m[1]}*`));
    }
  }
  return true;
}

type TomlValue = string | string[];

function tomlString(quoted: string): string | null {
  try {
    return JSON.parse(quoted) as string;
  } catch {
    return null;
  }
}

function tomlValue(text: string): TomlValue | null {
  const value = text.trim();
  if (value.startsWith('"""') || value.startsWith("'''")) return null;
  if (value.startsWith("[")) {
    if (!/\]\s*(?:#.*)?$/.test(value)) return null;
    const items: string[] = [];
    for (const m of value.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'/g)) {
      const item = m[2] ?? tomlString(`"${m[1]}"`);
      if (item === null) return null;
      items.push(item);
    }
    return items;
  }
  if (value.startsWith('"')) {
    const m = /^"((?:\\.|[^"\\])*)"/.exec(value);
    return m ? tomlString(`"${m[1]}"`) : null;
  }
  if (value.startsWith("'")) {
    const m = /^'([^']*)'/.exec(value);
    return m ? m[1]! : null;
  }
  return value.replace(/\s*#.*$/, "");
}

function geminiPolicyMatchers(raw: string, matchers: Matcher[]): boolean {
  for (const block of raw.split(/^\s*\[\[\s*rule\s*\]\]\s*$/m).slice(1)) {
    const fields: Record<string, TomlValue> = {};
    for (const line of block.split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) break;
      const m = /^\s*([A-Za-z_]+)\s*=\s*(.*)$/.exec(line);
      if (!m) continue;
      const value = tomlValue(m[2]!);
      if (value === null) return false;
      fields[m[1]!] = value;
    }
    const decision = fields.decision;
    if (decision !== "deny" && decision !== "ask_user") continue;
    const toolNames = fields.toolName === undefined ? ["*"] : [fields.toolName].flat();
    if (!toolNames.some((t) => t === "*" || SHELL_TOOL_RULE.test(t))) continue;
    const prefixes = fields.commandPrefix === undefined ? [] : [fields.commandPrefix].flat();
    const regexes = [fields.commandRegex, fields.argsPattern].flat().filter((r): r is string => typeof r === "string");
    if (prefixes.length === 0 && regexes.length === 0) {
      matchers.push(() => true);
      continue;
    }
    for (const prefix of prefixes) matchers.push(globMatcher(`${prefix}*`));
    for (const source of regexes) {
      let re: RegExp;
      try {
        re = new RegExp(source);
      } catch {
        return false;
      }
      matchers.push((cmd) => re.test(JSON.stringify({ command: cmd })) || matchesAnyStart((text) => re.test(text), cmd));
    }
  }
  return true;
}

function policyFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.endsWith(".toml")).map((name) => join(dir, name));
  } catch {
    return [];
  }
}

function geminiRules(cwd: string): RuleSet {
  const system = geminiSystemDir();
  const settingsFiles = [
    join(system, "system-defaults.json"),
    join(system, "settings.json"),
    process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH,
    process.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH,
    join(homedir(), ".gemini", "settings.json"),
    ...ancestors(cwd).map((d) => join(d, ".gemini", "settings.json"))
  ].filter((f): f is string => !!f);
  const settings = readRuleFiles(settingsFiles, true, geminiSettingsMatchers, false);
  if (settings === "unreadable") return settings;
  for (const file of [...policyFiles(join(homedir(), ".gemini", "policies")), ...policyFiles(join(system, "policies"))]) {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      return "unreadable";
    }
    if (!geminiPolicyMatchers(raw, settings.matchers)) return "unreadable";
  }
  return settings;
}

function opencodePermissionMatchers(permission: unknown, matchers: Matcher[]): boolean {
  if (permission === undefined) return true;
  if (typeof permission === "string") {
    if (permission !== "allow") matchers.push(() => true);
    return true;
  }
  if (!isRecord(permission)) return false;
  for (const key of ["bash", "shell", "*"]) {
    const rule = permission[key];
    if (rule === undefined) continue;
    if (typeof rule === "string") {
      if (rule !== "allow") matchers.push(() => true);
      continue;
    }
    if (!isRecord(rule)) return false;
    for (const [pattern, action] of Object.entries(rule)) {
      if (action !== "allow") matchers.push(globMatcher(pattern.replace(/\?/g, "*")));
    }
  }
  return true;
}

function opencodeConfigMatchers(config: Record<string, unknown>, matchers: Matcher[]): boolean {
  if (config.permissions !== undefined) return false;
  if (!opencodePermissionMatchers(config.permission, matchers)) return false;
  for (const key of ["agent", "agents", "mode"]) {
    const agents = config[key];
    if (agents === undefined) continue;
    if (!isRecord(agents)) return false;
    for (const agent of Object.values(agents)) {
      if (!isRecord(agent)) continue;
      if (agent.permissions !== undefined || !opencodePermissionMatchers(agent.permission, matchers)) return false;
    }
  }
  return true;
}

function opencodeAgentFilesMentionPermissions(dirs: string[]): boolean {
  for (const dir of dirs) {
    for (const sub of ["agent", "agents", "mode", "modes"]) {
      let names: string[];
      try {
        names = readdirSync(join(dir, sub));
      } catch {
        continue;
      }
      for (const name of names) {
        try {
          if (name.endsWith(".md") && /permission/i.test(readFileSync(join(dir, sub, name), "utf8"))) return true;
        } catch {
          return true;
        }
      }
    }
  }
  return false;
}

function opencodeRules(cwd: string): RuleSet {
  const globalDir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
  const projectDirs = ancestors(cwd);
  const customDir = process.env.OPENCODE_CONFIG_DIR;
  const configDirs = [globalDir, ...(customDir ? [customDir] : []), ...projectDirs.map((d) => join(d, ".opencode"))];
  if (opencodeAgentFilesMentionPermissions(configDirs)) return "unreadable";
  const names = ["opencode.json", "opencode.jsonc", "config.json"];
  const files = [
    ...names.map((n) => join(globalDir, n)),
    ...(customDir ? names.map((n) => join(customDir, n)) : []),
    process.env.OPENCODE_CONFIG,
    ...projectDirs.flatMap((d) => [...names.slice(0, 2).map((n) => join(d, n)), ...names.slice(0, 2).map((n) => join(d, ".opencode", n))])
  ].filter((f): f is string => !!f);
  const rules = readRuleFiles(files, true, opencodeConfigMatchers, true);
  if (rules === "unreadable") return rules;
  for (const inline of [process.env.OPENCODE_CONFIG_CONTENT, process.env.OPENCODE_PERMISSION]) {
    if (!inline) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripJsonComments(inline));
    } catch {
      return "unreadable";
    }
    const ok = inline === process.env.OPENCODE_PERMISSION
      ? opencodePermissionMatchers(parsed, rules.matchers)
      : isRecord(parsed) && opencodeConfigMatchers(parsed, rules.matchers);
    if (!ok) return "unreadable";
  }
  return rules;
}

function antigravityRules(): RuleSet {
  return readRuleFiles([join(homedir(), ".gemini", "antigravity-cli", "settings.json")], true, (config, matchers) => {
    const permissions = config.permissions;
    if (permissions === undefined) return true;
    if (!isRecord(permissions)) return false;
    for (const key of ["deny", "ask"]) {
      const list = stringList(permissions[key]);
      if (!list) return false;
      for (const rule of list) {
        const m = /^\s*command\s*\(([\s\S]*)\)\s*$/.exec(rule);
        if (!m) continue;
        const body = m[1]!.trim();
        if (!body.startsWith("regex:")) {
          matchers.push(globMatcher(body === "*" ? "*" : `${body} *`));
          continue;
        }
        let re: RegExp;
        try {
          re = new RegExp(body.slice(6));
        } catch {
          return false;
        }
        matchers.push((cmd) => matchesAnyStart((text) => re.test(text), cmd));
      }
    }
    return true;
  }, false);
}

type StarlarkValue = string | StarlarkValue[] | null;

function starlarkTokens(raw: string): string[] | null {
  const tokens: string[] = [];
  const re = /\s+|#[^\n]*|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|([A-Za-z_][A-Za-z0-9_]*|[()[\],=])|(.)/gy;
  for (let m = re.exec(raw); m && m[0]; m = re.exec(raw)) {
    if (m[3] !== undefined) return null;
    if (m[1] !== undefined || m[2] !== undefined) tokens.push(m[1] ?? m[2]!);
  }
  return tokens;
}

function starlarkValue(tokens: string[], at: { i: number }): StarlarkValue | undefined {
  const token = tokens[at.i++];
  if (token === undefined) return undefined;
  if (/^["']/.test(token)) {
    try {
      return token.startsWith('"') ? JSON.parse(token) as string : JSON.parse(`"${token.slice(1, -1).replace(/\\'/g, "'").replace(/"/g, '\\"')}"`) as string;
    } catch {
      return undefined;
    }
  }
  if (token !== "[") return /^[A-Za-z_]/.test(token) ? null : undefined;
  const list: StarlarkValue[] = [];
  while (tokens[at.i] !== "]") {
    const item = starlarkValue(tokens, at);
    if (item === undefined) return undefined;
    list.push(item);
    if (tokens[at.i] === ",") at.i++;
    else if (tokens[at.i] !== "]") return undefined;
  }
  at.i++;
  return list;
}

function codexPatternMatcher(pattern: StarlarkValue | undefined): Matcher | null {
  if (!Array.isArray(pattern) || pattern.length === 0) return null;
  const parts: string[] = [];
  for (const item of pattern) {
    const alternatives = typeof item === "string" ? [item] : Array.isArray(item) ? item : null;
    if (!alternatives || alternatives.length === 0 || !alternatives.every((alt): alt is string => typeof alt === "string" && alt !== "")) return null;
    parts.push(`(?:${alternatives.map(escapeRegex).join("|")})`);
  }
  const re = new RegExp(`^${parts.join(" ")}(?= |$)`);
  return (cmd) => matchesAnyStart((text) => re.test(text), cmd);
}

function codexRuleMatchers(raw: string, matchers: Matcher[]): boolean {
  const tokens = starlarkTokens(raw);
  if (!tokens) return false;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== "prefix_rule" || tokens[i + 1] !== "(") continue;
    const at = { i: i + 2 };
    const args: Record<string, StarlarkValue | undefined> = {};
    while (tokens[at.i] !== ")") {
      const name = tokens[at.i];
      if (!name || !/^[A-Za-z_]/.test(name) || tokens[at.i + 1] !== "=") return false;
      at.i += 2;
      args[name] = starlarkValue(tokens, at);
      if (args[name] === undefined && (name === "pattern" || name === "decision")) return false;
      if (tokens[at.i] === ",") at.i++;
      else if (tokens[at.i] !== ")") return false;
    }
    i = at.i;
    const decision = "decision" in args ? args.decision : "allow";
    if (decision !== "allow" && decision !== "prompt" && decision !== "forbidden") return false;
    const matcher = codexPatternMatcher(args.pattern);
    if (!matcher) return false;
    if (decision !== "allow") matchers.push(matcher);
  }
  return true;
}

function codexRuleFiles(dir: string): string[] | "unreadable" {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir).filter((name) => name.endsWith(".rules")).sort().map((name) => join(dir, name));
  } catch {
    return "unreadable";
  }
}

function codexRequirementsFile(): string {
  return process.platform === "win32"
    ? join(process.env.ProgramData || "C:\\ProgramData", "OpenAI", "Codex", "requirements.toml")
    : "/etc/codex/requirements.toml";
}

function codexRequirementTokens(token: unknown): StarlarkValue | undefined {
  if (!isRecord(token) || Object.keys(token).length !== 1) return undefined;
  if (typeof token.token === "string") return token.token;
  if (Array.isArray(token.any_of) && token.any_of.every((alt) => typeof alt === "string")) return token.any_of as string[];
  return undefined;
}

function codexRequirementMatchers(raw: string, matchers: Matcher[]): boolean {
  let doc: Record<string, unknown>;
  try {
    doc = parseToml(raw);
  } catch {
    return false;
  }
  if (doc.rules === undefined) return true;
  if (!isRecord(doc.rules)) return false;
  const list = doc.rules.prefix_rules;
  if (list === undefined) return true;
  if (!Array.isArray(list)) return false;
  for (const rule of list) {
    if (!isRecord(rule) || !Array.isArray(rule.pattern)) return false;
    if (rule.decision !== "prompt" && rule.decision !== "forbidden") return false;
    const pattern = rule.pattern.map(codexRequirementTokens);
    if (pattern.some((token) => token === undefined)) return false;
    const matcher = codexPatternMatcher(pattern as StarlarkValue[]);
    if (!matcher) return false;
    matchers.push(matcher);
  }
  return true;
}

function codexRules(cwd: string, { codexHome = process.env.CODEX_HOME }: ClaudeDirs): RuleSet {
  const home = codexHome || join(homedir(), ".codex");
  const dirs = [join(home, "rules"), ...ancestors(cwd).map((dir) => join(dir, ".codex", "rules"))];
  const matchers: Matcher[] = [];
  let requirements: string | null = null;
  try {
    requirements = readFileSync(codexRequirementsFile(), "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return "unreadable";
  }
  if (requirements !== null && !codexRequirementMatchers(requirements, matchers)) return "unreadable";
  for (const dir of [...new Set(dirs)]) {
    const files = codexRuleFiles(dir);
    if (files === "unreadable") return "unreadable";
    for (const file of files) {
      let raw: string;
      try {
        raw = readFileSync(file, "utf8");
      } catch {
        return "unreadable";
      }
      if (!codexRuleMatchers(raw, matchers)) return "unreadable";
    }
  }
  return { matchers, complete: false };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globTest(pattern: string): (text: string) => boolean {
  const norm = pattern.trim().replace(/\s+/g, " ");
  const pieces = (norm.endsWith(" *") && norm.length > 2 ? norm.slice(0, -2) : norm).split("*");
  const first = pieces[0]!;
  const last = pieces.length > 1 ? pieces.pop()! : null;
  const middle = pieces.slice(1);
  const ends = (text: string, at: number): boolean => at === text.length || text[at] === " ";
  return (text) => {
    if (!text.startsWith(first)) return false;
    let at = first.length;
    if (last === null) return ends(text, at);
    for (const piece of middle) {
      const found = text.indexOf(piece, at);
      if (found < 0) return false;
      at = found + piece.length;
    }
    for (let found = text.indexOf(last, at); found >= 0; found = text.indexOf(last, found + 1)) {
      if (ends(text, found + last.length)) return true;
    }
    return false;
  };
}

const MAX_MATCH_WORDS = 512;

function commandWords(cmd: string): string[][] {
  const words = cmd.replace(/['"\\]/g, "").split(/[\s;&|(){}<>`$!]+/).filter(Boolean);
  return [words, words.map(basename)];
}

let lastStarts: { cmd: string; starts: Set<string>; tooLong: boolean } | null = null;

function commandStarts(cmd: string): { starts: Set<string>; tooLong: boolean } {
  if (lastStarts?.cmd === cmd) return lastStarts;
  const starts = new Set<string>();
  let tooLong = false;
  const add = (words: string[]): void => {
    if (words.length > MAX_MATCH_WORDS) tooLong = true;
    else for (let i = 0; i < words.length; i++) starts.add(words.slice(i).join(" "));
  };
  for (const form of new Set([cmd, cmd.replace(/\\\r?\n/g, "")])) {
    starts.add(form).add(form.trim().replace(/\s+/g, " "));
    for (const part of new Set([...splitTopLevel(form).map((seg) => seg.text), ...form.split(/[;&|()`\n]+/)])) add(part.trim().split(/\s+/));
    commandWords(form).forEach(add);
  }
  lastStarts = { cmd, starts, tooLong };
  return lastStarts;
}

function matchesAnyStart(test: (text: string) => boolean, cmd: string): boolean {
  const { starts, tooLong } = commandStarts(cmd);
  if (tooLong) return true;
  for (const start of starts) if (test(start)) return true;
  return false;
}

function globMatcher(pattern: string): Matcher {
  const test = globTest(pattern);
  return (cmd) => matchesAnyStart(test, cmd);
}

function exactMatcher(pattern: string): Matcher | null {
  const norm = pattern.trim().replace(/:\*$/, " *");
  const tail = norm.endsWith(" *");
  const body = tail ? norm.slice(0, -2) : norm;
  if (!body || body.includes("*") || /\s\s|[^\S ]|^ | $/.test(body)) return null;
  const re = new RegExp(`^${escapeRegex(body)}${tail ? "(?: [\\s\\S]*)?" : ""}$`);
  return (cmd) => re.test(cmd);
}

export function ruleMatchesCommand(pattern: string, cmd: string): boolean {
  return globMatcher(pattern)(cmd);
}

const RULE_READERS: Partial<Record<HookHost, (cwd: string, dirs: ClaudeDirs) => RuleSet>> = {
  "claude-code": claudeRules,
  cursor: cursorRules,
  "gemini-cli": geminiRules,
  opencode: opencodeRules,
  antigravity: antigravityRules,
  codex: codexRules
};

const INSPECTION_ONLY_HOSTS = new Set<HookHost>(["codex"]);

const PROTECTED_PATH_RE = /(?:^|[\s=:/~])\.(?:git|claude|vscode|idea|husky)(?=[/\s;|&)]|$)|(?:^|[\s=:/~])\.(?:bashrc|bash_profile|bash_login|bash_logout|profile|zshrc|zprofile|zshenv|zlogin|zlogout|gitconfig|gitmodules|ripgreprc|mcp\.json)(?![A-Za-z0-9_])/;

function hostRules(host: HookHost, cwd: string | undefined, dirs: ClaudeDirs): RuleSet {
  const reader = RULE_READERS[host];
  return reader ? reader(cwd ?? process.cwd(), dirs) : { matchers: [], complete: false };
}

function ruleGate(rules: RuleSet, cmd: string, host: HookHost): boolean {
  if (rules === "unreadable") return false;
  if (PROTECTED_PATH_RE.test(cmd.replace(/['"\\]/g, ""))) return false;
  if (rules.matchers.some((matches) => matches(cmd))) return false;
  return rules.complete || readOnlyCommand(cmd, !INSPECTION_ONLY_HOSTS.has(host));
}

export function rewriteAllowed(cmd: string, host: HookHost, cwd: string | undefined, dirs: ClaudeDirs = currentClaudeDirs()): boolean {
  return ruleGate(hostRules(host, cwd, dirs), cmd, host);
}

export type RewriteContext = {
  host: HookHost;
  sessionId: string;
  cwd?: string | undefined;
  claudeDirs?: ClaudeDirs | undefined;
  pathEnv?: string | undefined;
  permissionMode?: string | undefined;
};

const ALLOW_RULE_MODES = new Set(["default", "acceptEdits", "dontAsk"]);

function rewriteWithoutPrompt(rules: RuleSet, context: RewriteContext): boolean {
  if (context.host !== "claude-code") return true;
  if (context.permissionMode === "bypassPermissions") return true;
  return rules !== "unreadable" && rules.allowsEverything === true && ALLOW_RULE_MODES.has(context.permissionMode ?? "");
}

// In a linked worktree (.git is a file), Claude Code's isolation guard refuses a
// command whose launcher it does not know when a git word is among its operands.
// Such segments stay as typed; their output is still shortened after the run.
const GIT_WORD_RE = /(?:^|[\s/'"`;&|(])git(?:\.exe|\.real|-[a-z][\w-]*)?(?=[\s`;&|)]|$)/;

function inLinkedWorktree(cwd: string | undefined): boolean {
  if (!cwd) return false;
  try {
    for (const dir of ancestors(cwd)) {
      const dotGit = join(dir, ".git");
      if (existsSync(dotGit)) return statSync(dotGit).isFile();
    }
  } catch {
    return true;
  }
  return false;
}

function headCheck(context: RewriteContext, dirs: ClaudeDirs): HeadCheck {
  const pathEnv = "pathEnv" in context ? context.pathEnv : process.env.PATH;
  let names: ShellNames | undefined;
  let linked: boolean | undefined;
  const refuses = (segment: string): boolean =>
    (context.host === "codex" && printsSourceFile(segment)) ||
    (context.host === "claude-code" && GIT_WORD_RE.test(segment) && (linked ??= inLinkedWorktree(context.cwd)));
  const check = (head: string, segment?: string): boolean => {
    if (segment !== undefined && refuses(segment)) return false;
    if (context.host !== "claude-code") return resolvableHead(head, context.cwd, pathEnv);
    names ??= claudeShellNames(dirs.configDir);
    if (!resolvableHead(head, context.cwd, pathEnv) && !names.paths.some((path) => resolvableHead(head, context.cwd, path))) return false;
    return head.includes("/") || !shadowedByShell(head, names);
  };
  return Object.assign(check, { refuses });
}

const SIMPLE_COMMAND_RE = /^[^\s;&|<>()$`\\{}*?[\]~#!]+(?: [^\s;&|<>()$`\\{}*?[\]~#!]+)*$/;

function narrowAllowRule(rules: RuleSet, cmd: string, context: RewriteContext): string | null {
  if (context.host !== "claude-code" || rules === "unreadable" || rewriteWithoutPrompt(rules, context)) return null;
  if (!ALLOW_RULE_MODES.has(context.permissionMode ?? "") || !SIMPLE_COMMAND_RE.test(cmd)) return null;
  if (PROTECTED_PATH_RE.test(cmd.replace(/['"]/g, ""))) return null;
  if ((rules.guards ?? []).some((matches) => matches(cmd))) return null;
  return (rules.trustedAllow ?? []).find((allow) => allow.matches(cmd))?.rule ?? null;
}

const MAX_REWRITE_CHARS = 65_536;

export type ShellRewrite = { command: string; allowedBy?: string; ask?: boolean };

const ASKED_ANYWAY_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:(?:npx|bunx|pnpm\s+exec|yarn\s+exec|uv\s+run|poetry\s+run)\s+)?(?:\.\/)?(?:ctest|gradlew|gradle|mvnw|mvnd|mvn|make|cmake|sbt|phpstan|phpunit|pest|pytest|py\.test|tox|nox|vitest|jest|mocha|playwright\s+test|tsc|(?:cargo|go)\s+(?:build|test|check|clippy|vet)|(?:bun|deno)\s+(?:test|check|lint|install)|(?:npm|pnpm|yarn)\s+(?:test|t|ci|install|run\s+\S+)|dotnet\s+(?:build|test)|swift\s+(?:build|test)|composer\s+(?:install|update|test))(?:\s|$)/;

function askedAnyway(cmd: string, context: RewriteContext): boolean {
  return context.host === "claude-code" && context.permissionMode === "default" && ASKED_ANYWAY_RE.test(cmd.trim());
}

export function rewriteShellDecision(
  cmd: string,
  context: RewriteContext,
  exec: string | null,
  recordUsage: (sessionId: string, routed: boolean) => void
): ShellRewrite | null {
  if (!exec || cmd.length > MAX_REWRITE_CHARS || /["\\$`;&|<>(){}]|'\\''/.test(exec)) return null;
  const dirs = context.claudeDirs ?? currentClaudeDirs();
  const rules = hostRules(context.host, context.cwd, dirs);
  const allowedBy = narrowAllowRule(rules, cmd, context);
  let rewritten = allowedBy || ruleGate(rules, cmd, context.host) ? rewrite(cmd, exec, headCheck(context, dirs)) : cmd;
  if (rewritten !== cmd && rules !== "unreadable" && (allowedBy
    ? (rules.guards ?? []).some((matches) => matches !== namesFileCommand && matches(rewritten))
    : rules.matchers.some((matches) => matches !== namesFileCommand && matches(rewritten)) || (rules.allow ?? []).some((matches) => matches(rewritten) && !matches(cmd)))) rewritten = cmd;
  recordUsage(context.sessionId, rewritten !== cmd);
  if (rewritten === cmd) return null;
  if (allowedBy) return { command: rewritten, allowedBy };
  if (rewriteWithoutPrompt(rules, context)) return { command: rewritten };
  return rules !== "unreadable" && askedAnyway(cmd, context) && !(rules.allow ?? []).some((matches) => matches(cmd)) && !(rules.trustedAllow ?? []).some((allow) => allow.matches(cmd))
    ? { command: rewritten, ask: true }
    : null;
}

export function rewriteShellCommand(
  cmd: string,
  context: RewriteContext,
  exec: string | null,
  recordUsage: (sessionId: string, routed: boolean) => void
): string | null {
  const decision = rewriteShellDecision(cmd, context, exec, recordUsage);
  return decision && !decision.ask ? decision.command : null;
}
