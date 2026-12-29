import { ProviderInstanceIcon } from "@t3tools/contracts/providerInstance";
import * as Schema from "effect/Schema";

const isProviderIcon = Schema.is(ProviderInstanceIcon);
// Icons draw at up to 28 pt, so 96 px stays sharp on a 3x screen.
const EDGES = [96, 64, 48];

/**
 * A picked picture as an icon, at the largest size that fits. `encode` scales it so its longer side
 * is at most that many pixels, and returns a PNG, JPEG or WebP data URL.
 */
export async function providerImageIcon(
  encode: (edge: number) => Promise<string>,
): Promise<ProviderInstanceIcon | null> {
  for (const edge of EDGES) {
    const icon = { kind: "image", dataUrl: await encode(edge) };
    if (isProviderIcon(icon)) return icon;
  }
  return null;
}
