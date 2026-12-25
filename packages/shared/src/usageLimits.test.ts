import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "vite-plus/test";

import {
  type LimitAccount,
  collectExternalUsageLinks,
  collectLimitNotices,
  collectProviderUsageLimits,
  sameUsageLimitCommandCoverage,
  withUsageLimitsCommands,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  elapsedShare,
  exhaustedUsageWindow,
  paceOf,
  paceRemainingPercent,
  usageLimitDisplayPercent,
  resolveNewThreadModelSelection,
  unshownFailedHubAccounts,
} from "./usageLimits.ts";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import {
  hiddenUsageLimitPoolMembers,
  pickUsageLimitPoolStart,
  pickUsageLimitReplacement,
  poolModelIntersection,
  usageLimitPoolDriver,
  usageLimitPools,
  usageLimitPoolStart,
} from "./usageLimits.ts";

const now = Date.parse("2026-09-03T12:00:00.000Z");

const window = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;

function provider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-03T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("new thread model fallback", () => {
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
  const fallback = { instanceId: ProviderInstanceId.make("claude"), model: "claude-fable-5-1" };
  const limited = provider({
    usageLimits: {
      checkedAt: "2026-09-03T11:00:00.000Z",
      windows: [{ ...window, usedPercent: 100 }],
    },
  });
  const available = provider({
    instanceId: fallback.instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
  });

  const defaults = {
    defaultSelection: selection,
    fallbackSelection: fallback,
    providers: [limited, available],
    now,
  };
  it.each([
    ["exhausted default", {}, fallback],
    ["explicit selection", { explicitSelection: selection }, selection],
    ["expired window", { now: Date.parse("2026-09-04T00:00:00Z") }, selection],
    [
      "environment disabled",
      {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [fallback.instanceId]: { driver: available.driver, enabled: false, config: {} },
          },
        },
      },
      selection,
    ],
  ] as const)("resolves %s", (_name, overrides, expected) => {
    expect(resolveNewThreadModelSelection({ ...defaults, ...overrides }).selection).toEqual(
      expected,
    );
  });
  it.each([
    { enabled: false },
    { auth: { status: "unauthenticated" as const } },
    { usageLimits: limited.usageLimits },
  ])("rejects an unusable fallback: %j", (overrides) => {
    expect(
      resolveNewThreadModelSelection({
        ...defaults,
        providers: [limited, { ...available, ...overrides }],
      }).selection,
    ).toEqual(selection);
  });
  const monthlySpend = {
    id: "monthly_spend",
    kind: "monthly",
    label: "Monthly spend",
    usedPercent: 100,
  } as const;
  const spentSession = { ...window, usedPercent: 100 };
  it.each([
    [
      "with room in its plan windows",
      [
        { ...window, usedPercent: 18 },
        { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 4 },
        monthlySpend,
      ],
      undefined,
      null,
    ],
    [
      "with an exhausted session",
      [monthlySpend, spentSession],
      spentSession,
      spentSession.resetsAt,
    ],
    ["with only a monthly spend cap", [monthlySpend], monthlySpend, null],
  ] as const)("resolves a Claude default %s", (_name, windows, expectedWindow, resetsAt) => {
    const claude = { ...available, usageLimits: { checkedAt: available.checkedAt, windows } };
    const result = resolveNewThreadModelSelection({
      defaultSelection: fallback,
      fallbackSelection: selection,
      providers: [claude, provider({})],
      now,
    });
    expect(result).toEqual(
      expectedWindow
        ? { selection, fallback: { provider: claude, resetsAt } }
        : { selection: fallback, fallback: null },
    );
    expect(exhaustedUsageWindow(claude, now)).toEqual(expectedWindow);
  });
  it("keeps a full allowance usable when it can go over", () => {
    const windows = [{ ...window, usedPercent: 100, overageAllowed: true }];
    expect(
      exhaustedUsageWindow(
        provider({ usageLimits: { checkedAt: limited.checkedAt, windows } }),
        now,
      ),
    ).toBeUndefined();
  });
  it.each([undefined])("treats an unknown reset as exhausted: %s", (resetsAt) => {
    expect(
      exhaustedUsageWindow(
        provider({
          usageLimits: {
            checkedAt: limited.checkedAt,
            windows: [{ ...window, usedPercent: 100, resetsAt }],
          },
        }),
        now,
      ),
    ).toBeDefined();
  });
  it("keeps the Antigravity default available when its Gemini pool has room", () => {
    const gemini = { ...window, id: "gemini-5h", usedPercent: 10 };
    const antigravity = provider({
      driver: ProviderDriverKind.make("antigravity"),
      models: [
        { slug: "claude-opus-5-5", name: "Claude Opus", isCustom: false, capabilities: null },
        {
          slug: "gemini-4-carbon",
          name: "Gemini",
          isCustom: false,
          isDefault: true,
          aliases: [ANTIGRAVITY_DEFAULT_MODEL],
          capabilities: null,
        },
      ],
      usageLimits: {
        checkedAt: limited.checkedAt,
        windows: [gemini, { ...window, id: "3p-5h", usedPercent: 100 }],
      },
    });
    expect(exhaustedUsageWindow(antigravity, now, ANTIGRAVITY_DEFAULT_MODEL)).toBeUndefined();
    expect(exhaustedUsageWindow(antigravity, now, "claude-opus-5-5")?.id).toBe("3p-5h");
  });
  it.each([
    [false, 60, 40, "secondary"],
    [true, 60, 40, undefined],
    // Blocked until the earlier of the weekly refill and the credit cap's reset.
    [true, 60, 100, "secondary"],
    // The plan runs again only once its last spent window refills.
    [false, 100, 40, "secondary"],
  ] as const)(
    "blocks a spent Codex plan (credits %s, session %s, credit cap %s used) on %s",
    (credits, primaryUsed, individualUsed, blockedBy) => {
      const codex = provider({
        usageLimits: {
          checkedAt: limited.checkedAt,
          windows: [
            { ...window, id: "primary", usedPercent: primaryUsed },
            {
              ...window,
              id: "secondary",
              kind: "weekly",
              usedPercent: 100,
              resetsAt: "2026-09-05T00:00:00.000Z",
            },
            {
              ...window,
              id: "individual",
              kind: "monthly",
              usedPercent: individualUsed,
              resetsAt: "2026-09-30T00:00:00.000Z",
            },
          ],
          ...(credits ? { creditsPastPlanLimits: true } : {}),
        },
      });
      expect(exhaustedUsageWindow(codex, now, "gpt-6.2-sol")?.id).toBe(blockedBy);
    },
  );
  it.each([
    ["cursor", ["autoPercentUsed"], "claude-opus-5-5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed"], "composer-2.5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed", "apiPercentUsed"], "composer-2.5", true, undefined, undefined],
    ["codex", ["individual"], "gpt-5.5", true, undefined, undefined],
    ["antigravity", ["3p-5h"], "gemini-4-carbon", false, undefined, undefined],
    ["antigravity", ["3p-5h"], "claude-opus-5-5", true, undefined, undefined],
    ["antigravity", ["3p-5h"], "antigravity-default", false, undefined, undefined],
    ["antigravity", ["gemini-5h"], "antigravity-default", true, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode/big-pickle", false, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode-go/big-pickle", true, undefined, undefined],
    ["opencode", ["budget_model"], "opencode/other", false, ["opencode/limited"], undefined],
    ["opencode", ["budget_model"], "opencode/limited", true, ["opencode/limited"], undefined],
    [
      "opencode",
      ["budget_all"],
      "anthropic/claude",
      false,
      undefined,
      ["opencode", "console-custom"],
    ],
    ["opencode", ["budget_all"], "opencode/model", true, undefined, ["opencode", "console-custom"]],
  ] as const)(
    "matches %s pools %s to %s",
    (driver, ids, model, usesFallback, modelIds, providerIds) => {
      const defaultSelection = { ...selection, model };
      expect(
        resolveNewThreadModelSelection({
          ...defaults,
          defaultSelection,
          providers: [
            provider({
              driver: ProviderDriverKind.make(driver),
              // Antigravity's saved default is an alias of the model the instance advertises.
              models: [
                {
                  slug: "gemini-4-carbon",
                  name: "Gemini 4 Carbon",
                  isCustom: false,
                  aliases: ["antigravity-default"],
                  capabilities: null,
                },
              ],
              usageLimits: {
                checkedAt: limited.checkedAt,
                windows: ids.map((id) => ({
                  ...window,
                  id,
                  usedPercent: 100,
                  ...(modelIds === undefined ? {} : { modelIds }),
                  ...(providerIds === undefined ? {} : { providerIds }),
                })),
              },
            }),
            available,
          ],
        }).selection,
      ).toEqual(usesFallback ? fallback : defaultSelection);
    },
  );
});

