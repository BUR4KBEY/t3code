import { PROVIDER_ICON_IMAGE_MAX_LENGTH } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import { providerImageIcon } from "./providerIconImage.ts";

it("shrinks a picture until it fits, and gives up on one that never does", async () => {
  const png = (bytes: number) => `data:image/png;base64,${"A".repeat(bytes)}`;
  const icon = await providerImageIcon(async (edge) =>
    png(edge > 64 ? PROVIDER_ICON_IMAGE_MAX_LENGTH : edge),
  );
  expect(icon).toEqual({ kind: "image", dataUrl: png(64) });
  expect(await providerImageIcon(async () => png(PROVIDER_ICON_IMAGE_MAX_LENGTH))).toBeNull();
});
