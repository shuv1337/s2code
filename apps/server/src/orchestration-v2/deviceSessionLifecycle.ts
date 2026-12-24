import type { DeviceSession } from "@t3tools/contracts/device";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

/** A panel opened after the thread was put away belongs to the new visit. */
export function lifecycleReleasesSession(
  shell: OrchestrationV2ThreadShell | null,
  session: DeviceSession,
  eventAt?: DateTime.Utc,
) {
  if (!shell || shell.deletedAt !== null) return true;
  if (!shell.archivedAt && shell.settledOverride !== "settled") return false;
  const opened = Date.parse(session.openedAt);
  return [
    eventAt,
    shell.archivedAt,
    shell.settledOverride === "settled" ? shell.settledAt : null,
  ].some((fence) => fence != null && opened <= DateTime.toEpochMillis(fence));
}
