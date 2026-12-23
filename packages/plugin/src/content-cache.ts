import { chmod, mkdir, readFile, writeFile, stat, lstat, readdir, rm, rename } from "node:fs/promises";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { maskSecrets } from "./learn/redact";
import { READ_EDIT_NOTICE } from "./engine/read-notice";
import { stripAnsi } from "./engine/transforms/strip-ansi";
import { oneLine } from "./one-line";
import { contentCacheDir, restoreConfigFile, tokmizerHome } from "./paths";
import { settleCut } from "./reread-ledger";
import { yoloEnabled } from "./yolo-mode";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_AGE_MS = 30 * DAY_MS;
const DEFAULT_DIR_CAP_BYTES = 200 * 1024 * 1024;
const DEFAULT_ENTRY_MAX_BYTES = 8 * 1024 * 1024;
const HASH_RE = /^[0-9a-f]{8,64}$/i;
const ENTRY_NAME_RE = /^[0-9a-f]{8,64}$/;
const META_SUFFIX = ".meta";
const LIST_LIMIT = 30;
const GREP_LIMIT = 200;
const DENIED_CODES = new Set(["EPERM", "EACCES", "EROFS"]);
const RESTORE_USAGE = [
  "usage: tkr restore <hash> [--lines a:b] [--grep pattern]",
  "       tkr restore --list [--all-projects]",
  "       tkr restore --grep <pattern> [--all-projects]",
  ""
].join("\n");

export type CacheEntryMeta = { at: number; bytes: number; lines: number; partial: boolean; label?: string; project?: string };

export type CacheEntry = { hash: string; at: number; bytes: number; lines: number | null; partial: boolean | null; label: string | null; project: string | null };

type RestoreResult = { stdout?: string; stderr?: string; code: number; restoredTokens?: number };

export type RestoreConfig = { maxAgeDays?: number; disabled?: boolean };

export function readRestoreConfig(): RestoreConfig {
  try {
    const parsed = JSON.parse(readFileSync(restoreConfigFile(), "utf8")) as Record<string, unknown>;
    const days = parsed.maxAgeDays;
    return {
      ...(typeof days === "number" && Number.isFinite(days) && days > 0 ? { maxAgeDays: Math.min(days, 365) } : {}),
      ...(parsed.disabled === true ? { disabled: true } : {})
    };
  } catch {
    return {};
  }
}

function defaultMaxAgeMs(): number {
  const days = readRestoreConfig().maxAgeDays;
  return days ? days * DAY_MS : DEFAULT_MAX_AGE_MS;
}

function envInt(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

export function contentCacheLimits(env: NodeJS.ProcessEnv = process.env): { maxAgeMs: number; maxBytes: number; entryMaxBytes: number } {
  return {
    maxAgeMs: envInt("TOKMIZER_CCR_MAX_AGE_MS", defaultMaxAgeMs(), env),
    maxBytes: envInt("TOKMIZER_CCR_DIR_CAP_BYTES", DEFAULT_DIR_CAP_BYTES, env),
    entryMaxBytes: envInt("TOKMIZER_CCR_ENTRY_MAX_BYTES", DEFAULT_ENTRY_MAX_BYTES, env)
  };
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await chmod(dir, 0o700);
  } catch {}
}

function projectRoot(cwd: string = process.cwd()): string {
  let dir: string;
  try {
    dir = realpathSync(resolve(cwd));
  } catch {
    dir = resolve(cwd);
  }
  for (let cur = dir; ; cur = dirname(cur)) {
    if (existsSync(join(cur, ".git"))) return cur;
    if (dirname(cur) === cur) return dir;
  }
}

function splitLines(content: string): string[] {
  if (content === "") return [];
  return (content.endsWith("\n") ? content.slice(0, -1) : content).split("\n");
}

export async function writeContentCache(
  hash: string,
  content: string,
  env: NodeJS.ProcessEnv = process.env,
  info: { partial?: boolean; label?: string | undefined; cwd?: string | undefined } = {}
): Promise<boolean> {
  return typeof (await putEntry(hash, content, env, info)) !== "string";
}

