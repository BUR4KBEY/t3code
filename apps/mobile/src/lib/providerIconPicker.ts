import { providerImageIcon } from "@t3tools/client-runtime/provider-icon-image";
import type { ProviderInstanceIcon } from "@t3tools/contracts/providerInstance";
import type { ImagePickerResult } from "expo-image-picker";

import { renderAndRelease } from "./composerImageFit";
import { removeTemporaryCapture } from "./composerImages";
import { beginForegroundHandoff } from "./foreground-handoff";

/** Undefined when the picker was cancelled, null when the picture cannot be made small enough. */
export async function pickProviderIcon(): Promise<ProviderInstanceIcon | null | undefined> {
  // Android pickers report background state; guard against deferred restarts mid-pick.
  const endHandoff = beginForegroundHandoff();
  let result: ImagePickerResult;
  try {
    const { launchImageLibraryAsync } = await import("expo-image-picker");
    result = await launchImageLibraryAsync({
      mediaTypes: ["images"],
      quality: 1,
      shouldDownloadFromNetwork: true,
    });
  } finally {
    endHandoff();
  }
  const asset = result.assets?.[0];
  return asset && providerImageIcon((edge) => encodePng(asset.uri, edge));
}

async function encodePng(uri: string, edge: number): Promise<string> {
  const { ImageManipulator, SaveFormat } = await import("expo-image-manipulator");
  // The bounds only ever shrink the picture.
  const image = await renderAndRelease(
    ImageManipulator.manipulate(uri, { maxWidth: edge, maxHeight: edge }),
  );
  try {
    const saved = await image.saveAsync({ format: SaveFormat.PNG, base64: true });
    await removeTemporaryCapture(saved.uri);
    return `data:image/png;base64,${saved.base64}`;
  } finally {
    image.release();
  }
}
