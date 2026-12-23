import type { Offer } from "./apply";
import { depthOffer } from "./actions/agents";
import { idleOffer, windowOffer } from "./actions/compaction";
import { artifactsOffer, connectorsOffer } from "./actions/connectors";
import type { ActionContext } from "./actions/context";
import { skillsOffer } from "./actions/skills";

export const MIN_DAYS = 14;

function judged({ plan, ...offer }: Offer, days: number, observed: number): Offer {
  if (!plan) return offer;
  if (observed < MIN_DAYS) return { ...offer, reason: `judging what you never use needs at least ${MIN_DAYS} days of history (${days < MIN_DAYS ? `--days ${MIN_DAYS}` : `seen: ${observed}`})` };
  return { ...offer, plan: { ...plan, detail: [`Judged on the last ${observed} days of history.`, ...plan.detail] } };
}

export function offers(context: ActionContext): Offer[] {
  const { days, observed } = context;
  return [
    judged(skillsOffer(context), days, observed),
    judged(depthOffer(context), days, observed),
    idleOffer(context),
    judged(connectorsOffer(context), days, observed),
    judged(artifactsOffer(context), days, observed),
    windowOffer(context)
  ];
}
