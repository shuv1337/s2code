import * as Atom from "effect/reactivity/Atom";

const EMPTY_ACTIVITY_TOGGLES: Readonly<Record<string, boolean>> = {};

/** Per-thread "Show full activity" raw trace toggles for active lead threads. */
export const leadShowFullActivityMapAtom = Atom.make<Readonly<Record<string, boolean>>>(
  EMPTY_ACTIVITY_TOGGLES,
).pipe(Atom.keepAlive, Atom.withLabel("web-lead-show-full-activity-map"));

const FALSE_ATOM = Atom.make(false);

const leadShowFullActivityFamily = Atom.family((threadKey: string) =>
  Atom.make((get) => get(leadShowFullActivityMapAtom)[threadKey] === true).pipe(
    Atom.withLabel(`web-lead-show-full-activity:${threadKey}`),
  ),
);

export function leadShowFullActivityAtom(threadKey: string | null): Atom.Atom<boolean> {
  return threadKey === null ? FALSE_ATOM : leadShowFullActivityFamily(threadKey);
}

export function withLeadFullActivityToggled(
  current: Readonly<Record<string, boolean>>,
  threadKey: string,
): Readonly<Record<string, boolean>> {
  const next = current[threadKey] !== true;
  return { ...current, [threadKey]: next };
}
