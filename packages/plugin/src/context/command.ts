import { claudeConfigDir } from "../claude-config-dir";
import { oneLine } from "../one-line";
import { applyPlan, loadSettings, previewPlan, readText, undoPlans } from "./apply";
import { millionOff } from "./actions/context";
import { offers } from "./offers";
import { renderReport } from "./report";
import { scanContext } from "./scan";

export type ContextIO = {
  env: NodeJS.ProcessEnv;
  home: string;
  cwd: string;
  now: number;
  out: (text: string) => void;
  err: (text: string) => void;
  confirm?: () => Promise<boolean>;
  onProgress?: (bytes: number) => void;
};

const USAGE = "Usage: tkr context [--days <n>] | tkr context --apply [<name>] [--yes] [--days <n>] | tkr context --undo [<name>] [--all]\n";

type Args = { days: number; apply: boolean; undo: boolean; yes: boolean; all: boolean; name?: string };

function parseArgs(argv: string[]): Args | null {
  const args: Args = { days: 14, apply: false, undo: false, yes: false, all: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === "--days") {
      args.days = Number(argv[++i]);
      if (!Number.isInteger(args.days) || args.days < 1) return null;
    } else if (flag === "--apply") args.apply = true;
    else if (flag === "--undo") args.undo = true;
    else if (flag === "--all") args.all = true;
    else if (flag === "--yes" || flag === "-y") args.yes = true;
    else if (!flag.startsWith("-") && (args.apply || args.undo) && !args.name) args.name = flag;
    else return null;
  }
  return (args.apply && args.undo) || (args.all && !args.undo) ? null : args;
}

export async function runContext(argv: string[], io: ContextIO): Promise<number> {
  const args = parseArgs(argv);
  if (!args) {
    io.err(USAGE);
    return 1;
  }
  const configDir = claudeConfigDir(io.env, io.home);
  if (args.undo) {
    const { userFile, localFile } = await loadSettings(configDir, io.cwd, io.home, io.env);
    const result = await undoPlans(args.name, args.all ? undefined : [userFile, localFile]);
    io.out(`${result.lines.map(oneLine).join("\n")}\n`);
    return result.ok ? 0 : 1;
  }
  const started = Date.now();
  const scan = await scanContext({ configDir, sinceMs: io.now - args.days * 86_400_000, ...(io.onProgress ? { onProgress: io.onProgress } : {}) });
  const seconds = (Date.now() - started) / 1000;
  if (!scan.sources.length) {
    io.out(`No Claude Code session in the last ${args.days} days under ${configDir}.\n`);
    return args.apply && args.name ? 1 : 0;
  }
  const settings = await loadSettings(configDir, io.cwd, io.home, io.env);
  const observed = Math.max(0, Math.floor((io.now - scan.since) / 86_400_000));
  const available = offers({ scan, settings, days: args.days, observed });
  if (!args.apply) {
    io.out(renderReport(scan, { days: args.days, observed, settings: available, seconds, millionOff: millionOff(settings) }));
    return 0;
  }
  if (!args.name) {
    for (const offer of available) io.out(`${oneLine(`${offer.id.padEnd(20)} ${offer.plan ? `available: ${offer.title}` : `not offered: ${offer.reason}`}`)}\n`);
    return 0;
  }
  const offer = available.find((o) => o.id === args.name);
  if (!offer) {
    io.err(`Unknown setting "${args.name}". Settings: ${available.map((o) => o.id).join(", ")}\n${USAGE}`);
    return 1;
  }
  if (!offer.plan) {
    io.out(`${oneLine(`Not offered: ${offer.reason}. Nothing changed.`)}\n`);
    return 1;
  }
  const expected = await readText(offer.plan.file);
  io.out(previewPlan(offer.plan));
  if (!args.yes) {
    if (!io.confirm) {
      io.out(`Nothing changed. Apply with: tkr context --apply ${offer.id} --yes\n`);
      return 1;
    }
    if (!(await io.confirm())) {
      io.out("Nothing changed.\n");
      return 0;
    }
  }
  const failure = await applyPlan(offer.plan, expected);
  if (failure) {
    io.err(`${failure}\n`);
    return 1;
  }
  io.out(`Applied. Undo with: tkr context --undo ${offer.id}\n`);
  return 0;
}
