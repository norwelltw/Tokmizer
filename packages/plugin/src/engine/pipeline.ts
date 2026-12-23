import type { FilterDef } from "./schema";
import { stripAnsi } from "./transforms/strip-ansi";
import { stripLinesMatching } from "./transforms/strip-lines";
import { isJsonDocument, truncateLinesAt } from "./transforms/truncate-lines";
import { headTailLines, omissionMarker } from "./transforms/max-lines";
import { foldSimilarRuns } from "./transforms/fold-similar";

// Program logs, where long runs of lines differ only by their numbers (steps, frames, timings).
// Not file reads, tables or listings: there each row is data.
const FOLD_SIMILAR_SLUGS = new Set(["python", "node", "ffmpeg", "blender", "yt-dlp", "hyperframes-render"]);
import { foldPassing, FAILURE } from "./transforms/fold-passing";
import { maskAbsPaths } from "./transforms/mask-abs-paths";
import { smartCodeCollapse, looksLikeCode, foldPaddingMask } from "./transforms/smart-code";
import {
  dedupeAdjacent,
  collapseBlankRuns,
  dropVerboseLogs,
  looksLikeUnifiedDiff
} from "./transforms/prompt-compress";
import { getTransform } from "./transforms/registry";
import { smartLs } from "./transforms/smart-ls";
import "./transforms/smart-read";
import "./transforms/smart-find";
import "./transforms/path-list";
import "./transforms/smart-wc";
import "./transforms/smart-ctest";
import "./transforms/smart-phpstan";
import "./transforms/bun-frames";
import "./transforms/sbt-summary";
import "./transforms/dot-leaders";
import "./transforms/trim-end";
import "./transforms/smart-grep";
import "./transforms/smart-log";
import "./transforms/strip-banners";
import "./transforms/squeeze-output";
import "./transforms/ffmpeg-progress";

export function capMultiplier(verbosity: "normal" | "compact" | "minimal" | undefined): number {
  if (verbosity === "compact") return 0.6;
  if (verbosity === "minimal") return 0.3;
  return 1.0;
}

const CAP_FLOOR = 20;
const REPEATED_LINES_MIN = 8;
const BLANK_LINES_MIN = 3;

function compactTestSummary(lines: string[]): string[] {
  const [files, tests, started, elapsed] = lines.slice(-4);
  if (
    !files || !tests || !started || !elapsed ||
    !/^\s*Test Files\s+([1-9]\d*) passed \(\1\)$/.test(files) ||
    !/^\s*Tests\s+([1-9]\d*) passed \(\1\)$/.test(tests) ||
    !/^\s*Start at\s+\d{2}:\d{2}:\d{2}$/.test(started)
  ) return lines;
  const duration = /^(\s*Duration\s+\d+(?:\.\d+)?(?:ms|s))(?: \([^()\n]+\))?$/.exec(elapsed)?.[1];
  if (!duration) return lines;
  const body = lines.slice(0, -4).filter((line, index) => index > 2 || !/^ RUN  v\d+\.\d+\.\d+(?:[\w.+-]*) .+$/.test(line));
  return [...body, files, tests, duration];
}

type Compiled = {
  def: FilterDef;
  stripRegexes: RegExp[];
  dropRegexes: RegExp[];
};

const COMPILED = new WeakMap<FilterDef, Compiled>();

function compile(def: FilterDef): Compiled {
  const cached = COMPILED.get(def);
  if (cached) return cached;
  const stripRegexes = def.strip_lines_matching.map((p) => new RegExp(p));
  const dropRegexes = (def.drop_lines_matching ?? []).map((p) => new RegExp(p));
  const c: Compiled = { def, stripRegexes, dropRegexes };
  COMPILED.set(def, c);
  return c;
}

export type PipelineOpts = {
  verbosity?: "normal" | "compact" | "minimal";
  smartCode?: boolean;
  /** Command line that produced the output (lets transforms see flags such as ls sort options). */
  cmd?: string;
  /** Exit code of the command; on_empty success text is only used when it is 0 or unknown. */
  exitCode?: number | null | undefined;
  minCutChars?: number;
};

