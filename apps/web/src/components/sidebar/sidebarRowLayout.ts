import {
  resolveSidebarRowLayout,
  type SidebarRowToken,
  type StoredSidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";
import type { SidebarRowDensity } from "@t3tools/contracts/settings";

export * from "@t3tools/client-runtime/thread-row-layout";

const SHARED_TEXT_CLASS_NAME = "min-w-0 max-w-max basis-0 grow-[100]";

const DENSITY_LAYOUTS = {
  compact: {
    top: ["projectIcon", "title", "time"],
    middle: [],
    bottom: [
      "projectName",
      "environment",
      "terminals",
      "subagents",
      "pullRequest",
      "issues",
      "agents",
    ],
    hidden: ["branch"],
  },
  "single-line": {
    top: ["projectIcon", "title", "terminals", "pullRequest", "time"],
    middle: [],
    bottom: [],
    hidden: ["projectName", "environment", "branch", "issues", "agents", "subagents"],
  },
};

export function resolveSidebarRowLayoutForDensity(
  stored: StoredSidebarRowLayout,
  density: SidebarRowDensity,
) {
  return Object.keys(stored).length !== 0 || density === "standard"
    ? resolveSidebarRowLayout(stored)
    : resolveSidebarRowLayout(DENSITY_LAYOUTS[density]);
}

/**
 * Text items split a crowded line evenly and give back what they don't need, so a short branch
 * keeps its full width beside a long project name. Spacers get only what the text leaves over.
 */
export function sidebarRowItemFlexClassName(token: SidebarRowToken, titleStretches: boolean) {
  switch (token.id) {
    case "spacer":
      return "min-w-0 flex-1";
    case "title":
      // A crowded line still leaves the title a few characters.
      return titleStretches
        ? "min-w-12 basis-0 grow-[100]"
        : "min-w-12 max-w-max basis-0 grow-[100]";
    case "projectName":
      return SHARED_TEXT_CLASS_NAME;
    case "branch":
    case "environment":
      return token.form === "compact" ? "shrink-0" : SHARED_TEXT_CLASS_NAME;
    default:
      return "shrink-0";
  }
}
