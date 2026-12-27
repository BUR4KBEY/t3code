import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { OmpSettings } from "./settings.ts";

export const ompClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("omp"),
  label: "oh-my-pi",
  settingsSchema: OmpSettings,
  // npm's unscoped `oh-my-pi` is someone else's package.
  installCommand: "bun install -g @oh-my-pi/pi-coding-agent",
  icon: {
    viewBox: "10 12.5 45 45",
    fill: { light: "#9362f4", dark: "#9362f4" },
    paths: [
      {
        d: "M10 14h45v9h-9v33h-9V23h-9v22h-9V23h-9z",
        gradient: {
          x1: 10,
          y1: 14,
          x2: 55,
          y2: 56,
          stops: [
            { offset: 0, color: "#f84fcc" },
            { offset: 0.5, color: "#9362f4" },
            { offset: 1, color: "#00dbe4" },
          ],
        },
      },
    ],
  },
});
