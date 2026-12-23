import type { Offer } from "../apply";
import { largestMain, millionOff, native1M, smallModels, tooOld, type ActionContext } from "./context";

export const IDLE_TOKENS = 130_000;
export const COMPACT_WINDOW = 250_000;
const COMPACTS_AT = 217_000;

export function idleOffer({ scan, settings }: ActionContext): Offer {
  const offer = { id: "idle-compaction", title: "Compact an idle conversation earlier, before its cache expires" };
  const no = (reason: string): Offer => ({ ...offer, reason });
  if (settings.env("CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS") !== undefined) return no("you already set the idle threshold");
  if (settings.get("idleCompaction") === false || settings.get("autoCompactEnabled") === false || settings.env("DISABLE_AUTO_COMPACT")) return no("idle or automatic compaction is turned off");
  if (!scan.mainCache1h) return no("no 1-hour prompt cache seen in your main conversations, so idle compaction does not run");
  const old = tooOld(scan, "2.1.290");
  if (old) return no(old);
  if (largestMain(scan) < IDLE_TOKENS) return no("no main conversation reached 130k tokens");
  return {
    ...offer,
    plan: {
      ...offer,
      file: settings.userFile,
      changes: [{ path: ["env", "CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS"], value: String(IDLE_TOKENS) }],
      detail: ["Applies in the terminal, VS Code and the desktop app, after about an hour idle with the computer awake. Default threshold: 200000."],
      tradeoff: "coming back to such a conversation you work from a summary, with less detail, including for sessions you never resume."
    }
  };
}

export function windowOffer({ scan, settings }: ActionContext): Offer {
  const offer = { id: "auto-compact-window", title: "Compact automatically around 217k tokens instead of the default" };
  const no = (reason: string): Offer => ({ ...offer, reason });
  const perModel = settings.layers.some((l) => Object.values((l.modelSettings ?? {}) as Record<string, { autoCompactWindow?: unknown }>).some((m) => m?.autoCompactWindow !== undefined));
  if (settings.env("CLAUDE_CODE_AUTO_COMPACT_WINDOW") !== undefined || settings.env("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE") !== undefined || settings.get("autoCompactWindow") !== undefined || perModel)
    return no("you already chose when to compact");
  if (settings.get("autoCompactEnabled") === false || settings.env("DISABLE_AUTO_COMPACT")) return no("automatic compaction is turned off");
  if (millionOff(settings)) return no("the 1M window is turned off, sessions already compact at 200k");
  const large = [...scan.models].filter(([name, m]) => m.mainRequests && (native1M(name) || m.mainMaxContext > 200_000)).map(([name]) => name);
  if (!large.length) return no("no 1M-window model seen in your main conversations");
  const old = tooOld(scan, "2.1.334");
  if (old) return no(old);
  if (largestMain(scan) < COMPACTS_AT) return no("no main conversation reached 217k tokens");
  const small = smallModels(scan, settings);
  return {
    ...offer,
    plan: {
      ...offer,
      file: settings.userFile,
      changes: [{ path: ["autoCompactWindow"], value: COMPACT_WINDOW }],
      detail: [`1M models seen: ${large.join(", ")}. Their default compacts near 400k.${small.length ? ` 200k models (${small.join(", ")}) are not affected.` : ""}`],
      tradeoff: "compaction happens about 1.7 to 2 times as often, and each summary loses detail."
    }
  };
}