async function prepareDir(dir: string): Promise<boolean> {
  if (dir !== contentCacheDir()) {
    await mkdir(dir, { mode: 0o700 }).catch(() => {});
    return ownedAndPrivate(dir, "isDirectory");
  }
  await ensurePrivateDir(tokmizerHome());
  await ensurePrivateDir(dir);
  return true;
}

async function putEntry(
  hash: string,
  content: string,
  env: NodeJS.ProcessEnv,
  info: { partial?: boolean; label?: string | undefined; cwd?: string | undefined },
  dir: string = contentCacheDir()
): Promise<{ hash: string } | "denied" | "refused"> {
  if (yoloEnabled()) return "refused";
  if (!HASH_RE.test(hash)) return "refused";
  content = maskSecrets(content);
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > envInt("TOKMIZER_CCR_ENTRY_MAX_BYTES", DEFAULT_ENTRY_MAX_BYTES, env)) {
    return "refused";
  }
  if (dir !== contentCacheDir()) hash = contentId(content);
  const target = join(dir, hash);
  const tmp = `${target}.tmp-${process.pid}-${process.hrtime.bigint()}`;
  try {
    if (!(await prepareDir(dir)) || yoloEnabled()) return "refused";
    await writeFile(tmp, content, { mode: 0o600 });
    await chmod(tmp, 0o600);
    if (yoloEnabled()) {
      await rm(tmp, { force: true });
      return "refused";
    }
    await rename(tmp, target);
  } catch (err) {
    try {
      await rm(tmp);
    } catch {}
    return DENIED_CODES.has((err as NodeJS.ErrnoException).code ?? "") ? "denied" : "refused";
  }
  const meta: CacheEntryMeta = {
    at: Date.now(),
    bytes,
    lines: splitLines(content).length,
    partial: info.partial === true,
    ...(info.label ? { label: info.label.slice(0, 40) } : {}),
    ...("cwd" in info && !info.cwd ? {} : { project: projectRoot(info.cwd) })
  };
  try {
    await writeFile(`${target}${META_SUFFIX}`, JSON.stringify(meta), { mode: 0o600 });
  } catch {}
  return { hash };
}

function fallbackDirs(): string[] {
  const name = `tokmizer-cache-${process.getuid?.() ?? "user"}`;
  const chosen = process.env.TOKMIZER_SPARE_DIR;
  return (chosen ? [chosen] : [...new Set([tmpdir(), "/tmp"])]).map((root) => join(root, name));
}

async function ownedAndPrivate(path: string, kind: "isFile" | "isDirectory"): Promise<boolean> {
  try {
    const s = await lstat(path);
    return s[kind]() && (process.platform === "win32" || (s.uid === process.getuid?.() && (s.mode & 0o077) === 0));
  } catch {
    return false;
  }
}