describe("usage limit replacement", () => {
  const cursor = ProviderDriverKind.make("cursor");
  const model = "claude-opus-5-5";
  const member = (id: string, usedPercent: number | undefined, overrides = {}) =>
    provider({
      instanceId: ProviderInstanceId.make(id),
      driver: cursor,
      models: [{ slug: model, name: "Opus", isCustom: false, capabilities: null }],
      ...(usedPercent === undefined
        ? {}
        : {
            usageLimits: {
              checkedAt: "2026-09-03T11:00:00.000Z",
              windows: [{ ...window, id: "apiPercentUsed", usedPercent }],
            },
          }),
      ...overrides,
    });
  const cursorUsage = (used: { readonly api: number; readonly auto: number }) => ({
    checkedAt: "2026-09-03T11:00:00.000Z",
    windows: [
      { ...window, id: "apiPercentUsed", usedPercent: used.api },
      { ...window, id: "autoPercentUsed", usedPercent: used.auto },
    ],
  });
  const autoModel = [{ slug: "auto", name: "Auto", isCustom: false, capabilities: null }];
  const pooled = { driver: cursor, enabled: true, config: {}, disableOnUsageLimit: true };
  const settings = (instances: Record<string, object>) => ({
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: Object.fromEntries(
      ["spent", "busy", "idle", "unknown", "solo"].map((id) => [
        id,
        { ...pooled, ...instances[id] },
      ]),
    ) as typeof DEFAULT_SERVER_SETTINGS.providerInstances,
  });
  const codexPool = Object.fromEntries(
    ["spent", "busy", "idle"].map((id) => [id, { driver: ProviderDriverKind.make("codex") }]),
  );
  /** `cap` is the seat's credit-cap use, given only when it has credits. */
  const codexSeat = (id: string, weekly: number, cap?: number) =>
    member(id, undefined, {
      driver: ProviderDriverKind.make("codex"),
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [
          { ...window, id: "secondary", kind: "weekly", usedPercent: weekly },
          { ...window, id: "individual", kind: "monthly", usedPercent: cap ?? 0 },
        ],
        ...(cap === undefined ? {} : { creditsPastPlanLimits: true }),
      },
    });
  const providers = [
    member("spent", 100),
    member("busy", 70),
    member("idle", 10),
    member("unknown", undefined),
  ];
  const pick = (overrides: {
    readonly instances?: Record<string, object>;
    readonly providers?: readonly ServerProvider[];
    readonly model?: string;
  }) =>
    pickUsageLimitReplacement({
      selection: { instanceId: ProviderInstanceId.make("spent"), model: overrides.model ?? model },
      providers: overrides.providers ?? providers,
      settings: settings(overrides.instances ?? {}),
      projectId: null,
      now,
    })?.instanceId ?? null;

  it.each([
    ["the member with the most headroom", {}, "idle"],
    [
      "known usage over unknown",
      { providers: providers.slice(0, 2).concat(providers[3]!) },
      "busy",
    ],
    ["unknown usage as a last resort", { providers: [providers[0]!, providers[3]!] }, "unknown"],
    [
      "nothing when the source is not pooled",
      { instances: { spent: { disableOnUsageLimit: false } } },
      null,
    ],
    [
      "no member that left the pool",
      { instances: { idle: { disableOnUsageLimit: undefined } } },
      "busy",
    ],
    ["no disabled member", { instances: { idle: { enabled: false } } }, "busy"],
    [
      "no member of another driver",
      {
        providers: [
          providers[0]!,
          member("idle", 10, { driver: ProviderDriverKind.make("codex") }),
        ],
      },
      null,
    ],
    [
      "headroom in the windows that serve the model, not the busiest window",
      {
        providers: [
          providers[0]!,
          member("busy", undefined, { usageLimits: cursorUsage({ api: 50, auto: 50 }) }),
          member("idle", undefined, { usageLimits: cursorUsage({ api: 10, auto: 100 }) }),
        ],
      },
      "idle",
    ],
    [
      "headroom in either allowance for an Auto model",
      {
        model: "auto",
        providers: [
          providers[0]!,
          member("busy", undefined, {
            models: autoModel,
            usageLimits: cursorUsage({ api: 50, auto: 50 }),
          }),
          member("idle", undefined, {
            models: autoModel,
            usageLimits: cursorUsage({ api: 100, auto: 10 }),
          }),
        ],
      },
      "idle",
    ],
    [
      "a Codex seat with plan room before one running on credits",
      {
        instances: codexPool,
        providers: [codexSeat("spent", 100), codexSeat("busy", 90), codexSeat("idle", 100, 5)],
      },
      "busy",
    ],
    [
      "the Codex seat with the most credit cap left once every plan is spent",
      {
        instances: codexPool,
        providers: [
          codexSeat("spent", 100),
          codexSeat("busy", 100, 70),
          codexSeat("idle", 100, 30),
        ],
      },
      "idle",
    ],
    [
      "a member whose spent window has since reset",
      {
        providers: [
          providers[0]!,
          member("busy", 50),
          member("idle", undefined, {
            usageLimits: {
              checkedAt: "2026-09-03T11:00:00.000Z",
              windows: [
                {
                  ...window,
                  id: "apiPercentUsed",
                  usedPercent: 90,
                  resetsAt: "2026-09-03T11:30:00.000Z",
                },
              ],
            },
          }),
        ],
      },
      "idle",
    ],
    ["no member without the model", { model: "gpt-6.1-sol" }, null],
    ["no exhausted member", { providers: [providers[0]!, member("busy", 100)] }, null],
    [
      "no failing member",
      { providers: [providers[0]!, member("idle", 10, { status: "error" })] },
      null,
    ],
    [
      "no unauthenticated member",
      { providers: [providers[0]!, member("idle", 10, { auth: { status: "unauthenticated" } })] },
      null,
    ],
  ] as const)("picks %s", (_name, overrides, expected) => {
    expect(pick(overrides)).toBe(expected);
  });

  it.each([
    ["moves a thread start to the member with the most headroom", "busy", "idle"],
    ["keeps a thread start on the selected member when it has the most headroom", "idle", "idle"],
  ] as const)("%s", (_name, selected, expected) => {
    expect(
      pickUsageLimitPoolStart({
        selection: { instanceId: ProviderInstanceId.make(selected), model },
        providers,
        settings: settings({}),
        projectId: null,
        now,
      })?.instanceId,
    ).toBe(expected);
  });

  it("shows each pool once in pickers, preferring a usable active member", () => {
    const candidate = (id: string, pool: ProviderDriverKind | null, eligible = true) => ({
      instanceId: ProviderInstanceId.make(id),
      pool,
      eligible,
    });
    const candidates = [
      candidate("spent", cursor, false),
      candidate("busy", cursor),
      candidate("idle", cursor),
      candidate("codex", null),
    ];
    const hidden = (preferred: string) => [
      ...hiddenUsageLimitPoolMembers(candidates, [ProviderInstanceId.make(preferred)]),
    ];
    expect(hidden("idle")).toEqual(["spent", "busy"]);
    expect(hidden("spent")).toEqual(["spent", "idle"]);
    expect(usageLimitPoolDriver(settings({}), ProviderInstanceId.make("busy"))).toBe(cursor);
    expect(
      usageLimitPoolDriver(
        settings(
          Object.fromEntries(
            ["spent", "busy", "unknown", "solo"].map((id) => [id, { disableOnUsageLimit: false }]),
          ),
        ),
        ProviderInstanceId.make("idle"),
      ),
    ).toBeNull();
  });

  it("intersects pool members' models in the first member's order", () => {
    const models = (...slugs: string[]) => ({
      models: slugs.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
    });
    expect(
      poolModelIntersection([models("a", "b", "c"), models("c", "b"), models("b", "c")]),
    ).toEqual(["b", "c"]);
    expect(poolModelIntersection([models("a"), models()])).toEqual([]);
    expect(poolModelIntersection([])).toEqual([]);
  });

  it.each([
    ["the member with the most headroom", {}, { selection: { instanceId: "idle", model } }],
    [
      "nothing for a model one member lacks",
      { providers: [...providers, member("solo", 0, { models: autoModel })] },
      { reason: "model_not_shared" },
    ],
    [
      "a member that can take it when a disabled member reports no models",
      {
        providers: [
          member("idle", 20),
          member("busy", 50),
          member("unknown", undefined, { enabled: false, models: [] }),
        ],
      },
      { selection: { instanceId: "idle", model } },
    ],
    [
      "nothing for another driver",
      { pool: ProviderDriverKind.make("codex") },
      { reason: "no_pool" },
    ],
    [
      "nothing when every member is spent",
      { providers: [member("spent", 100), member("busy", 100)] },
      { reason: "no_member" },
    ],
  ] as const)("starts a pool request on %s", (_name, overrides, expected) => {
    expect(
      usageLimitPoolStart({
        pool: cursor,
        model,
        providers,
        settings: settings({}),
        projectId: null,
        now,
        ...overrides,
      }),
    ).toMatchObject(expected);
  });

  describe("pool listing", () => {
    const opus = { slug: model, name: "Opus", isCustom: false, capabilities: null };
    const composer = {
      slug: "composer-2.5",
      name: "Composer",
      isCustom: false,
      capabilities: null,
    };
    const busy = member("busy", 70, { models: [opus, composer] });
    const idle = member("idle", 10, { models: [composer, opus] });
    const pools = (
      providers: readonly ServerProvider[],
      eligible?: (provider: ServerProvider) => boolean,
    ) =>
      usageLimitPools({
        settings: settings({ solo: { disableOnUsageLimit: false } }),
        providers,
        projectId: null,
        now,
        ...(eligible === undefined ? {} : { eligible }),
      }).map((pool) => [pool.memberInstanceIds, pool.models]);

    it.each([
      [
        "members of one driver that opted in",
        [busy, idle, member("solo", 0, { models: [opus, composer] }), provider({})],
        [
          [
            ["busy", "idle"],
            [model, "composer-2.5"],
          ],
        ],
      ],
      [
        "no disabled member, even one that reported no models",
        [busy, idle, member("unknown", undefined, { enabled: false, models: [] })],
        [
          [
            ["busy", "idle"],
            [model, "composer-2.5"],
          ],
        ],
      ],
      [
        "an available member that has not reported its models, without narrowing the models",
        [busy, idle, member("unknown", undefined, { models: [] })],
        [
          [
            ["busy", "idle", "unknown"],
            [model, "composer-2.5"],
          ],
        ],
      ],
      [
        "no pool with fewer than two members that can take work",
        [busy, member("idle", 10, { auth: { status: "unauthenticated" } })],
        [],
      ],
    ] as const)("lists %s", (_name, providers, expected) => {
      expect(pools(providers)).toEqual(expected);
    });

    it("lists a member only when the caller's check passes it", () => {
      expect(pools([busy, idle], (provider) => provider.instanceId !== "idle")).toEqual([]);
    });

    it("leaves out a member spent since startup, which reports no models", () => {
      expect(
        usageLimitPools({
          settings: settings({
            spent: { usageLimitDisabled: { at: "2026-09-03T11:00:00.000Z", message: "Spent" } },
          }),
          providers: [busy, idle, member("spent", undefined, { models: [] })],
          projectId: null,
          now,
        }),
      ).toEqual([
        {
          driver: cursor,
          label: "Cursor pool",
          memberInstanceIds: ["busy", "idle"],
          models: [model, "composer-2.5"],
        },
      ]);
    });
  });
});

