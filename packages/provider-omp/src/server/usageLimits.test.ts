import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";

import { parseOmpUsageLimits } from "./usageLimits.ts";

const HOUR = 3_600_000;
const checkedAt = "2026-12-27T08:00:00.000Z";
const now = Date.parse(checkedAt);
const resetsAt = now + 2 * HOUR;
const models = [
  "anthropic/claude-opus-5-5",
  "anthropic/claude-sonnet-5-5",
  "openai-codex/gpt-6-codex",
];

/** The shape omp 19.8.14 prints for `omp usage --json --redact`. */
const limit = (
  id: string,
  label: string,
  windowLabel: string,
  hours: number,
  usedFraction: number,
  extra: { readonly status?: string; readonly scope?: Record<string, unknown> } = {},
) => ({
  id,
  label,
  scope: { provider: id.split(":")[0], windowId: "w", ...(extra.scope ?? { shared: true }) },
  window: { id: "w", label: windowLabel, durationMs: hours * HOUR, resetsAt },
  amount: {
    used: usedFraction * 100,
    limit: 100,
    usedFraction,
    remainingFraction: 1 - usedFraction,
    unit: "percent",
  },
  status: extra.status ?? (usedFraction >= 1 ? "exhausted" : "ok"),
});
const claude = (email: string, session: number, weekly: number, opus = 0) => ({
  provider: "anthropic",
  fetchedAt: now,
  limits: [
    limit("anthropic:5h", "Claude 5 Hour", "5 Hour", 5, session),
    limit("anthropic:7d", "Claude 7 Day", "7 Day", 168, weekly),
    limit("anthropic:7d:opus", "Claude 7 Day (Opus)", "7 Day", 168, opus, {
      scope: { tier: "opus" },
    }),
    // A balance has no share to show.
    {
      id: "anthropic:extra",
      label: "Claude Extra Usage",
      scope: { provider: "anthropic", windowId: "extra" },
      amount: { used: 3.2, unit: "usd" },
    },
  ],
  metadata: { email, subscriptionPlan: "Max 20x" },
  resetCredits: { availableCount: 1 },
});
const codex = (session: number, status?: string) => ({
  provider: "openai-codex",
  fetchedAt: now,
  limits: [
    limit("openai-codex:primary", "5 hours", "5 hours", 5, session, status ? { status } : {}),
  ],
  metadata: { planType: "plus", email: "an*" },
});
const parse = (output: Record<string, unknown>) =>
  parseOmpUsageLimits(
    JSON.stringify({
      generatedAt: now,
      reports: [],
      accountsWithoutUsage: [],
      disabledCredentials: [],
      capacity: {},
      ...output,
    }),
    checkedAt,
    models,
  );
/** Which of the models T3 would treat as out of usage. */
const blocked = (usageLimits: ServerProviderUsageLimits) => {
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make("omp"),
    driver: ProviderDriverKind.make("omp"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
  return models.filter((model) => exhaustedUsageWindow(provider, now, model) !== undefined);
};

describe("parseOmpUsageLimits", () => {
  it("reads one account per provider", () => {
    const limits = parse({ reports: [claude("an*", 0.25, 0.5), codex(1)] });
    assert.deepEqual(
      limits.windows.map(({ label, kind, usedPercent }) => [label, kind, usedPercent]),
      [
        ["5 Hour · anthropic", "session", 25],
        ["5 hours · openai-codex", "session", 100],
        ["7 Day · anthropic", "weekly", 50],
        ["7 Day (Opus) · anthropic", "weekly", 0],
      ],
    );
    assert.deepInclude(limits.windows[0], {
      providerIds: ["anthropic"],
      resetsAt: "2026-12-27T10:00:00.000Z",
      windowDurationMins: 300,
    });
    assert.deepEqual(blocked(limits), ["openai-codex/gpt-6-codex"]);
  });

  it("keeps a model's own limit to that model", () => {
    assert.deepEqual(blocked(parse({ reports: [claude("an*", 0.1, 0.1, 1)] })), [
      "anthropic/claude-opus-5-5",
    ]);
  });

  it("does not block on a limit that credits still cover", () => {
    const limits = parse({ reports: [codex(1, "warning")] });
    assert.equal(limits.windows[0]?.overageAllowed, true);
    assert.deepEqual(blocked(limits), []);
  });

  it("gives each account its own windows and blocks only when none can serve", () => {
    const oneLeft = parse({ reports: [claude("an*", 1, 0.4), claude("be*", 0.3, 0.2)] });
    assert.deepEqual(
      oneLeft.windows
        .filter(({ kind }) => kind === "session")
        .map(({ label, usedPercent }) => [label, usedPercent]),
      [
        ["an* 5 Hour · anthropic", 100],
        ["be* 5 Hour · anthropic", 30],
      ],
    );
    assert.equal(new Set(oneLeft.windows.map(({ id }) => id)).size, oneLeft.windows.length);
    assert.deepEqual(blocked(oneLeft), []);
    // The second account is out for the week instead of the session.
    assert.deepEqual(blocked(parse({ reports: [claude("an*", 1, 0.4), claude("be*", 0.3, 1)] })), [
      "anthropic/claude-opus-5-5",
      "anthropic/claude-sonnet-5-5",
    ]);
    // omp could not read the second account, so it may still serve.
    assert.deepEqual(
      blocked(
        parse({
          reports: [claude("an*", 1, 0.4)],
          accountsWithoutUsage: [{ provider: "anthropic", type: "oauth", email: "be*" }],
        }),
      ),
      [],
    );
  });

  it("clears the bars of an expired login and says which one", () => {
    const disabled = [{ id: 1, provider: "anthropic", type: "oauth", cause: "invalid_grant" }];
    const refused = [{ provider: "anthropic", type: "oauth", usageAuthRejected: 401 }];
    for (const output of [{ disabledCredentials: disabled }, { accountsWithoutUsage: refused }]) {
      const { unavailable, windows } = parse(output);
      assert.lengthOf(windows, 0);
      // "probeFailed" would keep the last bars.
      assert.equal(unavailable?.reason, "unsupported");
      assert.include(unavailable?.message, "anthropic");
    }
    // Another login still has its limits to show.
    assert.lengthOf(parse({ reports: [codex(0.5)], disabledCredentials: disabled }).windows, 1);
  });

  it("tells no limits from a failed read", () => {
    assert.deepEqual(parse({}).unavailable, { reason: "unsupported" });
    assert.deepEqual(
      parse({ accountsWithoutUsage: [{ provider: "openai-codex", type: "oauth" }] }).unavailable,
      { reason: "probeFailed" },
    );
    assert.deepEqual(parseOmpUsageLimits("not json", checkedAt, models).unavailable, {
      reason: "probeFailed",
    });
  });
});
