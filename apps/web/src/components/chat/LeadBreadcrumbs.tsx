import { useAtomValue } from "@effect/atom-react";
import {
  leadBreadcrumbFreshnessLabel,
  leadBreadcrumbOpenRef,
  leadBreadcrumbsLabel,
  leadBreadcrumbTitle,
} from "@t3tools/client-runtime/state/lead-presentation";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon, GitForkIcon } from "lucide-react";

import { textDirection } from "~/textDirection";
import { leadBreadcrumbsAtom } from "../../state/threads";
import { Badge } from "../ui/badge";
import { InlineButton } from "../ui/button";

/** The leads above this thread, outermost first; each one this client can reach opens its thread. */
export function LeadBreadcrumbs(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const crumbs = useAtomValue(leadBreadcrumbsAtom(props.threadRef));
  if (crumbs.length === 0) return null;

  return (
    <nav
      data-testid="lead-breadcrumbs"
      aria-label={m(leadBreadcrumbsLabel)}
      className="mb-1 flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 px-2.5 text-xs text-muted-foreground"
    >
      <GitForkIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="shrink-0">{m(leadBreadcrumbsLabel)}</span>
      {crumbs.map((crumb, index) => {
        const title = leadBreadcrumbTitle(crumb, m);
        const freshness = leadBreadcrumbFreshnessLabel(crumb, m);
        const label = (
          <span dir={textDirection(title)} className="max-w-56 truncate">
            {title}
          </span>
        );
        const ref = leadBreadcrumbOpenRef(crumb);
        return (
          <span key={crumb.key} className="flex min-w-0 items-center gap-1">
            {index > 0 ? (
              <ChevronRightIcon aria-hidden className="size-3 shrink-0 rtl:rotate-180" />
            ) : null}
            {ref === null ? (
              label
            ) : (
              <InlineButton
                tone="muted"
                aria-label={gt`Open ${{ title }}`}
                onClick={() => props.onOpenThread(ref.threadId, ref.environmentId)}
              >
                {label}
              </InlineButton>
            )}
            {freshness !== null ? (
              <Badge variant="outline" size="sm">
                {freshness}
              </Badge>
            ) : null}
          </span>
        );
      })}
    </nav>
  );
}
