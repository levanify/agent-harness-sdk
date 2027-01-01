import type { Image } from "@levanify/harness-core/pages";

/** What the providers scale down to themselves, so that nothing visible is lost. */
const MAX_SIDE = 2_000;

/** In a browser: a picture the user chose, pasted or dropped, in a form and size every model takes. */
export async function imageFrom(file: Blob): Promise<Image> {
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error("This file is not an image that can be read.");
  });
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = new OffscreenCanvas(
    Math.max(1, Math.round(bitmap.width * scale)),
    Math.max(1, Math.round(bitmap.height * scale)),
  );
  canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  // PNG keeps text in screenshots sharp. A photograph would be too large in it.
  const png = await canvas.convertToBlob({ type: "image/png" });
  const small = png.size <= 1_500_000;
  const blob = small ? png : await canvas.convertToBlob({ type: "image/jpeg", quality: 0.88 });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let at = 0; at < bytes.length; at += 32_768)
    binary += String.fromCharCode(...bytes.subarray(at, at + 32_768));
  return { mediaType: small ? "image/png" : "image/jpeg", data: btoa(binary) };
}
