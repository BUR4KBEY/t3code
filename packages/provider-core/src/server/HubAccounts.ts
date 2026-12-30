import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

/** The connected CLIProxyAPI hubs, for drivers that let a thread pick one of their accounts. */
export class HubAccounts extends Context.Reference<{
  readonly current: Effect.Effect<ReadonlyArray<UsageLimitSourceSnapshot>>;
  readonly changes: Stream.Stream<ReadonlyArray<UsageLimitSourceSnapshot>>;
}>("t3/provider/HubAccounts", {
  defaultValue: () => ({ current: Effect.succeed([]), changes: Stream.empty }),
}) {}
