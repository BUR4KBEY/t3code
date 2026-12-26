import { ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  makeStreamingTimelineFixture,
  makeThreadFixture,
  makeThreadProjectionFixture,
} from "../../test-fixtures";
import {
  poolSources,
  resolvePromptCacheWindow,
  formatSessionCost,
  formatSessionCostRow,
  resolveSessionCost,
  resolveThreadDetailsLimits,
} from "./ThreadDetailsUsage.logic";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:59:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("claudeAgent");

function limitsAt(usedPercent: number): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent,
        windowDurationMins: 300,
        resetsAt: "2026-10-30T13:17:00.000Z",
      },
    ],
  };
}

const unsupported: ServerProviderUsageLimits = {
  checkedAt,
  windows: [],
  unavailable: { reason: "unsupported" },
};

function claudeInstance(usageLimits: ServerProviderUsageLimits): ServerProvider {
  return {
    instanceId,
    driver: claude,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "customEndpoint",
      label: "Custom API endpoint",
      endpoint: "http://127.0.0.1:8317",
    },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

interface HubAccountInput {
  readonly id: string;
  readonly driver?: ProviderDriverKind;
  readonly models?: readonly string[];
  readonly limits: ServerProviderUsageLimits;
}

function hub(
  label: string,
  accounts: readonly HubAccountInput[],
  origin = "http://127.0.0.1:8317",
): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(label),
    kind: "cliproxy",
    label,
    origin,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: account.driver ?? claude,
      ...(account.models ? { models: account.models } : {}),
      usageLimits: account.limits,
    })),
  };
}

function shown(
  own: ServerProviderUsageLimits,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string | null,
) {
  const resolved = resolveThreadDetailsLimits(
    instanceId,
    model,
    [claudeInstance(own)],
    sources,
    now,
  );
  if (resolved?.kind !== "pool") return resolved;
  return {
    kind: resolved.kind,
    rows: resolved.windows.map((window) => ({
      label: window.label,
      left: window.remainingPercent,
      accounts: window.members.length,
      from: poolSources(window),
    })),
  };
}

it("adds delegated session totals once without rebilling native work or previous sessions", () => {
  const base = makeThreadProjectionFixture();
  const id = ProviderThreadId.make("active");
  const cost = { amount: 0.8277978, currency: "USD" };
  const projection = {
    ...base,
    thread: { ...base.thread, activeProviderThreadId: id },
    providerThreads: [
      {
        id,
        createdAt: base.thread.createdAt,
        contextUsage: { usedTokens: 10, cost },
      } as (typeof base.providerThreads)[number],
    ],
  };
  const child = {
    ...makeThreadFixture({ id: ThreadId.make("child") }).source,
    creationSource: "mcp" as const,
    lineage: {
      parentThreadId: base.thread.id,
      relationshipToParent: "subagent" as const,
      rootThreadId: base.thread.id,
    },
    subagentCost: { amount: 8.3870794, currency: "USD" },
  };
  const session = resolveSessionCost(projection, [child])!;
  expect(formatSessionCost(session, "en")).toBe("$9.21");
  expect(formatSessionCostRow(session, "en")).toBe("$0.82 (+8.38)");
  expect(formatSessionCostRow(resolveSessionCost(projection, [])!, "en")).toBe("$0.82");
  expect(
    formatSessionCostRow(
      { currency: "USD", amount: 1.42, mainAmount: 0.189, subagentAmount: 1.231 },
      "en",
    ),
  ).toBe("$0.18 (+1.23)");
  expect(
    formatSessionCostRow(
      { currency: "USD", amount: 12.168, mainAmount: 9.729, subagentAmount: 2.439 },
      "en",
    ),
  ).toBe("$9.72 (+2.43)");
  expect(formatSessionCost({ amount: 1.15, currency: "USD" }, "en")).toBe("$1.15");
  const nested = {
    ...child,
    id: ThreadId.make("nested"),
    lineage: { ...child.lineage, parentThreadId: child.id },
    subagentCost: { amount: 1, currency: "USD" },
  };
  const previous = { ...child, id: ThreadId.make("old"), createdAt: DateTime.makeUnsafe(0) };
  const combined = resolveSessionCost(projection, [
    child,
    nested,
    previous,
    { ...child, id: ThreadId.make("native"), creationSource: "provider" },
    { ...child, id: ThreadId.make("other"), subagentCost: { amount: 100, currency: "EUR" } },
    {
      ...nested,
      id: ThreadId.make("old-nested"),
      lineage: { ...nested.lineage, parentThreadId: previous.id },
    },
  ]);
  expect(combined?.amount).toBeCloseTo(10.2148772, 10);
  expect(combined?.subagentAmount).toBeCloseTo(9.3870794, 10);
  const inclusive = {
    ...projection,
    providerThreads: [
      {
        ...projection.providerThreads[0]!,
        contextUsage: { usedTokens: 10, cost: { ...cost, subagentAmount: 0.2 } },
      },
    ],
  };
  const linked = resolveSessionCost(
    inclusive,
    [],
    [{ runId: null, thread: child, descendants: [nested] }],
  );
  expect(linked?.amount).toBeCloseTo(10.2148772, 10);
  expect(linked?.subagentAmount).toBeCloseTo(9.5870794, 10);
  expect(formatSessionCostRow(linked!, "en")).toBe("$0.62 (+9.58)");
  expect(resolveSessionCost(base, [child])).toBeNull();
});

