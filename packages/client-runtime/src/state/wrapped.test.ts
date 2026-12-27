import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  USAGE_CONTRACT_VERSION,
  type UsageBucket,
  UsageDay,
  type UsageProviderKind,
  type UsageSummary,
} from "@t3tools/contracts/usage";
import { describe, expect, it } from "vite-plus/test";

import { wrappedYearlyCost } from "./wrapped.ts";

const cost = (provider: UsageProviderKind, model: string, costUsd: number): UsageBucket => ({
  day: UsageDay.make("2026-03-01"),
  provider,
  model,
  totals: {
    uncachedInputTokens: 1,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 1,
    reasoningTokens: 0,
  },
  costUsd,
  cacheSavingsUsd: 0,
  costSource: costUsd === 0 ? "unpriced" : "modelPriced",
  records: 1,
  unpricedRecords: costUsd === 0 ? 1 : 0,
  sessions: 1,
});

/** Every environment made here reads the same folders. */
const environment = (id: string, buckets: ReadonlyArray<UsageBucket>) => {
  const summary: UsageSummary = {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: "2026-12-26T12:00:00.000Z",
    timeZone: "Europe/Istanbul",
    sinceDay: UsageDay.make("2025-12-27"),
    untilDay: UsageDay.make("2026-12-26"),
    buckets,
    sources: [...new Set(buckets.map(({ provider }) => provider))].map((provider) => ({
      fingerprint: { hostId: "mac", provider, resolvedHomePath: `/${provider}`, volumeId: "1" },
      status: "ok" as const,
      scannedFiles: 1,
      skippedFiles: 0,
      malformedRecords: 0,
      distinctSessions: 1,
      message: null,
    })),
    pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: 1 },
    scanDurationMs: 1,
  };
  return { environmentId: EnvironmentId.make(id), label: id, summary };
};

describe("wrappedYearlyCost", () => {
  it("ranks vendor-prefixed models from omp without needing T3 turn prices", () => {
    const usage = environment("desktop", [
      cost("omp", "openai/gpt-6.3-astra", 10),
      cost("omp", "anthropic/claude-opus-5-6", 20),
      cost("omp", "anthropic/claude-opus-5-5", 30),
      cost("omp", "openai/gpt-6-sol", 1),
    ]);
    expect(wrappedYearlyCost([usage], [], [])).toMatchObject({
      totalUsd: 61,
      restUsd: 1,
      models: [
        { model: { name: "Opus 5.5", family: "claude" }, usd: 30 },
        { model: { name: "Opus 5.6", family: "claude" }, usd: 20 },
        { model: { name: "GPT-6.3 Astra", family: "codex" }, usd: 10 },
      ],
    });
  });

  it("counts all processed tokens but only the known savings from shared usage", () => {
    const bucket = cost("omp", "openai/gpt-6.3-astra", 20);
    const cached = {
      ...bucket,
      totals: {
        ...bucket.totals,
        cachedInputTokens: 1000,
        cacheCreationTokens: 20,
        reasoningTokens: 1,
      },
      pricedCachedInputTokens: 750,
      cacheSavingsUsd: 12,
    };
    expect(
      wrappedYearlyCost([environment("a", [cached]), environment("b", [cached])], [], []),
    ).toMatchObject({
      totalTokens: 1022,
      cacheSavingsUsd: 12,
      cacheSavingsStatus: "partial",
    });
  });

  it("does not present unpriced usage as a free year", () => {
    const usage = environment("desktop", [cost("omp", "unknown", 0)]);
    expect(wrappedYearlyCost([usage], [], [])).toBeUndefined();
  });

  it("counts private models and shared folders once, and names only public models", () => {
    const buckets = [
      cost("codex", "acme-secret-model", 100),
      cost("claude", "claude-opus-9-9", 50),
      cost("claude", "claude-opus-5-5-20260922", 30),
      cost("omp", "anthropic/claude-opus-5-5", 5),
      cost("claude", "claude-opus-4-6", 20),
      cost("codex", "gpt-5.5", 10),
      cost("codex", "gpt-6.1-sol", 1),
      cost("codex", "gpt-6-sol", 0),
    ];
    const listed = { isCustom: false, capabilities: null };
    const yearly = wrappedYearlyCost(
      [environment("desktop", buckets), environment("wsl", buckets)],
      [{ models: [{ name: "GPT-5.5", family: "codex" }] }],
      [
        {
          driver: ProviderDriverKind.make("claudeAgent"),
          models: [
            { ...listed, slug: "claude-opus-4-6", name: "Claude Opus 4.6", isLegacy: true },
            // A sign-in can list models that are not out yet.
            { ...listed, slug: "claude-opus-9-9", name: "Claude Opus 9.9" },
          ],
        },
      ],
    );
    expect(yearly).toEqual({
      totalUsd: 216,
      totalTokens: 16,
      cacheSavingsUsd: 0,
      cacheSavingsStatus: "complete",
      since: "2025-12-27",
      until: "2026-12-26",
      restUsd: 151,
      models: [
        { model: { name: "Opus 5.5", family: "claude" }, usd: 35 },
        { model: { name: "Opus 4.6", family: "claude" }, usd: 20 },
        { model: { name: "GPT-5.5", family: "codex" }, usd: 10 },
      ],
    });
  });
});
