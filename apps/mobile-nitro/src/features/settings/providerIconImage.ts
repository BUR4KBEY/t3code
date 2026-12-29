import { providerImageIcon } from "@t3tools/client-runtime/provider-icon-image";
import type { ProviderInstanceIcon } from "@t3tools/contracts/providerInstance";
import { type PickedAttachment, T3UIKit } from "app-t3uikit";
import * as Base64 from "effect/encoding/Base64";
import { Platform } from "nitro-ui-core";

import { t3Platform } from "../../platform/native.ts";
import { discardAttachmentFiles } from "../../state/attachmentCache.ts";
import { pickerOptions } from "../../state/composerAttachments.ts";
import { rasterizeSvg } from "../../ui/uikit.ts";

// Keeps the picture small enough to pass through JavaScript.
const MAX_SOURCE_EDGE = 2048;

let native: T3UIKit | undefined;

const dataUrl = (mimeType: string, bytes: ArrayBuffer) =>
  `data:${mimeType};base64,${Base64.encode(new Uint8Array(bytes))}`;

/**
 * A picture from the photo library as a provider icon, picked and scaled by the composer's own
 * importer. Undefined when cancelled, null when the picture can't be used.
 */
export async function pickProviderIcon(): Promise<ProviderInstanceIcon | null | undefined> {
  native ??= new T3UIKit();
  const uikit = native;
  const options = { ...pickerOptions(1), maxImageEdge: MAX_SOURCE_EDGE };
  const files: PickedAttachment[] = [];
  try {
    const { attachments, failedNames } = await uikit.pickMedia(options);
    const [picked] = attachments;
    if (picked === undefined) return failedNames.length > 0 ? null : undefined;
    files.push(picked);
    if (picked.kind !== "image") return null;

    if (Platform.OS === "android" && picked.mimeType !== "image/jpeg") {
      // Android's importer scales every picture to a JPEG, which would fill transparency in.
      const { width, height } = picked;
      const source = dataUrl(picked.mimeType, await t3Platform().readCacheFileBytes(picked.path));
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><image width="${width}" height="${height}" xlink:href="${source}"/></svg>`;
      return await providerImageIcon(async (edge) =>
        dataUrl("image/png", await rasterizeSvg(svg, edge)),
      );
    }

    // The importer takes file URLs, and only a copy has one.
    const copy = {
      ...picked,
      path: picked.path.replace(/[^/]+$/, "icon-$&"),
      thumbnailPath: "",
    };
    files.push(copy);
    const url = await t3Platform().copyCacheFile(picked.path, copy.path);
    return await providerImageIcon(async (edge) => {
      const result = await uikit.importAttachmentFiles([url], {
        ...options,
        maxImageEdge: edge,
        // Any other type would keep its size on iOS.
        imageMimeTypes: ["image/png", "image/jpeg"],
      });
      const [scaled] = result.attachments;
      if (scaled === undefined) throw new Error("The picture could not be scaled.");
      files.push(scaled);
      return dataUrl(scaled.mimeType, await t3Platform().readCacheFileBytes(scaled.path));
    });
  } catch {
    return null;
  } finally {
    discardAttachmentFiles(files);
  }
}
