import type { Offer } from "../apply";
import { projectSources, tooOld, type ActionContext } from "./context";

export function depthOffer({ scan, settings }: ActionContext): Offer {
  const offer = { id: "subagent-depth", title: "Stop subagents of this project from launching their own agents" };
  const no = (reason: string): Offer => ({ ...offer, reason });
  if (!settings.localFile) return no("run it from a project folder, not from your home folder");
  if (settings.env("CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH") !== undefined) return no("you already set a subagent depth");
  const subagents = projectSources(scan, settings.roots).filter((s) => s.sub);
  if (!subagents.length) return no("no subagent of this project in the window");
  const nested = subagents.reduce((n, s) => n + s.agentLaunches, 0);
  if (nested) return no(`${nested} nested launch(es) seen in this project's subagents, which would stop working`);
  const old = tooOld(scan, "2.1.217");
  if (old) return no(old);
  return {
    ...offer,
    plan: {
      ...offer,
      file: settings.localFile,
      changes: [{ path: ["env", "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH"], value: "1" }],
      detail: [`${subagents.length} subagent run(s) here, none launched an agent. Subagents no longer receive the Agent tool or the agent list.`],
      tradeoff: "a skill that fans out reviewers from inside a subagent will do that work alone."
    }
  };
}
