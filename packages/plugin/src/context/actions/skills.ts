import { isJsonObject } from "../../hook-config";
import type { Change, Offer } from "../apply";
import { smallModels, type ActionContext } from "./context";

export const SKILL_BUDGET = 20_000;

const BUNDLED = ["claude-api", "code-review", "dataviz", "fewer-permission-prompts", "init", "keybindings-help", "loop", "plugin-authoring", "run", "security-review", "simplify", "update-config", "workflow-authoring"];

function cited(text: string, name: string): boolean {
  return new RegExp(`(^|[\\s\`"'/(])${name}($|[\\s\`"'),.:;])`, "m").test(text);
}

export function skillsOffer({ scan, settings }: ActionContext): Offer {
  const offer = { id: "skills", title: "Shorten the skill list sent to the model" };
  const listing = scan.listing;
  if (!listing) return { ...offer, reason: "no skill list seen in this window" };
  const overridden = new Set(settings.layers.flatMap((l) => (isJsonObject(l.skillOverrides) ? Object.keys(l.skillOverrides) : [])));
  const hidden = BUNDLED.filter((name) => listing.names.includes(name) && !overridden.has(name) && !scan.skills.get(name)?.calls && !cited(scan.instructionText, name));
  const extra = (name: string): number => Math.max(0, (scan.skills.get(name)?.chars ?? 0) - name.length - 3);
  const small = smallModels(scan, settings);
  let refused = "";
  if (settings.env("SLASH_COMMAND_TOOL_CHAR_BUDGET") !== undefined || settings.get("skillListingBudgetFraction") !== undefined) refused = "you already set a skill list budget";
  else if (small.length) refused = `200k models are used (${small.join(", ")}): a fixed budget would make their list larger`;
  else if (listing.chars <= SKILL_BUDGET * 1.1) refused = `the list is ${listing.chars} characters, close to or under ${SKILL_BUDGET} already`;
  if (refused && !hidden.length) return { ...offer, reason: `${refused}; no unused built-in skill left to hide` };

  const changes: Change[] = [];
  const detail: string[] = [];
  if (refused) detail.push(`Budget left unchanged: ${refused}.`);
  else {
    changes.push({ path: ["env", "SLASH_COMMAND_TOOL_CHAR_BUDGET"], value: String(SKILL_BUDGET) });
    const ranked = listing.names.filter((n) => !BUNDLED.includes(n)).sort((a, b) => (scan.skills.get(b)?.calls ?? 0) - (scan.skills.get(a)?.calls ?? 0) || a.localeCompare(b));
    const listed = listing.names.filter((name) => !hidden.includes(name));
    let left = SKILL_BUDGET - listed.reduce((n, name) => n + name.length + 3 + (BUNDLED.includes(name) ? extra(name) : 0), 0);
    const lost = ranked.filter((name) => {
      if (extra(name) <= left) {
        left -= extra(name);
        return false;
      }
      return true;
    });
    detail.push(`List today: ${listing.chars} characters, ${listing.entries} skills. Budget: ${SKILL_BUDGET}.`);
    detail.push(`Estimated to lose their description (${lost.length}; names stay listed and /name still works; Claude Code drops the least used first, its exact order is its own): ${lost.join(", ") || "none"}`);
  }
  for (const name of hidden) changes.push({ path: ["skillOverrides", name], value: "user-invocable-only" });
  if (hidden.length) detail.push(`Built-in skills never used here, hidden from the model (you can still type /name): ${hidden.join(", ")}`);
  return { ...offer, plan: { ...offer, file: settings.userFile, changes, detail, tradeoff: "the model is less likely to pick a skill whose description is gone, and cannot start a hidden one." } };
}
