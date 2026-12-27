import {
  AcpRegistryDriver,
  type AcpRegistryDriverEnv,
} from "@t3tools/provider-acp-registry/server/driver";
import { AntigravityDriver, type AntigravityDriverEnv } from "./Drivers/AntigravityDriver.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import { CopilotDriver, type CopilotDriverEnv } from "@t3tools/provider-copilot/server";
import { CursorDriver, type CursorDriverEnv } from "@t3tools/provider-cursor/server";
import { FxDriver, type FxDriverEnv } from "@t3tools/provider-fx/server";
import { OpenCodeDriver, type OpenCodeDriverEnv } from "@t3tools/provider-opencode/server/driver";
import { MuseDriver, type MuseDriverEnv } from "@t3tools/provider-muse/server/driver";
import { PiDriver, type PiDriverEnv } from "@t3tools/provider-pi/server/driver";
import { OmpDriver, type OmpDriverEnv } from "@t3tools/provider-omp/server/driver";
import { makeOmpUsageReader } from "@t3tools/provider-pi/server/usage";
import type { OmpSettings } from "@t3tools/provider-omp/settings";
import { type AcpRegistrySettings, runsOmp } from "@t3tools/provider-acp-registry/settings";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import type {
  AnyProviderDriver,
  ProviderUsageReaderEnv,
} from "@t3tools/provider-core/server/driver";
import { KiroDriver, type KiroDriverEnv } from "@t3tools/provider-kiro/server";

export type BuiltInDriversEnv =
  | AcpRegistryDriverEnv
  | AntigravityDriverEnv
  | ClaudeDriverEnv
  | CodexDriverEnv
  | CopilotDriverEnv
  | CursorDriverEnv
  | FxDriverEnv
  | KiroDriverEnv
  | OpenCodeDriverEnv
  | PiDriverEnv
  | OmpDriverEnv
  | MuseDriverEnv;

export const BUILT_IN_DRIVERS: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>> = [
  CodexDriver,
  ClaudeDriver,
  CursorDriver,
  FxDriver,
  OpenCodeDriver,
  CopilotDriver,
  AntigravityDriver,
  KiroDriver,
  PiDriver,
  OmpDriver,
  MuseDriver,
  AcpRegistryDriver,
];

export type BuiltInUsageReadersEnv =
  | ProviderUsageReaderEnv<typeof ClaudeDriver>
  | ProviderUsageReaderEnv<typeof CodexDriver>
  | ProviderUsageReaderEnv<typeof OpenCodeDriver>
  | ProviderUsageReaderEnv<typeof AntigravityDriver>
  | ProviderUsageReaderEnv<typeof CursorDriver>
  | ProviderUsageReaderEnv<typeof PiDriver>
  | ProviderUsageReaderEnv<typeof CopilotDriver>
  | ProviderUsageReaderEnv<typeof MuseDriver>;

/** Order matters: aggregation keeps the first duplicate record. */
export const BUILT_IN_USAGE_DRIVERS: ReadonlyArray<
  AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>
> = [
  ClaudeDriver,
  CodexDriver,
  PiDriver,
  {
    ...OmpDriver,
    usage: makeOmpUsageReader<OmpSettings>((config) => tokenizeCliArgs(config?.launchArgs ?? "")),
  },
  {
    ...AcpRegistryDriver,
    usage: makeOmpUsageReader<AcpRegistrySettings>((config) =>
      runsOmp(config) ? config?.commandArgs : undefined,
    ),
  },
  CopilotDriver,
  OpenCodeDriver,
  MuseDriver,
  AntigravityDriver,
  CursorDriver,
];