function contentId(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

async function cacheDirs(): Promise<string[]> {
  const dirs = [contentCacheDir()];
  for (const dir of fallbackDirs()) {
    if (await ownedAndPrivate(dir, "isDirectory")) dirs.push(dir);
  }
  return dirs;
}

export async function spareCacheDirs(): Promise<string[]> {
  return (await cacheDirs()).slice(1);
}

type LiveEntry = { dir: string; name: string; mtimeMs: number; size: number };

async function ownCacheWritable(): Promise<boolean> {
  const dir = contentCacheDir();
  const probe = join(dir, `.probe-${process.pid}-${process.hrtime.bigint()}`);
  try {
    await ensurePrivateDir(dir);
    await writeFile(probe, "", { mode: 0o600, flag: "wx" });
    await rm(probe);
    return true;
  } catch {
    return false;
  }
}

async function liveEntries(ownOnly = false): Promise<LiveEntry[]> {
  const maxAge = contentCacheLimits().maxAgeMs;
  const now = Date.now();
  const live = new Map<string, LiveEntry>();
  for (const dir of ownOnly ? [contentCacheDir()] : await cacheDirs()) {
    const names = await readdir(dir).catch((): string[] => []);
    for (const name of names) {
      if (!ENTRY_NAME_RE.test(name) || live.has(name)) continue;
      if (dir !== contentCacheDir() && !(await ownedAndPrivate(join(dir, name), "isFile"))) continue;
      try {
        const s = await stat(join(dir, name));
        if (now - s.mtimeMs <= maxAge) live.set(name, { dir, name, mtimeMs: s.mtimeMs, size: s.size });
      } catch {}
    }
  }
  return [...live.values()];
}

async function findContent(hash: string): Promise<{ dir: string; content: string } | null> {
  const maxAge = contentCacheLimits().maxAgeMs;
  for (const dir of await cacheDirs()) {
    const file = join(dir, hash);
    const shared = dir !== contentCacheDir();
    if (shared && !(await ownedAndPrivate(file, "isFile"))) continue;
    try {
      if (Date.now() - (await stat(file)).mtimeMs > maxAge) continue;
      const content = await readFile(file, "utf8");
      if (!shared || contentId(content) === hash) return { dir, content };
    } catch {}
  }
  return null;
}

function ccrDisabled(env: NodeJS.ProcessEnv): boolean {
  const disabled = env.TOKMIZER_CCR_DISABLED;
  return disabled === "1" || disabled === "true" || yoloEnabled() || readRestoreConfig().disabled === true;
}

const MARKER_LOOKALIKE_RE = /^(?=(?:\x1b\[[0-9;]*m)*(?:\[tkr |\[tokmizer\]))/gm;
const NOTICE_LINE_RE = /^(?:\x1b\[[0-9;]*m)*\[(?:tkr:|same output as )/;
const NOTICE_KINDS: ReadonlyArray<(line: string) => boolean> = [
  (line) => line === READ_EDIT_NOTICE,
  (line) => /^\[tkr: previous log line repeated \d+ additional times\]$/.test(line),
  (line) => /^\[same output as `.*` earlier in this session, unchanged, ~\d+ tokens\]$/.test(line)
];

export function neutralizeMarkers(text: string, input: string | null | undefined): string {
  const marked = text.replace(MARKER_LOOKALIKE_RE, "> ");
  if (!marked.includes("[tkr:") && !marked.includes("[same output as ")) return marked;
  const inputLines = input == null ? null : input.split(/[\n\r\u2028\u2029]/).map(stripAnsi).filter((line) => NOTICE_LINE_RE.test(line));
  const genuine = (line: string): boolean => {
    if (inputLines == null) return false;
    const kind = NOTICE_KINDS.find((matches) => matches(line));
    return kind != null && !inputLines.some(kind);
  };
  return marked.split(/([\n\r\u2028\u2029])/).map((line) => (NOTICE_LINE_RE.test(line) && !genuine(line) ? `> ${line}` : line)).join("");
}

/** Note appended when the original is too large to keep, so the omission is not mistaken for a recoverable one. */
function tooLargeNote(compressed: string, bytes: number, env: NodeJS.ProcessEnv): string {
  const limit = contentCacheLimits(env).entryMaxBytes;
  const lead = compressed === "" || compressed.endsWith("\n") ? "" : "\n";
  const mb = (n: number): string => `${Math.ceil(n / (1024 * 1024))} MB`;
  return `${lead}[tkr: full output too large to keep (${mb(bytes)} > ${mb(limit)} limit), no restore available]\n`;
}

function unsavedNote(compressed: string): string {
  const lead = compressed === "" || compressed.endsWith("\n") ? "" : "\n";
  return `${lead}[tkr: the full output could not be saved, no restore available]\n`;
}

function exceedsEntryLimit(content: string, env: NodeJS.ProcessEnv): number | null {
  const bytes = Buffer.byteLength(content, "utf8");
  return bytes > contentCacheLimits(env).entryMaxBytes ? bytes : null;
}

type RestoreSource = { label?: string | undefined; cwd?: string | undefined };

async function storeEntry(content: string, partial: boolean, source: RestoreSource, env: NodeJS.ProcessEnv): Promise<string | null> {
  const hash = contentId(content);
  const put = await putEntry(hash, content, env, { partial, label: source.label, ...("cwd" in source ? { cwd: source.cwd } : {}) });
  if (typeof put !== "string") return hash;
  if (put !== "denied") return null;
  const dir = fallbackDirs()[0]!;
  const spare = await putEntry(hash, content, env, { partial, label: source.label, ...("cwd" in source ? { cwd: source.cwd } : {}) }, dir);
  if (typeof spare === "string") return null;
  await pruneDir(dir, contentCacheLimits(env));
  return spare.hash;
}

/** Restore hint on its own line, always newline-terminated, with no leading blank line. */
function restoreHint(compressed: string, hash: string): string {
  const lead = compressed === "" || compressed.endsWith("\n") ? "" : "\n";
  return `${lead}[tkr restore ${hash}]\n`;
}

const FAILURE_WORD_RE = /✕|✗|×|\bFAIL\b|\bERROR\b|\bFATAL\b|\bError|\berror|Expected|Received|\bfailed\b|^Traceback \(most recent call last\):$|\w(?:Error|Exception):|^panic: /;
const ZERO_FAILURES_RE = /\b0 (?:failed|failures?|errors?)\b|\b(?:failed|failures?|errors?)\s*[:=]?\s*0\b|\bNo errors? found\b/gi;
const VISIBLE_CUT_RE = /^… \(?\d+ more lines omitted\)?$|^… \d+ similar log lines dropped(?:, no errors)? …$/m;

const CUT_LINE_RE = /…$| ×\d+$|^… .+ …$|^\s*… \(repeated \d+x\)$/;

function visiblyCut(compressed: string, raw: string | null | undefined): boolean {
  if (VISIBLE_CUT_RE.test(compressed)) return true;
  const cuts = compressed.split("\n").filter((line) => CUT_LINE_RE.test(line));
  if (!raw || cuts.length === 0) return cuts.length > 0;
  const own = new Set(stripAnsi(raw).split(/\r?\n/));
  return cuts.some((line) => !own.has(line));
}

export function cleanSuccess(exitCode: number | null | undefined, text: string): boolean {
  return exitCode === 0 && !text.split("\n").some((line) => FAILURE_WORD_RE.test(line.replace(ZERO_FAILURES_RE, "")));
}

export async function captureForRestore(
  droppedTail: string | null,
  compressed: string,
  env: NodeJS.ProcessEnv = process.env,
  source: RestoreSource & { raw?: string | null | undefined; quiet?: boolean } = {}
): Promise<string> {
  compressed = neutralizeMarkers(compressed, source.raw);
  if (ccrDisabled(env)) return compressed;
  if (!droppedTail) return compressed;
  if (source.quiet && visiblyCut(compressed, source.raw)) source = { ...source, quiet: false };
  const hint = (hash: string): string => restoreHint(compressed, hash);
  if (Buffer.byteLength(droppedTail, "utf8") <= Buffer.byteLength(hint("0".repeat(16)), "utf8")) return compressed;
  if (source.raw) {
    const full = await storeEntry(source.raw, false, source, env);
    if (full) return source.quiet ? compressed : `${compressed}${hint(full)}`;
  }
  const tail = await storeEntry(droppedTail, true, source, env);
  if (tail) return source.quiet ? compressed : `${compressed}${hint(tail)}`;
  if (yoloEnabled()) return compressed;
  const big = exceedsEntryLimit(source.raw || droppedTail, env);
  if (big) return `${compressed}${tooLargeNote(compressed, big, env)}`;
  return source.raw ?? `${compressed}${unsavedNote(compressed)}`;
}

export async function captureOriginalForRestore(
  original: string | null,
  compressed: string,
  env: NodeJS.ProcessEnv = process.env,
  source: RestoreSource = {}
): Promise<string> {
  compressed = neutralizeMarkers(compressed, original);
  if (ccrDisabled(env)) return compressed;
  if (!original) return compressed;
  const hash = await storeEntry(original, false, source, env);
  if (hash) return `${compressed}${restoreHint(compressed, hash)}`;
  if (yoloEnabled()) return compressed;
  const big = exceedsEntryLimit(original, env);
  return big ? `${compressed}${tooLargeNote(compressed, big, env)}` : original;
}

async function readMeta(dir: string, hash: string): Promise<CacheEntryMeta | null> {
  try {
    const parsed = JSON.parse(await readFile(join(dir, `${hash}${META_SUFFIX}`), "utf8")) as Partial<CacheEntryMeta>;
    if (typeof parsed.at !== "number" || typeof parsed.bytes !== "number" || typeof parsed.lines !== "number" || typeof parsed.partial !== "boolean") return null;
    return {
      at: parsed.at,
      bytes: parsed.bytes,
      lines: parsed.lines,
      partial: parsed.partial,
      ...(typeof parsed.label === "string" && parsed.label ? { label: oneLine(parsed.label) } : {}),
      ...(typeof parsed.project === "string" && parsed.project ? { project: parsed.project } : {})
    };
  } catch {
    return null;
  }
}

export async function listContentCache(): Promise<CacheEntry[]> {
  const entries: CacheEntry[] = [];
  for (const { dir, name, mtimeMs, size } of await liveEntries(await ownCacheWritable())) {
    const meta = await readMeta(dir, name);
    entries.push({
      hash: name,
      at: mtimeMs,
      bytes: size,
      lines: meta?.lines ?? null,
      partial: meta?.partial ?? null,
      label: meta?.label ?? null,
      project: meta?.project ?? null
    });
  }
  return entries.sort((a, b) => b.at - a.at);
}

export async function contentCacheStats(): Promise<{ entries: number; bytes: number; partialEntries: number; retentionDays: number; entryMaxBytes: number; maxBytes: number }> {
  const entries = await listContentCache();
  const limits = contentCacheLimits();
  return {
    entries: entries.length,
    bytes: entries.reduce((sum, e) => sum + e.bytes, 0),
    partialEntries: entries.filter((e) => e.partial === true).length,
    retentionDays: Math.round((limits.maxAgeMs / DAY_MS) * 100) / 100,
    entryMaxBytes: limits.entryMaxBytes,
    maxBytes: limits.maxBytes
  };
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function ageLabel(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (60 * 24))}d`;
}

export function retentionLabel(maxAgeMs: number = contentCacheLimits().maxAgeMs): string {
  if (maxAgeMs < DAY_MS) return ageLabel(maxAgeMs);
  const days = Math.round(maxAgeMs / DAY_MS);
  return `${days} day${days === 1 ? "" : "s"}`;
}

function renderList(entries: CacheEntry[]): string {
  const kept = retentionLabel();
  if (entries.length === 0) {
    return `  Restore cache is empty. An entry appears when an output is shortened and is kept ${kept}.\n`;
  }
  const total = entries.reduce((sum, e) => sum + e.bytes, 0);
  const rule = "  " + "─".repeat(60);
  const now = Date.now();
  const lines = [
    `  Restore cache · ${entries.length} entr${entries.length === 1 ? "y" : "ies"} · ${formatBytes(total)} · kept ${kept}`,
    rule,
    `  ${"Hash".padEnd(18)}${"Age".padEnd(6)}${"Size".padStart(9)}${"Lines".padStart(8)}  Command`,
    rule
  ];
  for (const e of entries.slice(0, LIST_LIMIT)) {
    const count = e.lines == null ? "?" : String(e.lines).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    const flag = e.partial ? "  (partial)" : "";
    lines.push(`  ${e.hash.padEnd(18)}${ageLabel(now - e.at).padEnd(6)}${formatBytes(e.bytes).padStart(9)}${count.padStart(8)}  ${e.label ?? "—"}${flag}`);
  }
  lines.push(rule);
  if (entries.length > LIST_LIMIT) lines.push(`  ${entries.length - LIST_LIMIT} older entries not shown.`);
  lines.push("  Show one: tkr restore <hash> [--lines a:b] [--grep pattern]", "");
  return lines.join("\n");
}

async function resolveHash(prefix: string): Promise<{ hash: string } | { error: string }> {
  if (!HASH_RE.test(prefix)) return { error: `tkr restore: no cached content for ${prefix}\n` };
  const exact = prefix.toLowerCase();
  const matches = (await liveEntries()).map((entry) => entry.name).filter((name) => name.startsWith(exact));
  if (matches.includes(exact)) return { hash: exact };
  if (matches.length === 1) return { hash: matches[0]! };
  if (matches.length > 1) return { error: `tkr restore: ${prefix} matches ${matches.length} entries, use more characters\n` };
  return { error: `tkr restore: no cached content for ${prefix} (entries are kept ${retentionLabel()}; see tkr restore --list)\n` };
}

function parseRange(spec: string, total: number): { from: number; to: number } | null {
  const m = /^(\d*):(\d*)$/.exec(spec) ?? /^(\d+)()$/.exec(spec);
  if (!m) return null;
  const single = !spec.includes(":");
  const from = m[1] ? Number(m[1]) : 1;
  const to = single ? from : m[2] ? Number(m[2]) : total;
  if (from < 1 || to < from) return null;
  return { from, to: Math.min(to, total) };
}

function compilePattern(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

async function grepAll(re: RegExp, pattern: string, project: string | null): Promise<RestoreResult> {
  const out: string[] = [];
  let more = 0;
  for (const entry of await listContentCache()) {
    if (project != null && entry.project !== project) continue;
    const content = await readContentCache(entry.hash);
    if (content == null) continue;
    splitLines(content).forEach((line, i) => {
      if (!re.test(line)) return;
      if (out.length < GREP_LIMIT) out.push(`${entry.hash}:${i + 1}:${line}`);
      else more += 1;
    });
  }
  if (out.length === 0) {
    const scope = project != null ? " in this project (add --all-projects to search every project)" : "";
    return { stderr: `tkr restore: no cached line matches ${pattern}${scope}\n`, code: 1 };
  }
  const stdout = out.join("\n") + "\n";
  return {
    stdout,
    ...(more ? { stderr: `tkr restore: ${more} more matches not shown; narrow with tkr restore <hash> --grep <pattern>\n` } : {}),
    code: 0,
    restoredTokens: Math.round(Buffer.byteLength(stdout, "utf8") / 4)
  };
}

export async function restoreCommand(argv: string[], cwd: string = process.cwd()): Promise<RestoreResult> {
  let hash: string | undefined;
  let list = false;
  let allProjects = false;
  let pattern: string | undefined;
  let range: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--list" && !list) list = true;
    else if (arg === "--all-projects" && !allProjects) allProjects = true;
    else if (arg === "--grep" && pattern == null && argv[i + 1] != null) pattern = argv[++i];
    else if (arg === "--lines" && range == null && argv[i + 1] != null) range = argv[++i];
    else if (!arg.startsWith("--") && hash == null) hash = arg;
    else return { stderr: RESTORE_USAGE, code: 1 };
  }
  if (list) {
    if (hash != null || pattern != null || range != null) return { stderr: RESTORE_USAGE, code: 1 };
    const project = allProjects ? null : projectRoot(cwd);
    const entries = (await listContentCache()).filter((e) => project == null || e.project === project);
    return { stdout: renderList(entries), code: 0 };
  }
  const re = pattern != null ? compilePattern(pattern) : null;
  if (pattern != null && !re) return { stderr: `tkr restore: invalid pattern ${pattern}\n`, code: 1 };
  if (hash == null) {
    if (re && range == null) return grepAll(re, pattern!, allProjects ? null : projectRoot(cwd));
    return { stderr: RESTORE_USAGE, code: 1 };
  }
  if (allProjects) return { stderr: RESTORE_USAGE, code: 1 };
  const resolved = await resolveHash(hash);
  if ("error" in resolved) return { stderr: resolved.error, code: 1, restoredTokens: 0 };
  const found = await findContent(resolved.hash);
  if (!found) return { stderr: `tkr restore: no cached content for ${hash}\n`, code: 1, restoredTokens: 0 };
  const content = found.content;
  const meta = await readMeta(found.dir, resolved.hash);
  const note = meta?.partial
    ? "tkr restore: partial entry, it holds only the part left out of the shortened output (the full output was over the per-entry limit)\n"
    : "";
  let stdout = content;
  let part: string | undefined;
  if (range != null || re) {
    const all = splitLines(content);
    const span = range != null ? parseRange(range, all.length) : { from: 1, to: all.length };
    if (!span) return { stderr: `tkr restore: invalid --lines ${range}, use a:b, a:, :b or n (1-based)\n`, code: 1 };
    if (span.from > all.length) return { stderr: `${note}tkr restore: entry has ${all.length} lines\n`, code: 1 };
    const picked = all.slice(span.from - 1, span.to);
    const out = re
      ? picked.flatMap((line, i) => (re.test(line) ? [`${span.from + i}:${line}`] : []))
      : picked;
    part = (re ? picked.filter((line) => re.test(line)) : picked).join("\n");
    if (out.length === 0) return { stderr: `${note}tkr restore: no line matches ${pattern}\n`, code: 1 };
    stdout = out.join("\n") + "\n";
  }
  settleCut(resolved.hash, part);
  return {
    stdout,
    ...(note ? { stderr: note } : {}),
    code: 0,
    restoredTokens: Math.round(Buffer.byteLength(stdout, "utf8") / 4)
  };
}

export async function readContentCache(hash: string): Promise<string | null> {
  if (!HASH_RE.test(hash)) return null;
  return (await findContent(hash))?.content ?? null;
}

async function pruneDir(dir: string, { maxAgeMs, maxBytes }: { maxAgeMs: number; maxBytes: number }): Promise<void> {
  const entries = await readdir(dir).catch((): string[] => []);
  const now = Date.now();
  const live = new Map<string, { mtimeMs: number; size: number }>();
  for (const entry of entries) {
    const path = join(dir, entry);
    try {
      const s = await stat(path);
      if (now - s.mtimeMs > maxAgeMs) {
        await rm(path);
      } else {
        live.set(entry, { mtimeMs: s.mtimeMs, size: s.size });
      }
    } catch {}
  }
  for (const name of [...live.keys()]) {
    if (!name.endsWith(META_SUFFIX) || live.has(name.slice(0, -META_SUFFIX.length))) continue;
    try {
      await rm(join(dir, name));
    } catch {}
    live.delete(name);
  }
  const order = [...live.entries()].filter(([name]) => !name.endsWith(META_SUFFIX)).sort((a, b) => a[1].mtimeMs - b[1].mtimeMs);
  let total = order.reduce((sum, [, f]) => sum + f.size, 0);
  for (const [name, f] of order) {
    if (total <= maxBytes) break;
    try {
      await rm(join(dir, name));
      total -= f.size;
      await rm(join(dir, `${name}${META_SUFFIX}`), { force: true });
    } catch {}
  }
}

export async function pruneContentCache(): Promise<void> {
  const limits = contentCacheLimits();
  for (const dir of await cacheDirs()) await pruneDir(dir, limits);
}

const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export async function pruneContentCacheIfDue(now: number = Date.now()): Promise<boolean> {
  const stamp = join(tokmizerHome(), "content-cache-pruned");
  try {
    if (now - (await stat(stamp)).mtimeMs < PRUNE_INTERVAL_MS) return false;
  } catch {}
  try {
    await mkdir(tokmizerHome(), { recursive: true, mode: 0o700 });
    await writeFile(stamp, String(now), { mode: 0o600 });
  } catch {
    return false;
  }
  await pruneContentCache();
  return true;
}

export function scheduleContentCachePrune(): void {
  const run = (): void => {
    pruneContentCacheIfDue().catch(() => {});
  };
  setTimeout(run, 30_000).unref();
  setInterval(run, PRUNE_INTERVAL_MS).unref();
}
