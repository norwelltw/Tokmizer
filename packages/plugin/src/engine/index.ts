import { loadFilters, type LoadedFilter } from "./loader";
import { selectFilter } from "./matcher";
import { withUserFilters, USER_FILTER_PREFIX } from "./user-filters";
import { applyFilter, applyFilterWithTail, runLineTransform, suppressesOnEmpty, type PipelineOpts } from "./pipeline";
import { looksLikeFailure } from "./debug-detect";
import { QUIET_HEADS, splitTopLevel, routingCandidates, normalizeHead, lastSegment, outputStages, producingSegment, unwrapRunner, TOOL_SYNTHETIC_RE } from "./routing";
import { yoloExcerpt } from "./yolo";
import { stripAnsi } from "./transforms/strip-ansi";
import { isJsonDocument, JSON_KEEP_MAX } from "./transforms/truncate-lines";
import { condenseLogNoise } from "./transforms/prompt-compress";
import { compactStructuredOutput } from "./compact-structured";
import { compactRepeatedDiagnostics } from "./repeated-diagnostics";
import { dedupeAdjacent } from "./transforms/prompt-compress";
import { collapseTscFileList, requestsTscListing } from "./tsc-listing";
import { summarizeTestFailures, TEST_COMMAND_RE } from "./test-failures";
import { defaultRulesRuntime } from "../default-rules";

export type RunResult = {
  output: string;
  filterId: string | null;
  rawBytes: number;
  filteredBytes: number;
  debugBypass: boolean;
  droppedTail?: string | null;
  failureSummary?: boolean;
};

export type FilterResolver = (cmd: string, allowed: Set<string> | null) => Promise<LoadedFilter | null>;

let activeResolver: FilterResolver | null = null;

export function setFilterResolver(r: FilterResolver | null): void {
  activeResolver = r;
}

async function defaultResolver(
  cmd: string,
  allowed: Set<string> | null
): Promise<LoadedFilter | null> {
  const filters = await loadFilters();
  if (filters.size > 0) return selectFilter(cmd, filters.values(), allowed, filters);
  const builtin = defaultRulesRuntime();
  return builtin ? builtin.selectFor(cmd, "free", allowed ? [...allowed] : undefined) : null;
}

export type ProcessOpts = PipelineOpts & { exitCode?: number | null | undefined; yolo?: boolean; resolver?: FilterResolver | undefined };

const EXIT_ONE_IS_FINDINGS =
  /^(?:grep|rg|find|eslint|ruff|flake8|mypy|prettier|biome|black|stylelint)(?:\s|$)|^git\s+(?:diff|grep)\b/;

