import { providerImageIcon } from "@t3tools/client-runtime/provider-icon-image";

/** Null when the browser can't read the file as a picture. */
export async function providerIconFromFile(file: File) {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" }).catch(
    () => null,
  );
  if (bitmap === null) return null;
  const canvas = document.createElement("canvas");
  const icon = await providerImageIcon(async (edge) => {
    const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (context === null) return "";
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    // Safari has no WebP encoder and returns a PNG instead, which is fine too.
    return canvas.toDataURL("image/webp", 0.9);
  });
  bitmap.close();
  return icon;
}
