import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  defaultInstanceIdForDriver,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { ompClient } from "@t3tools/provider-omp/client";
import { RETIRED_OMP_INSTANCE_ID } from "@t3tools/provider-omp/settings";

/**
 * The instance that now runs what a saved thread, schedule or agent names. Only the default omp
 * instance takes over from the retired one: another can have a profile with sessions of its own.
 */
export const currentProviderInstanceId = (
  settings: Pick<ServerSettings, "providerInstances">,
  instanceId: ProviderInstanceId,
): ProviderInstanceId =>
  instanceId === RETIRED_OMP_INSTANCE_ID && !Object.hasOwn(settings.providerInstances, instanceId)
    ? defaultInstanceIdForDriver(ompClient.driverKind)
    : instanceId;

/** Whether a project may run what names this instance, judged by the instance that would run it. */
export const isInstanceEnabledForProject = (
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId,
  instanceId: ProviderInstanceId,
): boolean =>
  resolveProjectProviderInstanceEnabled(
    settings,
    projectId,
    currentProviderInstanceId(settings, instanceId),
  );