const GIT_OBJECT_RE = /^(?:commit [0-9a-f]{7,}|tag \S|tree \S|diff --(?:git|cc|combined) )/m;
const FALLBACK_MIN_BYTES = 2048;
const JSON_WHOLE_MAX_RAW = 64 * 1024;
const FAILURE_NOISE_MIN_BYTES = 2048;
export const READ_FOLD_MIN_BYTES = 32 * 1024;
const SHELL_READ_WHOLE_BYTES = 4096;
const CUT_MIN_CHARS = 1200;
// Instructions, specs and notes: read to be followed, so never cut. Covers the Read tool
// and the shell commands agents use to print a file (Codex, Cursor, Windows...).
const DOCUMENT_FILE_RE = /(?:\.(?:md|mdx|mdc|markdown|rst|adoc|asciidoc|org)|(?:^|[\/\\])(?:README|CHANGELOG|LICENSE|NOTICE|CONTRIBUTING|AGENTS|CLAUDE|GEMINI|\.cursorrules|\.windsurfrules)(?:\.[A-Za-z]+)?)["']?$/i;
const PLAIN_TEXT_FILE_RE = /\.(?:txt|diff|patch)["']?$/i;
const FILE_PRINTER_RE = /^(?:cat|bat|batcat|nl|head|tail|sed|awk|more|less|type|get-content|gc)$/i;

const LIGHT_LISTING_RE = /^(?:ls|wc|pwd|stat|file|date|which|git\s+(?:status|branch|rev-parse))(?:\s|$)/;

function readsDocument(cmd: string, producer: string | null, readTool: boolean): boolean {
  if (readTool) return DOCUMENT_FILE_RE.test(cmd.trim());
  if (producer == null) return false;
  const words = producer.trim().split(/\s+/);
  const head = (words[0] ?? "").split(/[\/\\]/).pop() ?? "";
  return FILE_PRINTER_RE.test(head) && words.slice(1).some((w) => !w.startsWith("-") && DOCUMENT_FILE_RE.test(w));
}

const SAME_RULE_ONLY = new Set(["path-list", "jj", "jj-exact", "find", "fd", "ls"]);

function stripBashTool(cmd: string): string {
  return cmd.startsWith("bash-tool: ") ? cmd.slice(11) : cmd;
}

function readsFilesOnly(cmd: string): boolean {
  const command = stripBashTool(cmd);
  if (TOOL_SYNTHETIC_RE.test(command)) return false;
  const stages = command.split("\n").flatMap((line) => splitTopLevel(line, false)).map(normalizeHead).filter(Boolean);
  const reads = stages.filter((stage) => FILE_PRINTER_RE.test(stage.split(/\s/)[0]!)).length;
  return stages.length > 1 && reads > 0 && stages.every((stage) => {
    const head = stage.split(/\s/)[0]!;
    return FILE_PRINTER_RE.test(head) || QUIET_HEADS.has(head) || LIGHT_LISTING_RE.test(stage);
  });
}

function isShortShellRead(cmd: string, rawBytes: number): boolean {
  const command = stripBashTool(cmd);
  if (rawBytes >= SHELL_READ_WHOLE_BYTES || TOOL_SYNTHETIC_RE.test(command)) return false;
  const stages = command.split("\n").flatMap((line) => splitTopLevel(line, true)).filter((stage) => stage.trim());
  if (stages.some((stage) => splitTopLevel(stage, false).length > 1)) return false;
  const heads = stages.map((stage) => normalizeHead(stage).split(/\s/)[0]!);
  return heads.some((head) => FILE_PRINTER_RE.test(head)) &&
    heads.every((head, i) => FILE_PRINTER_RE.test(head) || QUIET_HEADS.has(head) || LIGHT_LISTING_RE.test(normalizeHead(stages[i]!)));
}

function failureStripped(output: string, filter: LoadedFilter, verbosity: PipelineOpts["verbosity"]): string {
  const kept = applyFilter(output, {
    ...filter,
    keep_failures: true,
    fold_passing: false,
    mask_abs_paths: false,
    transform: undefined,
    truncate_lines_at: undefined,
    max_lines: undefined,
    on_empty: undefined
  }, { verbosity: "normal", smartCode: false });
  if (kept.trim().length === 0) return stripAnsi(output);
  if (verbosity !== "compact" && verbosity !== "minimal") return kept;
  const trailing = kept.endsWith("\n") ? "\n" : "";
  return dedupeAdjacent((trailing ? kept.slice(0, -1) : kept).split("\n")).join("\n") + trailing;
}

export async function processOutput(
  cmd: string,
  output: string,
  allowedSlugs: Set<string> | null,
  opts: ProcessOpts = {}
): Promise<RunResult> {
  const rawBytes = Buffer.byteLength(output, "utf8");
  const { exitCode, yolo = false, resolver: requestResolver, ...pipelineOpts } = opts;
  const effectiveCmd = normalizeHead(lastSegment(stripBashTool(cmd)));
  const knownFailure = exitCode != null && exitCode !== 0 && !(exitCode === 1 && EXIT_ONE_IS_FINDINGS.test(unwrapRunner(effectiveCmd) ?? effectiveCmd));
  const resolver = withUserFilters(requestResolver ?? activeResolver ?? defaultResolver);
  let chosen: LoadedFilter | null = null;
  for (const candidate of routingCandidates(cmd)) {
    chosen = await resolver(candidate, allowedSlugs);
    if (chosen) break;
  }
  if (chosen && SAME_RULE_ONLY.has(chosen.slug)) {
    const stages = outputStages(stripBashTool(cmd));
    const rules = await Promise.all(stages.map((stage) => resolver(stage, allowedSlugs)));
    if (rules.some((rule) => rule?.slug !== chosen?.slug)) {
      chosen = await resolver(stages.every((stage) => /^jj(?:\s|$)/.test(stage)) ? "jj" : `bash-tool: ${stripBashTool(cmd)}`, allowedSlugs);
    }
  }
  if (chosen?.slug === "git-diff" && /^git\s+show\s/.test(effectiveCmd) && !GIT_OBJECT_RE.test(stripAnsi(output))) {
    chosen = await resolver("git show HEAD:file", allowedSlugs) ?? chosen;
  }
  if (!chosen && rawBytes >= FALLBACK_MIN_BYTES && !TOOL_SYNTHETIC_RE.test(cmd)) {
    chosen = await resolver(`bash-tool: ${cmd}`, allowedSlugs);
  }
  const producer = producingSegment(stripBashTool(cmd));
  const gitHistory = chosen?.slug === "git-log" && producer != null && /^git\s+log(?:\s|$)/.test(normalizeHead(producer));
  const suspectedFailure = exitCode == null && (gitHistory
    ? /^(?:fatal|error):/im.test(stripAnsi(output))
    : looksLikeFailure(output));
  const targetedRead = chosen?.transform === "smart-read" && rawBytes <= 2_048 &&
    (output.endsWith("\n") ? output.slice(0, -1) : output).split("\n").length <= 60;
  const explicitSlice = rawBytes <= 16_384 && producer != null &&
    /^(?:head|tail)(?:\s|$)|^sed\s+(?:(?:-[Eru]+|--(?:regexp-extended|unbuffered|sandbox))\s+)*(?:-[Enruse]*n[Enruse]*(?:\s|$)|--(?:quiet|silent)(?:\s|$))/.test(normalizeHead(producer));
  const completeLightRead = rawBytes <= 16_384 &&
    // A cut file read costs a `tkr restore` turn, which outweighs the bytes saved under 16 KB.
    (pipelineOpts.verbosity ?? "normal") !== "minimal" && pipelineOpts.smartCode !== true &&
    (chosen?.transform === "smart-read" || (chosen != null && readsFilesOnly(cmd)));
  const editableRead = chosen?.slug === "read-tool" && rawBytes < READ_FOLD_MIN_BYTES;
  // Instructions, specs and notes are read to be followed: cutting their end drops rules the agent needs.
  // Up to 192 KB: instruction files fit, a multi-megabyte text dump still gets shortened.
  const documentRead = rawBytes <= 192 * 1024 && readsDocument(cmd, producer, chosen?.slug === "read-tool");
  const textRead = chosen?.slug === "read-tool" && rawBytes <= 192 * 1024 && PLAIN_TEXT_FILE_RE.test(cmd.trim());
  const shortShellRead = pipelineOpts.smartCode !== true && !chosen?.slug.startsWith("user/") && isShortShellRead(cmd, rawBytes);
  if (documentRead || (!yolo && (textRead || shortShellRead || completeLightRead || editableRead || explicitSlice || (targetedRead && pipelineOpts.smartCode !== true)))) {
    return { output, filterId: chosen?.slug ?? null, rawBytes, filteredBytes: rawBytes, debugBypass: knownFailure || suspectedFailure, droppedTail: null };
  }
  if (!yolo && chosen && !chosen.preserve_exact && (knownFailure || suspectedFailure) && TEST_COMMAND_RE.test(effectiveCmd)) {
    const summary = summarizeTestFailures(output, pipelineOpts.verbosity ?? "normal");
    const summaryBytes = summary === null ? rawBytes : Buffer.byteLength(summary, "utf8");
    if (summary !== null && summaryBytes < rawBytes) {
      return { output: summary, filterId: chosen.slug, rawBytes, filteredBytes: summaryBytes, debugBypass: true, droppedTail: output, failureSummary: true };
    }
  }
  if (!chosen || ((knownFailure || suspectedFailure) && chosen.preserve_exact && !yolo)) {
    return { output, filterId: null, rawBytes, filteredBytes: rawBytes, debugBypass: knownFailure || suspectedFailure, ...(yolo ? { droppedTail: null } : {}) };
  }
  const finalize = (result: RunResult): RunResult => {
    if (!yolo) return result.output !== output && !result.droppedTail ? { ...result, droppedTail: output } : result;
    const baseline = result.filteredBytes > rawBytes || (rawBytes > 0 && result.output.length === 0) ? output : result.output;
    const compact = !result.debugBypass && !chosen?.preserve_exact
      ? compactStructuredOutput(baseline, "minimal", result.filterId ?? "")
      : baseline;
    const compactExcerpt = yoloExcerpt(compact);
    let excerpt = compactExcerpt === compact ? compact : yoloExcerpt(baseline);
    const tailAt = excerpt.indexOf("\n[YOLO: omitted]\n");
    if (result.filterId === "read-tool" && tailAt >= 0) excerpt = `${excerpt.slice(0, tailAt)}\n[YOLO: omitted]`;
    return { ...result, output: excerpt, filteredBytes: Buffer.byteLength(excerpt, "utf8"), droppedTail: null };
  };
  if (chosen.slug === "tsc" && !knownFailure && !suspectedFailure && !requestsTscListing(cmd)) {
    const collapsed = collapseTscFileList(output);
    if (collapsed !== null) {
      return finalize({ output: collapsed, filterId: chosen.slug, rawBytes, filteredBytes: Buffer.byteLength(collapsed, "utf8"), debugBypass: false, droppedTail: null });
    }
  }
  if (knownFailure || suspectedFailure) {
    let filtered = yolo
      ? applyFilter(output, {
        ...chosen,
        keep_failures: true,
        transform: undefined,
        max_lines: undefined,
        truncate_lines_at: undefined,
        on_empty: undefined
      }, { verbosity: "minimal", smartCode: false })
      : chosen.strip_on_failure && !chosen.preserve_exact
        ? failureStripped(output, chosen, pipelineOpts.verbosity)
        : chosen.strip_ansi && !chosen.preserve_exact ? stripAnsi(output) : output;
    if (!yolo && chosen.transform && chosen.transform_on_failure && !chosen.preserve_exact) {
      filtered = runLineTransform(chosen.transform, filtered.split("\n"), cmd).join("\n");
    }
    if (!yolo && pipelineOpts.verbosity === "minimal" && chosen.transform !== "smart-read") {
      filtered = compactRepeatedDiagnostics(filtered);
    }
    if (!yolo && chosen.slug === "pytest" && (pipelineOpts.verbosity === "compact" || pipelineOpts.verbosity === "minimal") &&
      /^={3,} test session starts ={3,}\r?$/m.test(filtered) && /^={3,} FAILURES ={3,}\r?$/m.test(filtered)) {
      filtered = filtered.replace(/^([=_])\1{2,} (.+?) \1{3,}(\r?)$/gm, "$2$3");
    }
    const condensed = !yolo && !chosen.preserve_exact && rawBytes >= FAILURE_NOISE_MIN_BYTES
      ? condenseLogNoise(filtered.split("\n")).join("\n")
      : filtered;
    const noiseDropped = condensed.length < filtered.length;
    return finalize({
      output: condensed,
      filterId: chosen.slug,
      rawBytes,
      filteredBytes: Buffer.byteLength(condensed, "utf8"),
      debugBypass: true,
      ...(noiseDropped ? { droppedTail: output } : {})
    });
  }
  if (!yolo && !chosen.preserve_exact && rawBytes <= JSON_WHOLE_MAX_RAW && isJsonDocument(output)) {
    const json = compactStructuredOutput(output, pipelineOpts.verbosity, chosen.slug);
    const jsonBytes = Buffer.byteLength(json, "utf8");
    if (jsonBytes <= JSON_KEEP_MAX) {
      return finalize({ output: json, filterId: chosen.slug, rawBytes, filteredBytes: jsonBytes, debugBypass: false, droppedTail: null });
    }
  }
  const filterOpts: PipelineOpts = { ...pipelineOpts, cmd, exitCode, minCutChars: chosen.slug.startsWith(USER_FILTER_PREFIX) ? 0 : CUT_MIN_CHARS };
  const { text, droppedTail } = applyFilterWithTail(output, chosen, yolo
    ? { ...filterOpts, verbosity: "minimal", ...(chosen.transform === "smart-read" ? { smartCode: true } : {}) }
    : filterOpts);
  const filtered = !yolo && !chosen.preserve_exact
    ? compactStructuredOutput(text, pipelineOpts.verbosity, chosen.slug)
    : text;
  // on_empty placeholder ends with a newline so later output does not glue onto it
  const terminated = chosen.on_empty && filtered === chosen.on_empty && !filtered.endsWith("\n") ? `${filtered}\n` : filtered;
  const filteredBytes = Buffer.byteLength(terminated, "utf8");
  const lostEverything = terminated.trim().length === 0 && output.trim().length > 0 &&
    ((exitCode != null && exitCode !== 0) || suppressesOnEmpty(cmd));
  if (output.trim().length > 0 && (filteredBytes >= rawBytes || lostEverything)) {
    return finalize({ output, filterId: chosen.slug, rawBytes, filteredBytes: rawBytes, debugBypass: false, droppedTail: null });
  }
  return finalize({
    output: terminated,
    filterId: chosen.slug,
    rawBytes,
    filteredBytes,
    debugBypass: false,
    droppedTail
  });
}

export { loadFilters, selectFilter, applyFilter, applyFilterWithTail, looksLikeFailure };
export type { LoadedFilter, PipelineOpts };
