import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  PROVIDER_ICON_IMAGE_MAX_LENGTH,
  ProviderInstanceEnvironmentVariable,
  ProviderInstanceIcon,
} from "./providerInstance.ts";

const decodeEnvironmentVariable = Schema.decodeUnknownSync(ProviderInstanceEnvironmentVariable);
const isProviderIcon = Schema.is(ProviderInstanceIcon);

describe("ProviderInstanceEnvironmentVariable", () => {
  it("treats a stored reference as sensitive even when the flag is missing or false", () => {
    const secret = { provider: "onepassword", reference: "op://Private/item/field" };
    expect(decodeEnvironmentVariable({ name: "API_KEY", secret })).toMatchObject({
      value: secret,
      sensitive: true,
    });
    expect(decodeEnvironmentVariable({ name: "API_KEY", sensitive: false, secret }).sensitive).toBe(
      true,
    );
  });
});

describe("ProviderInstanceIcon", () => {
  const accepts = (dataUrl: string) => isProviderIcon({ kind: "image", dataUrl });

  it("takes only small raster pictures, never SVG or a remote address", () => {
    const png = "data:image/png;base64,";
    expect(accepts(`${png}iVBORw0KGgo=`)).toBe(true);
    expect(accepts(png + "A".repeat(PROVIDER_ICON_IMAGE_MAX_LENGTH))).toBe(false);
    expect(accepts("data:image/svg+xml;base64,PHN2Zz4=")).toBe(false);
    expect(accepts('data:image/png;base64,AAAA" onerror="x')).toBe(false);
    expect(accepts("https://example.com/icon.png")).toBe(false);
  });
});
