import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    APP_VARIANT: process.env.APP_VARIANT,
    T3CODE_FORK_ANDROID: process.env.T3CODE_FORK_ANDROID,
    T3CODE_RELAY_URL: "https://relay.example.com",
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.doUnmock("expo-constants");
  vi.doUnmock("expo-observe");
});

async function loadConfig(variant: string | undefined, forkAndroid = false) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  vi.stubEnv("T3CODE_FORK_ANDROID", forkAndroid ? "1" : undefined);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it("starts the Android fork without Expo Observe even when a relay is configured", async () => {
  const expoConfig = await loadConfig("preview", true);
  expect(expoConfig.extra?.eas?.projectId).toBeUndefined();

  // The native module fails at import time, before the app can register its root.
  vi.stubGlobal("__DEV__", false);
  vi.doMock("expo-constants", () => ({ default: { expoConfig } }));
  vi.doMock("expo-observe", () => {
    throw new Error("Project ID is required to send observability metrics.");
  });
  const { crashReportingAvailable } = await import("./src/features/observability/observe");
  expect(crashReportingAvailable).toBe(false);
});
