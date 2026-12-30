import { defaultInstanceIdForDriver } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  makeLazyProviderAdapter,
  makeLazyProviderTextGeneration,
} from "@t3tools/provider-core/server/lazyAdapter";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  normalizeCommandPath,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { HubAccounts } from "@t3tools/provider-core/server/HubAccounts";
import { makeOmpSecrets } from "@t3tools/provider-core/server/ompSecrets";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import { withUsageAccess } from "@t3tools/provider-core/server/usageLimits";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { OmpSettings, RETIRED_OMP_INSTANCE_ID } from "../settings.ts";
import { offerHubAccounts } from "./account.ts";
import type { OmpAdapterDriverEnv } from "./adapter.ts";
import { makeOmpAuth } from "./auth.ts";
import { OMP_PROVIDER, OmpProviderCapabilities } from "./capabilities.ts";
import { makeOmpFolderCommands } from "./folderCommands.ts";
import {
  buildInitialOmpProviderSnapshot,
  checkOmpProviderStatus,
  discoverOmpCommands,
} from "./status.ts";
import { readOmpUsageLimits } from "./usageLimits.ts";

const decodeOmpSettings = Schema.decodeSync(OmpSettings);

const maintenanceResolver = makePackageManagedProviderMaintenanceResolver({
  provider: OMP_PROVIDER,
  npmPackageName: "@oh-my-pi/pi-coding-agent",
  nativeUpdate: {
    args: ["update"],
    // Where omp's install script puts the standalone binary; a wrapper elsewhere has another owner.
    isCommandPath: (commandPath) =>
      /\/(?:\.local\/bin\/omp|appdata\/local\/omp\/omp\.exe)$/.test(
        normalizeCommandPath(commandPath),
      ),
    requiresCommandPath: true,
  },
});

const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
    readonly supersededBy: ProviderInstance["instanceId"] | undefined;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: OMP_PROVIDER,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    setup: { canAuthenticate: true, canInstall: false },
    continuation: { groupKey: input.continuationGroupKey },
    ...(input.supersededBy ? { supersededBy: input.supersededBy } : {}),
    // Clients offer `@s:` secrets, and hold back a pasted key, only when this is set.
    ...(snapshot.installed ? { savedSecrets: true } : {}),
    supportsSubagentMessages: true,
    supportsBackgroundTaskStop: true,
  });

export type OmpDriverEnv =
  | OmpAdapterDriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path
  | SecureRandom.SecureRandom;