const QUIET_ACTION_RE = new RegExp([
  String.raw`(?:^|[\s;&|(])grep(?=\s)[^|;&]*?\s(?:-[A-Za-z]*q[A-Za-z]*|--quiet|--silent)(?=\s|$)`,
  String.raw`(?:^|[\s;&|(])find(?=\s)[^|;&]*?\s-(?:delete|quit|exec|execdir|ok|okdir|fprint0?|fprintf|fls|prune)(?=\s|$)`,
  String.raw`(?:^|[\s;&|(])(?:ruff|black|flake8)(?=\s)[^|;&]*?\s(?:-q+|--quiet)(?=\s|$)`,
  String.raw`(?:^|[\s;&|(])eslint(?=\s)[^|;&]*?\s(?:-o|--output-file)(?=[\s=]|$)`,
  String.raw`(?:^|[\s;&|(])prettier(?=\s)[^|;&]*?\s(?:-l|--list-different)(?=\s|$)`,
  // git formats meant for a program: an empty answer must stay empty.
  String.raw`(?:^|[\s;&|(])git(?=\s)[^|;&]*?\s(?:--porcelain|-z|--name-only|--name-status|--format|--pretty)(?=[\s=]|$)`
].join("|"));

/** Commands whose empty stdout does not mean "nothing found" (quiet/action modes). */
// grep-like tools exit 1 for "nothing matched": their placeholder is still true.
const NO_MATCH_EXIT_SLUGS = new Set(["grep", "ast-grep"]);

export function suppressesOnEmpty(cmd: string | undefined): boolean {
  return !!cmd && QUIET_ACTION_RE.test(cmd);
}

export function runLineTransform(name: string, lines: string[], cmd?: string): string[] {
  if (name === "smart-ls") return smartLs(lines, cmd);
  const tf = getTransform(name);
  return tf ? tf(lines) : lines;
}

export function applyFilter(input: string, def: FilterDef, opts: PipelineOpts = {}): string {
  return applyFilterWithTail(input, def, opts).text;
}

