import type { SteeringDecision } from '@noetic-tools/types';
import { SteeringAction } from '@noetic-tools/types';

/** One decision for several: the first denial, else every guide joined, else allow. */
export function mostRestrictive(decisions: SteeringDecision[]): SteeringDecision {
  const guidances: string[] = [];

  let hasGuide = false;
  for (const d of decisions) {
    if (d.action === SteeringAction.Deny) {
      return d;
    }
    if (d.action === SteeringAction.Guide) {
      hasGuide = true;
      // Collect every non-empty guidance — a guidance-less Guide must never
      // overwrite/drop guidance carried by another Guide.
      if (d.guidance) {
        guidances.push(d.guidance);
      }
    }
  }

  if (!hasGuide) {
    return {
      action: SteeringAction.Allow,
    };
  }
  return {
    action: SteeringAction.Guide,
    guidance: guidances.length > 0 ? guidances.join('\n') : undefined,
  };
}