describe("pace", () => {
  it("shows consumed quota and elapsed pace when used display is selected", () => {
    expect(usageLimitDisplayPercent(80, false)).toBe(80);
    expect(usageLimitDisplayPercent(80, true)).toBe(20);
    expect(usageLimitDisplayPercent(40, true)).toBe(60);
    expect(usageLimitDisplayPercent(100, true)).toBe(0);
    expect(usageLimitDisplayPercent(0, true)).toBe(100);
  });
  it("places the clock three fifths through a five-hour window with two hours left", () => {
    expect(elapsedShare(window, now)).toBeCloseTo(0.6);
    expect(paceRemainingPercent(window, now)).toBe(40);
    expect(paceOf(window, now)).toBe("under");
    expect(paceOf({ ...window, usedPercent: 62 }, now)).toBe("on");
    expect(paceOf({ ...window, usedPercent: 80 }, now)).toBe("ahead");
  });
});

describe("pools", () => {
  const checkedAt = "2026-09-03T11:00:00.000Z";
  const weekly = {
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: 7 * 24 * 60,
    resetsAt: "2026-09-06T12:00:00.000Z",
  } as const;
  const claude = ProviderDriverKind.make("claudeAgent");
  const source = {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy" as const,
    label: "hub",
    checkedAt,
  };
  const laptop = { entry: { target: { label: "Laptop" } } };

  it("merges one account reported natively on two environments and by a hub into one entry", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      displayName: "Claude",
      auth: { status: "authenticated", email: "Same@example.com" },
      usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 40 }] },
    });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [native] } }],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [
              {
                ...native,
                displayName: "Work",
                usageLimits: {
                  checkedAt: "2026-09-03T11:30:00.000Z",
                  windows: [{ ...window, usedPercent: 55 }],
                },
              },
            ],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "claude-same@example.com.json",
                    driver: claude,
                    email: "same@example.com",
                    plan: "Claude Subscription",
                    usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 10 }] },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      key: "env-a:claude",
      displayName: "Work",
      namedBy: { environmentId: "env-b", instanceId: "claude" },
      sourceLabel: null,
      redeem: { environmentId: "env-b", input: { instanceId: "claude" } },
      environments: [
        { environmentId: "env-a", label: "Laptop" },
        { environmentId: "env-b", label: "Desktop" },
      ],
    });
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(55);
  });

  it("merges OpenCode Go limits from machines with the same API key", () => {
    const go = provider({
      driver: ProviderDriverKind.make("opencode"),
      instanceId: ProviderInstanceId.make("opencode"),
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt,
        credentialFingerprint: "shared-go-key",
        windows: [{ ...window, id: "go_rolling", usedPercent: 3 }],
      },
    });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [go] } }],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [
              {
                ...go,
                usageLimits: {
                  ...go.usageLimits!,
                  checkedAt: "2026-09-03T11:30:00.000Z",
                  windows: [{ ...window, id: "go_rolling", usedPercent: 4 }],
                },
              },
            ],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.environments).toEqual([
      { environmentId: "env-a", label: "Laptop" },
      { environmentId: "env-b", label: "Desktop" },
    ]);
    expect(collectLimitPools(accounts, now)[0]?.windows[0]?.members).toHaveLength(1);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(4);

    const differentKey = {
      ...go,
      usageLimits: { ...go.usageLimits!, credentialFingerprint: "other-go-key" },
    };
    input.set(EnvironmentId.make("env-b"), {
      entry: { target: { label: "Desktop" } },
      serverConfig: { providers: [differentKey] },
    });
    expect(collectLimitAccounts(input)).toHaveLength(2);

    input.set(EnvironmentId.make("env-a"), {
      ...laptop,
      serverConfig: {
        providers: [{ ...go, auth: { status: "authenticated", email: "same@example.com" } }],
      },
    });
    input.set(EnvironmentId.make("env-b"), {
      entry: { target: { label: "Desktop" } },
      serverConfig: {
        providers: [
          { ...differentKey, auth: { status: "authenticated", email: "SAME@example.com" } },
        ],
      },
    });
    expect(collectLimitAccounts(input)).toHaveLength(1);
  });

  it("takes windows from a fresher hub read but credits and redeem from the native instance", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt,
        windows: [{ ...window, usedPercent: 40 }],
        resetCredits: { availableCount: 2 },
      },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [native],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "claude-same@example.com.json",
                    driver: claude,
                    email: "same@example.com",
                    usageLimits: {
                      checkedAt: "2026-09-03T11:30:00.000Z",
                      windows: [{ ...window, usedPercent: 55 }],
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.limits.windows[0]?.usedPercent).toBe(55);
    expect(account?.limits.resetCredits?.availableCount).toBe(2);
    expect(account?.redeem).toEqual({ environmentId: "env-a", input: { instanceId: "claude" } });
    expect(account?.environments).toEqual([{ environmentId: "env-a", label: "Laptop" }]);
  });

  it("redeems on the environment whose snapshot supplied the credits on show", () => {
    const stale = provider({
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt,
        windows: [window],
        resetCredits: { availableCount: 0 },
      },
    });
    const fresh = {
      ...stale,
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [window],
        resetCredits: { availableCount: 2 },
      },
    };
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [stale] } }],
      [
        EnvironmentId.make("env-b"),
        { entry: { target: { label: "Desktop" } }, serverConfig: { providers: [fresh] } },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.limits.resetCredits?.availableCount).toBe(2);
    expect(account?.redeem).toEqual({ environmentId: "env-b", input: { instanceId: "codex" } });
  });

  it("keeps one email in two workspaces apart while merging each workspace's duplicates", () => {
    const login = (instanceId: string, workspaceId: string, usedPercent: number) =>
      provider({
        instanceId: ProviderInstanceId.make(instanceId),
        auth: { status: "authenticated", email: "same@example.com", workspaceId },
        usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent }] },
      });
    const hubAccount = (id: string, workspaceId?: string) => ({
      id,
      driver: ProviderDriverKind.make("codex"),
      email: "same@example.com",
      ...(workspaceId ? { workspaceId } : {}),
      usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [login("business", "ws-business", 8), login("personal", "ws-plus", 26)],
            usageLimitSources: [
              { ...source, accounts: [hubAccount("plus.json", "ws-plus"), hubAccount("x.json")] },
            ],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: { providers: [login("personal", "ws-plus", 26)] },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts.map((account) => account.key)).toEqual([
      "env-a:business",
      "env-a:personal",
      "env-a:hub:x.json",
    ]);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(8);
    const withoutEmail = (id: string, workspaceId: string) => {
      const { email: _email, ...account } = hubAccount(id, workspaceId);
      return account;
    };
    const sameFile = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [{ ...source, accounts: [withoutEmail("a.json", "ws-1")] }],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [{ ...source, accounts: [withoutEmail("a.json", "ws-2")] }],
          },
        },
      ],
    ]);
    expect(collectLimitAccounts(sameFile).map((account) => account.key)).toEqual([
      "env-a:hub:a.json:ws-1",
      "env-b:hub:a.json:ws-2",
    ]);
    expect(accounts[1]?.environments.map((environment) => environment.label)).toEqual([
      "Laptop",
      "Desktop",
    ]);
  });

  it("joins a report without a workspace to the only workspace signed in with its email", () => {
    const native = provider({
      driver: claude,
      auth: { status: "authenticated", email: "same@example.com", workspaceId: "org-a" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const hubAccount = {
      id: "claude.json",
      driver: claude,
      email: "same@example.com",
      usageLimits: { checkedAt, windows: [window] },
    };
    const withOther = (other: ServerProvider) =>
      new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: {
              providers: [native, other],
              usageLimitSources: [{ ...source, accounts: [hubAccount] }],
            },
          },
        ],
      ]);
    const unrelated = provider({ instanceId: ProviderInstanceId.make("codex-2") });
    expect(collectLimitAccounts(withOther(unrelated)).map((account) => account.key)).toEqual([
      "env-a:codex",
    ]);
    const unreadable = provider({
      ...native,
      instanceId: ProviderInstanceId.make("team"),
      auth: { ...native.auth, workspaceId: "org-b" },
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
    });
    expect(collectLimitAccounts(withOther(unreadable)).map((account) => account.key)).toEqual([
      "env-a:codex",
      "env-a:hub:claude.json",
    ]);
  });

  it.each([
    [
      "one remote hub under environment-local ids",
      "http://hub:8317",
      "laptop-hub",
      "http://hub:8317",
      1,
    ],
    ["two remote hubs under one id", "http://hub:8317", "hub", "http://hub-8317", 2],
    [
      "each machine's own localhost hub",
      "http://localhost:8317",
      "hub",
      "http://localhost:8317",
      2,
    ],
  ] as const)(
    "keeps email-less hub identity across environments: %s",
    (_, firstEndpoint, secondId, secondEndpoint, count) => {
      const seat = {
        id: "claude-team-seat.json",
        driver: claude,
        usageLimits: { checkedAt, windows: [window] },
      };
      const hubAt = (id: string, endpoint: string | undefined) => ({
        ...source,
        id: UsageLimitSourceId.make(id),
        ...(endpoint ? { origin: new URL(endpoint).origin, endpoint } : {}),
        accounts: [seat],
      });
      const input = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: { providers: [], usageLimitSources: [hubAt("hub", firstEndpoint)] },
          },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: { providers: [], usageLimitSources: [hubAt(secondId, secondEndpoint)] },
          },
        ],
      ]);
      const accounts = collectLimitAccounts(input);
      expect(accounts).toHaveLength(count);
      expect(accounts[0]?.displayName).toBe("claude-team-seat");
    },
  );

  it.each([
    ["an anonymous remote quota source once", "http://100.64.0.1:8320/quota", ["Gateway"]],
    [
      "a loopback quota source per environment",
      "http://localhost:8320/quota",
      ["Laptop · Gateway", "Desktop · Gateway"],
    ],
  ] as const)("shows %s", (_, endpoint, labels) => {
    const quota = (at: string) => ({
      ...source,
      kind: "http" as const,
      label: "Gateway",
      endpoint,
      checkedAt: at,
      accounts: [],
      quotaAccounts: [{ id: "a", label: at, windows: [window] }],
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        { ...laptop, serverConfig: { providers: [], usageLimitSources: [quota(checkedAt)] } },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: { providers: [], usageLimitSources: [quota("2026-09-03T11:30:00.000Z")] },
        },
      ],
    ]);
    const sources = collectHttpQuotaSources(input);
    expect(sources.map((quotaSource) => quotaSource.label)).toEqual(labels);
    expect(sources.at(-1)?.quotaAccounts?.[0]?.label).toBe("2026-09-03T11:30:00.000Z");
  });

  it("names a failed account of a hub shared by two environments once", () => {
    const hub = {
      ...source,
      endpoint: "http://100.64.0.1:8317",
      accounts: [
        {
          id: "acct",
          driver: claude,
          email: "failed@example.com",
          usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } },
        },
      ],
    };
    const failed = unshownFailedHubAccounts(
      new Map([
        [
          EnvironmentId.make("env-a"),
          { ...laptop, serverConfig: { providers: [], usageLimitSources: [hub] } },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: { providers: [], usageLimitSources: [structuredClone(hub)] },
          },
        ],
      ]),
    );
    expect([...failed.values()]).toEqual(["failed@example.com"]);
  });

  it("pools Codex windows by kind, whichever slot reported them", () => {
    const codexAccount = (id: string, slots: readonly string[]) => ({
      id,
      driver: ProviderDriverKind.make("codex"),
      usageLimits: {
        checkedAt,
        windows: slots.map((slot) => ({ ...weekly, id: slot, usedPercent: 50 })),
      },
    });
    const pooled = (accounts: ReturnType<typeof codexAccount>[]) =>
      collectLimitPools(
        collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                ...laptop,
                serverConfig: { providers: [], usageLimitSources: [{ ...source, accounts }] },
              },
            ],
          ]),
        ),
        now,
      )[0]?.windows ?? [];
    for (const order of [
      [codexAccount("business", ["primary"]), codexAccount("plus", ["secondary"])],
      [codexAccount("plus", ["secondary"]), codexAccount("business", ["primary"])],
    ]) {
      const windows = pooled(order);
      expect(windows.map((window) => window.id)).toEqual(["weekly"]);
      expect(windows[0]?.members).toHaveLength(2);
    }
    expect(
      pooled([codexAccount("a", ["secondary"]), codexAccount("b", ["primary", "secondary"])]).map(
        (window) => window.id,
      ),
    ).toEqual(["weekly", "weekly:secondary"]);
  });

  it("keeps Codex monthly subscription usage separate from individual credit caps", () => {
    const monthly = {
      id: "primary",
      kind: "monthly",
      label: "Monthly",
      usedPercent: 20,
      windowDurationMins: 30 * 24 * 60,
    } as const;
    const individual = {
      id: "individual",
      kind: "monthly",
      label: "Monthly credit limit",
      usedPercent: 100,
    } as const;
    const account = (id: string, windows: LimitAccount["limits"]["windows"]): LimitAccount => ({
      key: id,
      driver: ProviderDriverKind.make("codex"),
      displayName: id,
      email: undefined,
      plan: undefined,
      accentColor: undefined,
      environments: [],
      sourceLabel: null,
      redeem: null,
      limits: { checkedAt, windows },
    });

    for (const accounts of [
      [account("a", [monthly]), account("b", [individual])],
      [account("a", [individual]), account("b", [monthly])],
      [account("a", [monthly, individual]), account("b", [individual])],
      [account("a", [individual, monthly]), account("b", [monthly])],
    ]) {
      const [pool] = collectLimitPools(accounts, now);
      const rows = new Map(pool?.windows.map((row) => [row.id, row]));
      expect(rows.size).toBe(2);
      const subscription = rows.get("monthly");
      const credits = rows.get("monthly:individual");
      expect(subscription).toMatchObject({ label: "Monthly", remainingPercent: 80 });
      expect(credits).toMatchObject({ label: "Monthly credit limit", remainingPercent: 0 });
      expect(subscription?.members.every((member) => member.window.id === "primary")).toBe(true);
      expect(credits?.members.every((member) => member.window.id === "individual")).toBe(true);
    }
  });

  it("weights pooled Codex quota and resets by each account's plan capacity", () => {
    const [pool] = collectLimitPools(
      collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              ...laptop,
              serverConfig: {
                providers: [],
                usageLimitSources: [
                  {
                    ...source,
                    accounts: [
                      ["pro", "ChatGPT Pro 200 Subscription", 100],
                      ["plus", "ChatGPT Plus Subscription", 0],
                    ].map(([id, plan, usedPercent]) => ({
                      id: String(id),
                      email: `${id}@example.com`,
                      driver: ProviderDriverKind.make("codex"),
                      plan: String(plan),
                      usageLimits: {
                        checkedAt,
                        windows: [{ ...weekly, id: "secondary", usedPercent: Number(usedPercent) }],
                      },
                    })),
                  },
                ],
              },
            },
          ],
        ]),
      ),
      now,
    );
    const [pooledWeekly] = pool?.windows ?? [];
    // Pro 20x holds 20 of the pool's 21 capacity parts.
    expect(pooledWeekly?.remainingPercent).toBe(5);
    expect(
      pooledWeekly?.resets.map(({ member, restoresPercent }) => [
        member.account.email,
        restoresPercent,
      ]),
    ).toContainEqual(["pro@example.com", 95]);
  });

  it("pools windows by id across accounts and orders resets by when they land", () => {
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "a",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [
                        { ...window, usedPercent: 80, resetsAt: "2026-09-03T13:00:00.000Z" },
                        { ...weekly, usedPercent: 20 },
                      ],
                    },
                  },
                  {
                    id: "b",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [{ ...window, usedPercent: 40 }],
                    },
                  },
                  {
                    id: "c",
                    driver: ProviderDriverKind.make("codex"),
                    usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
                  },
                  {
                    id: "unsupported",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [],
                      unavailable: { reason: "unsupported" as const },
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const pools = collectLimitPools(collectLimitAccounts(input), now);
    expect(pools.map((pool) => [pool.driver, pool.accounts.length])).toEqual([
      ["claudeAgent", 2],
      ["codex", 1],
    ]);
    const [session, week] = pools[0]!.windows;
    const untimed = collectLimitPools(
      collectLimitAccounts(input).map((account) =>
        account.key === "env-a:hub:b"
          ? {
              ...account,
              limits: {
                ...account.limits,
                windows: account.limits.windows.map((w) => ({ ...w, resetsAt: undefined })),
              },
            }
          : account,
      ),
      now,
    );
    expect(untimed[0]?.windows[0]?.pace).toBe("on");
    expect(session).toMatchObject({
      id: "five_hour",
      remainingPercent: 40,
      usedPercent: 60,
      pace: "under",
      paceRemainingPercent: 30,
    });
    expect(
      session?.resets.map((reset) => [reset.member.account.key, reset.restoresPercent]),
    ).toEqual([
      ["env-a:hub:a", 40],
      ["env-a:hub:b", 20],
    ]);
    expect(week).toMatchObject({ id: "seven_day", remainingPercent: 80, members: [{}] });
    // Codex reports `primary` for both its five-hour and (on Go) monthly window.
    const mixed = collectLimitPools(
      [
        ...collectLimitAccounts(input),
        {
          key: "go",
          driver: claude,
          displayName: "Go",
          email: undefined,
          plan: undefined,
          accentColor: undefined,
          environments: [],
          sourceLabel: null,
          redeem: null,
          limits: {
            checkedAt,
            windows: [
              {
                id: "five_hour",
                kind: "monthly",
                label: "Monthly",
                usedPercent: 82,
                windowDurationMins: 30 * 24 * 60,
                resetsAt: "2026-09-14T12:00:00.000Z",
              },
            ],
          },
        },
      ],
      now,
    );
    expect(mixed[0]?.windows.map((window) => [window.kind, window.members.length])).toEqual([
      ["session", 2],
      ["weekly", 1],
      ["monthly", 1],
    ]);
    expect(session?.members.map((member) => member.account.key)).toEqual([
      "env-a:hub:a",
      "env-a:hub:b",
    ]);
    expect(pools[0]?.accounts.map((account) => account.key)).toEqual([
      "env-a:hub:a",
      "env-a:hub:b",
    ]);

    // Changing reset order must preserve the rounded percentages for the same readings.
    for (const { readings, used, left } of [
      { readings: [94, 94.3, 97.9, 99.8], used: 97, left: 4 },
      { readings: [70, 87, 85.50000000000001, 1e-30, 1e-30], used: 49, left: 51 },
    ]) {
      const resetTimes = readings.map((_, index) => `2026-09-03T1${3 + index}:00:00.000Z`);
      for (const order of [resetTimes, [...resetTimes].reverse()]) {
        const [pooled] = collectLimitPools(
          readings.map((usedPercent, index) => ({
            key: `pooled-${index}`,
            driver: claude,
            displayName: `Pooled ${index}`,
            email: undefined,
            plan: undefined,
            accentColor: undefined,
            environments: [],
            sourceLabel: null,
            redeem: null,
            limits: { checkedAt, windows: [{ ...window, usedPercent, resetsAt: order[index] }] },
          })),
          now,
        );
        expect(pooled?.windows[0]).toMatchObject({ usedPercent: used, remainingPercent: left });
      }
    }
  });
});

