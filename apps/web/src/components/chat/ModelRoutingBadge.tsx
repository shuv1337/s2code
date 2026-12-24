import type { ModelRouting } from "@t3tools/contracts/modelAliases";
import { formatModelSlugName } from "@t3tools/shared/model";
import { useGT } from "gt-react";

import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function ModelRoutingBadge({
  routing,
  model,
}: {
  routing: ModelRouting | null | undefined;
  model: string | undefined;
}) {
  const gt = useGT();
  if (!routing || model === undefined) return null;
  const label = formatModelSlugName(model);
  return (
    <div className="flex px-3 pt-1.5">
      <SharedTooltipTrigger
        render={<Badge variant="secondary" size="sm" tabIndex={0} />}
        label={routing.rationale}
      >
        <span className="max-w-56 truncate">
          {routing.alias === null
            ? gt`Routed to ${{ model: label }}`
            : gt`${{ alias: routing.alias }} → ${{ model: label }}`}
        </span>
      </SharedTooltipTrigger>
    </div>
  );
}
