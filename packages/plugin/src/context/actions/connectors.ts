import type { Offer } from "../apply";
import { projectSources, tooOld, type ActionContext } from "./context";

const ARTIFACTS = "claude-artifacts";

export function artifactsOffer({ scan, settings }: ActionContext): Offer {
  const offer = { id: "artifacts", title: "Turn Artifacts off for this project" };
  const no = (reason: string): Offer => ({ ...offer, reason });
  if (!settings.localFile) return no("run it from a project folder, not from your home folder");
  if (settings.get("enableArtifact") === false || settings.get("disableArtifact") === true || settings.env("CLAUDE_CODE_DISABLE_ARTIFACT")) return no("already off");
  const here = projectSources(scan, settings.roots);
  if (!here.length) return no("no session of this project in the window");
  const calls = here.reduce((n, s) => n + (s.calls.get(ARTIFACTS) ?? 0), 0);
  if (calls) return no(`used here ${calls} time(s)`);
  if (!here.some((s) => s.delivered.has(ARTIFACTS))) return no("Artifacts were not delivered to this project");
  const old = tooOld(scan, "2.1.242");
  if (old) return no(old);
  return {
    ...offer,
    plan: {
      ...offer,
      file: settings.localFile,
      changes: [{ path: ["enableArtifact"], value: false }],
      detail: ["Removes the Artifact tool here (documented). Whether the claude-artifacts server instructions go away too is not verified, so no saving is promised for them."],
      tradeoff: "no shareable page can be published from this project until you undo."
    }
  };
}

export function connectorsOffer({ scan, settings }: ActionContext): Offer {
  const offer = { id: "connectors", title: "Block claude.ai connectors you never call" };
  const denied = new Set(settings.layers.flatMap((l) => (Array.isArray(l.deniedMcpServers) ? l.deniedMcpServers : [])).map((e) => (e as { serverName?: unknown }).serverName));
  if (settings.get("disableClaudeAiConnectors") === true) return { ...offer, reason: "claude.ai connectors are already off" };
  const names = [...scan.serverNames]
    .filter(([key, name]) => name.startsWith("claude.ai ") && !scan.servers.get(key)?.calls && !denied.has(name))
    .map(([, name]) => name)
    .sort();
  if (!names.length) return { ...offer, reason: "every claude.ai connector seen in this window was used or is already blocked" };
  return {
    ...offer,
    plan: {
      ...offer,
      file: settings.userFile,
      changes: names.map((serverName) => ({ path: ["deniedMcpServers"], value: { serverName }, append: true })),
      detail: [
        `Never called in any project in this window: ${names.join(", ")}`,
        "Applies to connectors Claude Code fetches itself, not to those the desktop app or a cloud session hands over. For one project only, use /mcp there instead."
      ],
      tradeoff: "these tools disappear from every project until you undo (the Claude Docs connector also writes Docs and Sheets)."
    }
  };
}