describe("pooled account columns", () => {
  const weekly = {
    ...window,
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: 7 * 24 * 60,
  } as const;
  const account = (key: string, windows: LimitAccount["limits"]["windows"]): LimitAccount => ({
    key,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: key,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: [],
    sourceLabel: "Hub",
    redeem: null,
    limits: { checkedAt: "2026-09-03T11:00:00.000Z", windows },
  });

  // regression: #20349 sessions stay visible while the weekly quota is exhausted
  it.each([
    ["claudeAgent", "13:00", 40, "14:00", 100],
    ["claudeAgent", "15:00", 100, "15:00", 100],
    ["codex", "15:00", 40, "14:00", 60],
  ] as const)(
    "%s session resetting at %s with %i percent spent becomes usable at %s with %i percent restored",
    (driver, sessionReset, usedPercent, usableAt, restoresPercent) => {
      const at = (time: string) => `2026-09-03T${time}:00.000Z`;
      const a = {
        ...account("a", [
          {
            ...window,
            id: driver === "codex" ? "primary" : window.id,
            usedPercent,
            resetsAt: at(sessionReset),
          },
          {
            ...weekly,
            id: driver === "codex" ? "secondary" : weekly.id,
            usedPercent: 100,
            resetsAt: at("14:00"),
          },
        ]),
        driver: ProviderDriverKind.make(driver),
      };
      const [session] = collectLimitPools([a], now)[0]!.windows;
      expect.soft(session?.remainingPercent).toBe(0);
      expect(session?.resets[0]).toMatchObject({
        at: Date.parse(at(usableAt)),
        restoresPercent,
      });
    },
  );

  it("excludes weekly-blocked sessions from the pool without changing snapshots or model allowances", () => {
    const blocked = account("blocked", [
      window,
      { ...weekly, usedPercent: 100 },
      { ...weekly, id: "seven_day_fable", usedPercent: 20 },
    ]);
    const accounts = [
      blocked,
      account("available", [
        { ...window, usedPercent: 20 },
        { ...weekly, usedPercent: 99 },
        { ...weekly, id: "seven_day_fable", usedPercent: 40 },
      ]),
      { ...blocked, key: "cursor", driver: ProviderDriverKind.make("cursor") },
    ];
    const snapshot = structuredClone(accounts);
    const [claude, cursor] = collectLimitPools(accounts, now);
    expect.soft(claude?.windows.map((row) => row.remainingPercent)).toEqual([40, 1, 70]);
    expect.soft(cursor?.windows.map((row) => row.remainingPercent)).toEqual([60, 0, 80]);
    expect(accounts).toEqual(snapshot);
  });

  it.each([false, true])("groups Antigravity model families (unnamed: %s)", (unnamed) => {
    const firstId = unnamed ? "alpha" : "zeta";
    const firstLabel = unnamed ? "Antigravity" : "Gemini Models";
    const secondId = "beta";
    const secondLabel = unnamed ? "Antigravity" : "Claude and GPT models";
    const antigravity = ProviderDriverKind.make("antigravity");
    const interleaved = [
      {
        id: `${firstId}-weekly`,
        kind: "weekly" as const,
        label: unnamed ? "Antigravity weekly" : "Weekly",
        usedPercent: 55,
        windowDurationMins: 10_080,
      },
      {
        id: `${secondId}-5h`,
        kind: "session" as const,
        label: `${secondLabel} · 5-hour`,
        usedPercent: 10,
        windowDurationMins: 300,
      },
      {
        id: `${firstId}-5h`,
        kind: "session" as const,
        label: `${firstLabel} · 5-hour`,
        usedPercent: 80,
        windowDurationMins: 300,
      },
      {
        id: `${secondId}-weekly`,
        kind: "weekly" as const,
        label: unnamed ? "Antigravity weekly" : "Claude and GPT weekly",
        usedPercent: 25,
        windowDurationMins: 10_080,
      },
    ];
    const [pool] = collectLimitPools(
      [
        {
          key: "antigravity:a@example.com",
          driver: antigravity,
          displayName: "Antigravity",
          email: "a@example.com",
          plan: undefined,
          accentColor: undefined,
          environments: [{ environmentId: EnvironmentId.make("env-a"), label: "Laptop" }],
          sourceLabel: null,
          redeem: null,
          limits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: interleaved },
        },
      ],
      now,
    );
    expect(pool?.windows.map((row) => row.id)).toEqual([
      `${firstId}-5h`,
      `${firstId}-weekly`,
      `${secondId}-5h`,
      `${secondId}-weekly`,
    ]);

    const agyInstance = provider({
      driver: antigravity,
      instanceId: ProviderInstanceId.make("antigravity"),
      usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: interleaved },
    });
    const report = collectProviderUsageLimits(agyInstance.instanceId, [agyInstance], [], now);
    expect(report?.accounts[0]?.limits.windows.map((row) => row.id)).toEqual([
      `${firstId}-5h`,
      `${firstId}-weekly`,
      `${secondId}-5h`,
      `${secondId}-weekly`,
    ]);
  });
});