it("anchors cache estimates to this session's model output and prefers provider deadlines", () => {
  const base = makeThreadProjectionFixture();
  const { visibleTurnItems, historyRunId, time } = makeStreamingTimelineFixture();
  const id = ProviderThreadId.make("active");
  const projection: typeof base = {
    ...base,
    thread: { ...base.thread, activeProviderThreadId: id },
    providerThreads: [
      { id, contextUsage: { usedTokens: 12_000 } } as (typeof base.providerThreads)[number],
    ],
    runs: [
      {
        id: historyRunId,
        modelSelection: { instanceId, model: "openai/gpt-6.3-astra" },
      } as (typeof base.runs)[number],
    ],
    visibleTurnItems: visibleTurnItems.slice(0, -1).map((row) => ({
      ...row,
      item: { ...row.item, providerThreadId: id },
    })),
  };
  expect(resolvePromptCacheWindow(projection, null)).toEqual({
    expiresAt: Date.parse(time(3)) + 30 * 60_000,
    source: "openai",
  });
  expect(resolvePromptCacheWindow({ ...projection, providerThreads: [] }, null)).toBeNull();
  const claude = {
    ...projection,
    runs: [
      {
        ...projection.runs[0]!,
        modelSelection: { instanceId, model: "anthropic/claude-opus-5-5" },
      },
    ],
  };
  expect(resolvePromptCacheWindow(claude, null)).toEqual({
    expiresAt: Date.parse(time(3)) + 5 * 60_000,
    source: "anthropic",
  });
  const toolOnly = (promptCacheTtlMs?: number) =>
    resolvePromptCacheWindow(
      {
        ...claude,
        visibleTurnItems: [],
        providerThreads: [
          {
            ...claude.providerThreads[0]!,
            contextUsage: {
              usedTokens: 12_000,
              lastModelRequest: {
                model: "claude-haiku-5-5",
                startedAt: Date.parse(time(0)),
                promptCacheTtlMs,
              },
            },
          },
        ],
      },
      null,
    );
  expect(toolOnly()).toEqual({ expiresAt: Date.parse(time(300)), source: "anthropic" });
  expect(toolOnly(3_600_000)).toEqual({ expiresAt: Date.parse(time(3600)), source: "provider" });
  const usage = {
    usedTokens: 12_000,
    updatedAt: time(4),
    promptCacheTtlMs: 60_000,
    promptCacheExpiresAt: time(60),
  };
  const reported = {
    ...projection,
    providerTurns: [
      { providerThreadId: id, tokenUsage: usage } as (typeof base.providerTurns)[number],
    ],
  };
  expect(resolvePromptCacheWindow(reported, usage)).toEqual({
    expiresAt: Date.parse(time(60)),
    source: "provider",
  });
});

describe("resolveThreadDetailsLimits", () => {
  it("pools only the accounts the hub routes the model to, even of another driver", () => {
    const sources = [
      hub("Hub", [
        { id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) },
        { id: "c.json", driver: codex, models: ["gpt-5.6-sol"], limits: limitsAt(30) },
      ]),
    ];
    expect(shown(unsupported, sources, "gpt-5.6-sol[1m]")).toEqual({
      kind: "pool",
      rows: [{ label: "Session", left: 70, accounts: 1, from: { hubs: ["Hub"], signedIn: false } }],
    });
  });
});