export function applyFilterWithTail(
  input: string,
  def: FilterDef,
  opts: PipelineOpts = {}
): { text: string; droppedTail: string | null } {
  const verbosity = opts.verbosity ?? "normal";
  if (
    !def.strip_ansi && def.strip_lines_matching.length === 0 && (def.drop_lines_matching ?? []).length === 0 && !def.transform &&
    !def.mask_abs_paths && !def.fold_passing && !def.truncate_lines_at &&
    !def.max_lines && !def.on_empty && !opts.smartCode && verbosity === "normal"
  ) {
    return { text: input, droppedTail: null };
  }
  const c = compile(def);
  let text = !def.preserve_exact && input.includes("\r\n") && !/^@@+ -\d/m.test(input)
    ? input.replace(/\r\n/g, "\n") : input;
  if (def.strip_ansi) text = stripAnsi(text);

  const trailingNewline = text.endsWith("\n");
  let lines = (trailingNewline ? text.slice(0, -1) : text).split("\n");

  if (c.stripRegexes.length) {
    lines = def.keep_failures
      ? lines.filter((l) => FAILURE.test(l) || !c.stripRegexes.some((p) => p.test(l)))
      : stripLinesMatching(lines, c.stripRegexes);
  }
  if (c.dropRegexes.length) lines = stripLinesMatching(lines, c.dropRegexes);

  if (verbosity !== "normal" && !def.preserve_exact && !isJsonDocument(text)) {
    lines = dedupeAdjacent(lines, REPEATED_LINES_MIN);
    lines = collapseBlankRuns(lines, BLANK_LINES_MIN);
  }
  if (verbosity === "minimal" && !def.preserve_exact) {
    if (def.slug !== "grep" && !looksLikeUnifiedDiff(lines)) lines = dropVerboseLogs(lines);
    if (def.slug === "vitest" || def.slug === "npm-test") lines = compactTestSummary(lines);
  }

  const minimumReadSpan = def.transform === "smart-read" && opts.smartCode !== true
    ? verbosity === "compact" ? 8 : verbosity === "minimal" ? 6 : 3
    : 3;
  if (!def.preserve_exact && (opts.smartCode || (opts.smartCode === undefined && verbosity !== "normal" && looksLikeCode(text)))) {
    lines = smartCodeCollapse(lines, minimumReadSpan);
  }

  if (def.transform) {
    if (def.transform === "smart-read") lines = smartCodeCollapse(lines, minimumReadSpan, def.slug === "read-tool");
    else lines = runLineTransform(def.transform, lines, opts.cmd);
  }

  const keepNumbering = def.slug === "read-tool";
  if (!keepNumbering && !def.preserve_exact) {
    const pad = foldPaddingMask(lines);
    if (pad.some(Boolean)) lines = lines.filter((_, i) => !pad[i]);
  }

  if (def.mask_abs_paths) {
    lines = maskAbsPaths(lines);
  }
  if (def.fold_passing) {
    lines = foldPassing(lines, def.fold_passing_threshold ?? 5);
  }
  if (def.truncate_lines_at) {
    lines = truncateLinesAt(lines, def.truncate_lines_at);
  }
  let droppedTail: string | null = null;
  if (def.max_lines) {
    const mult = def.scale_with_level ? capMultiplier(opts.verbosity) : 1.0;
    const effectiveCap = Math.min(def.max_lines, Math.max(CAP_FLOOR, Math.round(def.max_lines * mult)));
    const pad = keepNumbering ? foldPaddingMask(lines) : null;
    let foldedAway: string[] = [];
    const uncut = lines;
    if (!pad && lines.length > effectiveCap && FOLD_SIMILAR_SLUGS.has(def.slug)) {
      // Repetitive lines first: a cut that only drops them keeps more of what differs.
      const folded = foldSimilarRuns(lines);
      lines = folded.kept;
      foldedAway = folded.dropped;
    }
    const meaningful = pad ? pad.filter((x) => !x).length : lines.length;
    if (meaningful <= effectiveCap && foldedAway.length > 0) droppedTail = foldedAway.join("\n");
    if (meaningful > effectiveCap) {
      let cut = effectiveCap;
      if (pad) {
        let seen = 0;
        cut = 0;
        while (cut < lines.length && seen < effectiveCap) {
          if (!pad[cut]) seen += 1;
          cut += 1;
        }
      }
      const omitted = meaningful - effectiveCap;
      if (def.keep_failures) {
        // Keep the last lines too (final summary), as headTailLines does.
        const lastKept = pad ? 0 : effectiveCap - Math.ceil(effectiveCap * 0.7);
        const headCut = cut - lastKept;
        const tail = lines.slice(headCut, lines.length - lastKept);
        const last = lastKept > 0 ? lines.slice(lines.length - lastKept) : [];
        const nonFailureTail = tail.filter((l) => !FAILURE.test(l));
        const omitted = tail.reduce((count, line, i) => count + (!FAILURE.test(line) && !pad?.[headCut + i] ? 1 : 0), 0);
        droppedTail = foldedAway.length + nonFailureTail.length > 0 ? [...foldedAway, ...nonFailureTail].join("\n") : null;
        lines = [...lines.slice(0, headCut), ...(omitted > 0 ? [omissionMarker(omitted)] : []), ...tail.filter((l) => FAILURE.test(l)), ...last];
      } else if (keepNumbering) {
        droppedTail = lines.slice(cut).join("\n");
        lines = [...lines.slice(0, cut), omissionMarker(omitted)];
      } else {
        const { kept, dropped } = headTailLines(lines, effectiveCap);
        // The folded lines too: a partial restore (no raw original kept) must hold everything removed.
        const removed = [...foldedAway, ...dropped];
        droppedTail = removed.length > 0 ? removed.join("\n") : null;
        lines = kept;
      }
    }
    if (opts.minCutChars && uncut.join("\n").length - lines.join("\n").length < opts.minCutChars) {
      lines = uncut;
      droppedTail = null;
    }
  }

  let out = lines.join("\n");
  if (trailingNewline && out.length > 0) out += "\n";
  // on_empty is a success message: never for a failing exit code, nor when the raw output was only blank
  // lines (real output, e.g. `grep -h '^$'`). Real output filtered to nothing still gets it (exit 0/unknown).
  if (out.trim().length === 0 && def.on_empty && (input.length === 0 || input.trim().length > 0) && (opts.exitCode == null || opts.exitCode === 0 || (opts.exitCode === 1 && NO_MATCH_EXIT_SLUGS.has(def.slug))) && !suppressesOnEmpty(opts.cmd)) out = def.on_empty;
  return { text: out, droppedTail };
}