describe("/usage-limits", () => {
  const limits = { checkedAt: "2026-09-03T11:00:00.000Z", windows: [window] };
  const selected = provider({
    usageLimits: limits,
    auth: { status: "authenticated", email: "same@example.com" },
  });
  const sources = [
    {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy" as const,
      label: "Accounts",
      origin: "http://hub:8317",
      checkedAt: limits.checkedAt,
      accounts: [
        {
          id: "duplicate",
          driver: selected.driver,
          email: "SAME@example.com",
          usageLimits: limits,
        },
        { id: "oss", driver: selected.driver, plan: "Codex OSS", usageLimits: limits },
        { id: "other-provider", driver: ProviderDriverKind.make("claude"), usageLimits: limits },
      ],
    },
  ];

  it("uses hub credit balances and redemption targets in the composer, including native duplicates", () => {
    const hubs = sources.map((source) => ({
      ...source,
      accounts: source.accounts.map((account) => ({
        ...account,
        usageLimits: {
          ...account.usageLimits,
          resetCredits: { availableCount: 2, nextCreditId: `${account.id}-credit` },
        },
      })),
    }));
    const report = collectProviderUsageLimits(selected.instanceId, [selected], hubs, now);
    expect(report?.accounts[0]?.limits.resetCredits?.availableCount).toBe(2);
    expect(report?.accounts[0]?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "duplicate",
      creditId: "duplicate-credit",
    });
    expect(report?.accounts.find((account) => account.id === "hub:oss")?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "oss",
      creditId: "oss-credit",
    });
  });

  it("keeps unidentified custom instances separate, filtering by driver", () => {
    const report = collectProviderUsageLimits(
      selected.instanceId,
      [
        selected,
        provider({
          instanceId: ProviderInstanceId.make("codex-work"),
          displayName: "Work",
          usageLimits: { ...limits, resetCredits: { availableCount: 2 } },
        }),
        provider({
          driver: ProviderDriverKind.make("claude"),
          instanceId: ProviderInstanceId.make("claude"),
          usageLimits: limits,
        }),
      ],
      sources,
      now,
    );
    expect(report?.createdAt).toBe("2026-09-03T12:00:00.000Z");
    expect(report?.accounts.map((account) => account.id)).toEqual([
      "codex",
      "codex-work",
      "hub:oss",
    ]);
    expect(report?.accounts[0]).toMatchObject({
      instanceId: selected.instanceId,
      email: selected.auth.email,
    });
    expect(report?.accounts[1]).toMatchObject({
      displayName: "Work",
      limits: { resetCredits: { availableCount: 2 } },
    });
    expect(report?.accounts[2]).toMatchObject({
      label: "Accounts · oss",
      sourceLabel: "CLI Proxy",
      plan: "Codex OSS",
    });
    expect(report?.notices).toEqual([]);
  });

  it("supports a source-only provider and keeps duplicates when the native probe failed", () => {
    expect(
      collectProviderUsageLimits(selected.instanceId, [provider({})], sources, now)?.accounts.map(
        (account) => account.id,
      ),
    ).toEqual(["hub:duplicate", "hub:oss"]);
    const failed = provider({ usageLimits: { ...limits, unavailable: { reason: "probeFailed" } } });
    expect(
      collectProviderUsageLimits(selected.instanceId, [failed], sources, now)?.accounts.map(
        (account) => account.id,
      ),
    ).toEqual(["codex", "hub:duplicate", "hub:oss"]);
    expect(collectProviderUsageLimits(selected.instanceId, [provider({})], [], now)).toBeNull();
    expect(
      collectProviderUsageLimits(
        selected.instanceId,
        [provider({ enabled: false, usageLimits: limits })],
        [],
        now,
      ),
    ).toBeNull();
  });

  it("advertises global and workspace commands only for providers present in Limits", () => {
    const withWorkspace = provider({
      workspaceSnapshots: [
        { cwd: "/tmp/project", checkedAt: limits.checkedAt, slashCommands: [], skills: [] },
      ],
    });
    const [supported] = withUsageLimitsCommands([withWorkspace], sources);
    expect(supported?.slashCommands.map((command) => command.name)).toEqual(["usage-limits"]);
    expect(
      supported?.workspaceSnapshots?.[0]?.slashCommands.map((command) => command.name),
    ).toEqual(["usage-limits"]);
    expect(withUsageLimitsCommands([withWorkspace], [])[0]?.slashCommands).toEqual([]);
    const ownCommand = provider({
      slashCommands: [{ name: "usage-limits", description: "Provider's own" }],
    });
    expect(withUsageLimitsCommands([ownCommand], [])[0]?.slashCommands).toEqual([
      { name: "usage-limits", description: "Provider's own" },
    ]);
    const unreadable = { ...sources[0]!, accounts: [], error: "token expired" };
    expect(
      withUsageLimitsCommands([withWorkspace], [unreadable])[0]?.slashCommands.map(
        (command) => command.name,
      ),
    ).toEqual(["usage-limits"]);
    expect(
      withUsageLimitsCommands([selected], [])[0]?.slashCommands.map((command) => command.name),
    ).toEqual(["usage-limits"]);
    const unrelated = provider({ driver: ProviderDriverKind.make("claudeAgent") });
    const disabled = provider({ ...unrelated, enabled: false, usageLimits: limits });
    const mixed = withUsageLimitsCommands([selected, withWorkspace, unrelated, disabled], []);
    expect(mixed.map((entry) => entry.slashCommands.map((command) => command.name))).toEqual([
      ["usage-limits"],
      ["usage-limits"],
      [],
      [],
    ]);
    expect(mixed[2]).toBe(unrelated);
    expect(mixed[3]).toBe(disabled);
  });
});

