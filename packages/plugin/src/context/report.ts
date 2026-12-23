import { oneLine } from "../one-line";
import type { Offer } from "./apply";
import { native1M } from "./actions/context";
import { MIN_DAYS } from "./offers";
import type { Entry, Kind, ScanResult } from "./scan";

export type ReportOptions = { days: number; observed: number; settings: Offer[]; seconds: number; millionOff?: boolean };

const LABELS: Record<Kind, string> = {
  instructions: "Instruction files (CLAUDE.md, rules, AGENTS.md)",
  skill_listing: "Skill list",
  invoked_skills: "Skills re-attached after compaction",
  agent_listing_delta: "Agent list",
  mcp_instructions_delta: "MCP server instructions",
  deferred_tools_delta: "Deferred tool names"
};

export function renderReport(scan: ScanResult, opts: ReportOptions): string {
  const total = scan.totalCost || 1;
  const size = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} M` : `${(n / 1e3).toFixed(1)} k`);
  const share = (n: number): string => `${((100 * n) / total).toFixed(1)}%`;
  const row = (name: string, cost: number, extra = ""): string => `  ${size(cost).padStart(9)} ${share(cost).padStart(6)}  ${name}${extra}`;
  const top = <T>(entries: Iterable<[string, T]>, cost: (v: T) => number, max: number): [string, T][] => [...entries].filter(([, v]) => cost(v) > 0).sort((a, b) => cost(b[1]) - cost(a[1])).slice(0, max);
  const lines = [
    `Claude Code context, last ${opts.days} days${opts.observed < opts.days ? ` (history starts ${opts.observed} day${opts.observed === 1 ? "" : "s"} ago)` : ""}: ${scan.sessions} sessions, ${scan.files} files, ${(scan.bytes / 1e9).toFixed(2)} GB read in ${opts.seconds.toFixed(1)} s`,
    `Total cost: ${size(scan.totalCost)} in input-token units (cache write 2 for the 1-hour cache, 1.25 for the 5-minute one; re-read 0.1; output 5). Piece sizes are estimated at 2.8 characters per token.`,
    "",
    "Injected into context, by cost"
  ];
  for (const [kind, k] of top(Object.entries(scan.kinds), (v) => v!.cost, 10)) lines.push(row(LABELS[kind as Kind], k!.cost));
  const own = ["instructions", "skill_listing", "invoked_skills"].map((k) => scan.kinds[k as Kind]);
  const cost = own.reduce((n, k) => n + (k?.cost ?? 0), 0);
  const again = own.reduce((n, k) => n + (k?.reinjected ?? 0), 0);
  lines.push("", `CLAUDE.md and skills together: ${size(cost)} (${share(cost)}), of which re-injected after compaction: ${size(again)} (${share(again)}).`);

  lines.push("", "Instruction files");
  for (const [name, e] of top(scan.instructionFiles, (v) => v.cost, 10)) lines.push(row(name, e.cost));

  lines.push("", "Skills (list + re-attached), with uses in the window");
  for (const [name, e] of top(scan.skills, (v) => v.cost + v.invokedCost, 12)) lines.push(row(name, e.cost + e.invokedCost, `  (${e.calls} uses)`));

  const plugins = new Map<string, number>();
  const plugin = (name: string, value: number): void => {
    const key = name.includes(":") ? name.slice(0, name.indexOf(":")) : "(no plugin)";
    plugins.set(key, (plugins.get(key) ?? 0) + value);
  };
  for (const [name, e] of scan.skills) plugin(name, e.cost + e.invokedCost);
  for (const [name, e] of scan.agents) plugin(name, e.cost);
  lines.push("", "By plugin (skills and agents)");
  for (const [name, value] of top(plugins, (v) => v, 8)) lines.push(row(name, value));

  const used = (e: Entry): string => `  (${e.calls} calls)`;
  lines.push("", "Agents, with launches in the window");
  for (const [name, e] of top(scan.agents, (v) => v.cost, 8)) lines.push(row(name, e.cost, used(e)));
  const unused = top(scan.agents, (v) => v.cost, scan.agents.size).filter(([, e]) => !e.calls);
  if (unused.length && opts.observed >= MIN_DAYS) lines.push(`  Advice: ${unused.length} listed agents were never launched (${unused.slice(0, 8).map(([n]) => n).join(", ")}). "Agent(name)" in permissions.deny removes one; check first that no skill calls it by name.`);

  lines.push("", "MCP servers and connectors, with tool calls in the window");
  for (const [name, e] of top(scan.servers, (v) => v.cost, 8)) lines.push(row(scan.serverNames.get(name) ?? name, e.cost, used(e)));

  lines.push("", "Models");
  for (const [name, m] of top(scan.models, (v) => v.requests, 8)) lines.push(`  ${name}: ${m.requests} requests, ${!opts.millionOff && (native1M(name) || m.maxContext > 200_000) ? "1M" : "200k"} window, largest context ${size(m.maxContext)}`);

  if (opts.settings.length) {
    lines.push("", "Settings (preview, then confirm with: tkr context --apply <name>; revert with: tkr context --undo)");
    for (const offer of opts.settings) lines.push(`  ${offer.id.padEnd(20)} ${offer.plan ? `available: ${offer.title}` : `not offered: ${offer.reason}`}`);
  }
  return `${lines.map(oneLine).join("\n")}\n`;
}
