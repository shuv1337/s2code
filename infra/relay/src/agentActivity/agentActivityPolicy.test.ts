import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { makeAggregateState } from "./agentActivityAggregate.ts";
import {
  attentionTransitionRows,
  terminalTransitionRows,
  shouldAlertForActivity,
} from "./agentActivityAlerts.ts";

const state: RelayAgentActivityState = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  projectTitle: "Project",
  threadTitle: "Thread",
  modelTitle: "Model",
  headline: "Working",
  phase: "running",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/threads/env/thread",
};
const preferences = {
  notificationsEnabled: true,
  liveActivitiesEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};
const aggregate = (states: RelayAgentActivityState[]) =>
  makeAggregateState({ activeStates: states, terminalState: null, nowMs: 0 })!;

describe("shared agent activity policy", () => {
  it.each(["waiting_for_approval", "waiting_for_input"] as const)(
    "keeps an older %s ahead of five running rows",
    (phase) => {
      const running = Array.from({ length: 5 }, (_, i) => ({
        ...state,
        threadId: ThreadId.make(`running-${i}`),
      }));
      const waiting = { ...state, phase, updatedAt: "1969-12-31T23:59:00.000Z" };
      const next = aggregate([...running, waiting]);
      expect(next.activities[0]?.threadId).toBe(state.threadId);
      expect(next.activeCount).toBe(6);
      expect(next.activities).toHaveLength(5);
      expect(
        attentionTransitionRows({
          previousAggregate: aggregate(running),
          nextAggregate: next,
          preferences,
          nowMs: 0,
        }),
      ).toMatchObject([{ threadId: state.threadId }]);
    },
  );

  it("allows fresh unobserved completions for events, but not reconciliation or repeats", () => {
    const previousAggregate = aggregate([
      { ...state, threadId: ThreadId.make("old"), phase: "completed" },
    ]);
    const nextAggregate = aggregate([{ ...state, phase: "completed" }]);
    const input = { previousAggregate, nextAggregate, preferences, nowMs: 0 };
    expect(terminalTransitionRows(input)).toEqual([]);
    expect(terminalTransitionRows({ ...input, includeUnobserved: true })).toHaveLength(1);
    expect(
      terminalTransitionRows({
        ...input,
        includeUnobserved: true,
        previousAggregate: nextAggregate,
      }),
    ).toEqual([]);
    expect(terminalTransitionRows({ ...input, includeUnobserved: true, nowMs: 180_000 })).toEqual(
      [],
    );
  });

  it("distinguishes equal thread IDs across environments", () => {
    const waiting = { ...state, phase: "waiting_for_input" as const };
    const other = { ...waiting, environmentId: EnvironmentId.make("other") };
    expect(
      attentionTransitionRows({
        previousAggregate: aggregate([waiting]),
        nextAggregate: aggregate([waiting, other]),
        preferences,
        nowMs: 0,
      }),
    ).toMatchObject([{ environmentId: other.environmentId }]);
  });

  it("checks current permission, event preferences, and freshness together", () => {
    const input = { ...state, phase: "completed" as const, preferences, nowMs: 0 };
    expect(shouldAlertForActivity(input)).toBe(true);
    expect(
      shouldAlertForActivity({
        ...input,
        preferences: { ...preferences, notificationsEnabled: false },
      }),
    ).toBe(false);
    expect(
      shouldAlertForActivity({
        ...input,
        preferences: { ...preferences, notifyOnCompletion: false },
      }),
    ).toBe(false);
    expect(shouldAlertForActivity({ ...input, nowMs: 180_000 })).toBe(false);
  });

  it("excludes direct environments from both relay banners and Live Activity alerts", () => {
    const other = { ...state, environmentId: EnvironmentId.make("other") };
    const routed = {
      ...preferences,
      notificationsEnabled: false,
      iosAlertRouting: { excludedEnvironments: [state.environmentId], notificationsEnabled: true },
    };
    const phase = "waiting_for_input" as const;
    const previousAggregate = aggregate([state, other]);
    const nextAggregate = aggregate([
      { ...state, phase },
      { ...other, phase },
    ]);
    expect(
      attentionTransitionRows({ previousAggregate, nextAggregate, preferences: routed, nowMs: 0 }),
    ).toMatchObject([{ environmentId: other.environmentId }]);
    expect(shouldAlertForActivity({ ...state, phase, preferences: routed, nowMs: 0 })).toBe(false);
    expect(shouldAlertForActivity({ ...other, phase, preferences: routed, nowMs: 0 })).toBe(true);
    expect(nextAggregate.activities).toHaveLength(2);
  });

  it("resumes relay banners and ActivityKit alerts at the owning session's expiry", () => {
    const other = { ...state, environmentId: EnvironmentId.make("other") };
    const routed = {
      ...preferences,
      iosAlertRouting: {
        excludedEnvironments: [],
        excludedUntilByEnvironmentId: {
          [state.environmentId]: "1970-01-01T01:00:00.000Z",
          [other.environmentId]: "1970-01-01T02:00:00.000Z",
        },
        notificationsEnabled: true,
      },
    };
    const phase = "waiting_for_input" as const;
    const nowMs = 3_600_000;
    const atExpiry = { ...state, phase, preferences: routed, nowMs };
    expect(shouldAlertForActivity({ ...atExpiry, nowMs: nowMs - 1 })).toBe(false);
    expect(shouldAlertForActivity(atExpiry)).toBe(true);
    expect(shouldAlertForActivity({ ...atExpiry, environmentId: other.environmentId })).toBe(false);
    expect(
      attentionTransitionRows({
        previousAggregate: aggregate([state, other]),
        nextAggregate: aggregate([
          { ...state, phase },
          { ...other, phase },
        ]),
        preferences: routed,
        nowMs,
      }),
    ).toMatchObject([{ environmentId: state.environmentId }]);
  });
});