describe("sameUsageLimitCommandCoverage", () => {
  const codexAccount = {
    id: "a",
    driver: ProviderDriverKind.make("codex"),
    usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: [] },
  };
  const base = {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy" as const,
    label: "Accounts",
    checkedAt: "2026-09-03T11:00:00.000Z",
  };
  it("ignores quota movement but not the drivers offered the command", () => {
    const withCodex = [{ ...base, accounts: [codexAccount] }];
    const withCodexLater = [
      {
        ...base,
        accounts: [
          {
            ...codexAccount,
            usageLimits: { ...codexAccount.usageLimits, checkedAt: "2026-09-03T12:00:00.000Z" },
          },
        ],
      },
    ];
    expect(sameUsageLimitCommandCoverage(withCodex, withCodexLater)).toBe(true);
    expect(sameUsageLimitCommandCoverage(withCodex, [{ ...base, accounts: [] }])).toBe(false);
  });
});

describe("external usage links", () => {
  const managed = (auth: ServerProvider["auth"]) =>
    new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Laptop" } },
          serverConfig: {
            providers: [
              provider({
                auth,
                usageLimits: {
                  checkedAt: "2026-09-03T11:00:00.000Z",
                  windows: [],
                  unavailable: { reason: "unsupported", message: "Ask your administrator." },
                  externalUsage: { label: "Quota", url: "https://example.com/quota" },
                },
              }),
            ],
          },
        },
      ],
    ]);

  it.each([
    ["authenticated", 1, 0],
    ["unknown", 1, 0],
    ["unauthenticated", 0, 1],
  ] as const)("shows a %s account's guidance exactly once", (status, links, notices) => {
    const presentations = managed({ status });
    expect(collectExternalUsageLinks(presentations)).toHaveLength(links);
    expect(collectLimitNotices(presentations)).toHaveLength(notices);
  });
});