export const OmpDriver: ProviderDriver<OmpSettings, OmpDriverEnv> = {
  driverKind: OMP_PROVIDER,
  metadata: { displayName: "oh-my-pi", supportsMultipleInstances: true },
  configSchema: OmpSettings,
  defaultConfig: () => decodeOmpSettings({}),
  create: Effect.fn("OmpDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    usageAccess = Effect.succeed(false),
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const host = yield* ProviderHost.ProviderHost;
    // Not the server's folder: omp reads project settings, and a wrapper may start a project's shell.
    const probeCwd = pathService.join(host.paths.providerStatusCacheDir, "omp-status-probe");
    const processEnv = yield* mergeProviderInstanceEnvironment(environment);
    // omp kept the retired instance's sessions where the default instance looks for them.
    const supersededBy =
      instanceId === RETIRED_OMP_INSTANCE_ID ? defaultInstanceIdForDriver(OMP_PROVIDER) : undefined;
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: OMP_PROVIDER,
      instanceId: supersededBy ?? instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
      supersededBy,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies OmpSettings;
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(maintenanceResolver, {
        binaryPath: effectiveConfig.binaryPath,
        env: processEnv,
        npmCacheDir: pathService.join(host.paths.providerStatusCacheDir, "npm"),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );

    const folderCommands = yield* makeOmpFolderCommands(
      pathService.join(
        host.paths.providerStatusCacheDir,
        `omp-commands-${encodeURIComponent(instanceId)}.json`,
      ),
    );
    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: OMP_PROVIDER,
      getCapabilities: () => Effect.succeed(OmpProviderCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("./adapter.ts"),
      create: ({ OmpAdapterDriver }) =>
        OmpAdapterDriver.create({
          instanceId,
          displayName,
          accentColor,
          environment,
          enabled,
          config: effectiveConfig,
          onCommands: folderCommands.report,
        }),
    });
    const textGeneration = yield* makeLazyProviderTextGeneration({
      driver: OMP_PROVIDER,
      load: Effect.promise(() => import("./textGeneration.ts")).pipe(
        Effect.flatMap(({ makeOmpTextGeneration }) =>
          makeOmpTextGeneration(effectiveConfig, processEnv),
        ),
      ),
    });
    const secrets = yield* makeOmpSecrets({
      commandPath: effectiveConfig.binaryPath || "omp",
      commandArgs: tokenizeCliArgs(effectiveConfig.launchArgs),
      cwd: processEnv.HOME ?? host.paths.cwd,
      environment: processEnv,
    });

    const auth = yield* makeOmpAuth({
      instanceId,
      settings: effectiveConfig,
      environment: processEnv,
      cwd: probeCwd,
      onChanged: Effect.suspend(() => snapshot.refresh).pipe(Effect.ignore),
    });

    const readUsageLimits = (models: ServerProvider["models"]) =>
      withUsageAccess(
        usageAccess,
        readOmpUsageLimits(
          effectiveConfig,
          processEnv,
          probeCwd,
          models.map(({ slug }) => slug),
        ),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const checked: ProviderInstance["snapshot"] = yield* makeManagedServerProvider<
      ProviderSnapshotSettings<OmpSettings>
    >({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialOmpProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: fileSystem.makeDirectory(probeCwd, { recursive: true }).pipe(
        Effect.ignore,
        Effect.andThen(
          checkOmpProviderStatus(effectiveConfig, processEnv, probeCwd, auth.setLogins),
        ),
        Effect.filterOrElse(
          (draft) => !draft.installed || draft.auth.status === "unauthenticated",
          (draft) =>
            readUsageLimits(draft.models).pipe(
              Effect.map((usageLimits) => ({ ...draft, usageLimits })),
            ),
        ),
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
      checkUsageLimits: Effect.suspend(() => snapshot.getSnapshot).pipe(
        Effect.flatMap(({ models }) => readUsageLimits(models)),
      ),
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: current, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenance) =>
            enrichProviderSnapshotWithVersionAdvisory(current, maintenance, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.flatMap(publishSnapshot),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: OMP_PROVIDER,
            instanceId,
            detail: "Failed to build oh-my-pi snapshot.",
            cause,
          }),
      ),
    );
    const hubs = yield* HubAccounts;
    const withHubAccounts = (provider: ServerProvider) =>
      Effect.map(hubs.current, (current) => offerHubAccounts(provider, current));
    const snapshot: ProviderInstance["snapshot"] = {
      ...checked,
      getSnapshot: Effect.flatMap(checked.getSnapshot, withHubAccounts),
      refresh: Effect.flatMap(checked.refresh, withHubAccounts),
      get streamChanges() {
        return Stream.merge(
          checked.streamChanges,
          Stream.mapEffect(hubs.changes, () => checked.getSnapshot),
        ).pipe(Stream.mapEffect(withHubAccounts));
      },
    };

    return {
      instanceId,
      driverKind: OMP_PROVIDER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd: (cwd) =>
        !enabled
          ? snapshot.getSnapshot
          : Effect.all([
              snapshot.getSnapshot,
              discoverOmpCommands(effectiveConfig, processEnv, cwd).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.mapError(
                  (cause) =>
                    new ProviderDriverError({
                      driver: OMP_PROVIDER,
                      instanceId,
                      detail: "Failed to discover oh-my-pi workspace commands.",
                      cause,
                    }),
                ),
              ),
            ]).pipe(
              Effect.map(([machine, commands]) => ({
                ...machine,
                ...folderCommands.complete(cwd, commands),
                slashCommandsPending: false,
              })),
            ),
      workspaceRescans: folderCommands.changes,
      orchestrationAdapter,
      textGeneration,
      investigatesCheckout: true,
      auth: auth.controller,
      secrets,
    } satisfies ProviderInstance;
  }),
};
