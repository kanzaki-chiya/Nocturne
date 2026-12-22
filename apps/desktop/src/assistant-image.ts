/** 上传的助理图片：在客户端裁成正方形并缩小（ADR-0147 修订第 8 节）。类型和大小由 Core 再校验一次。 */
import { ASSISTANT_IMAGE_MAX_BYTES } from "@nocturne/core/protocol";

const SIDE = 512;
export const ASSISTANT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];

function encode(canvas: HTMLCanvasElement, type: string): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob(resolve, type, 0.9);
  });
}

/** 居中裁成正方形，输出 512×512，返回 base64 */
export async function squareImage(file: File): Promise<string> {
  const invalid = () => new Error("只支持 PNG、JPEG、WebP 图片");
  if (!ASSISTANT_IMAGE_TYPES.includes(file.type)) throw invalid();
  const bitmap = await createImageBitmap(file).catch(() => {
    throw invalid();
  });
  const crop = Math.min(bitmap.width, bitmap.height);
  const side = SIDE;
  const canvas = document.createElement("canvas");
  canvas.width = side;
  canvas.height = side;
  canvas
    .getContext("2d")
    ?.drawImage(
      bitmap,
      (bitmap.width - crop) / 2,
      (bitmap.height - crop) / 2,
      crop,
      crop,
      0,
      0,
      side,
      side,
    );
  bitmap.close();
  // WebP 保留透明；不支持编码 WebP 的 WebView 会给出 PNG，超限时改用 JPEG
  let blob = await encode(canvas, "image/webp");
  if (blob === null || blob.size > ASSISTANT_IMAGE_MAX_BYTES)
    blob = await encode(canvas, "image/jpeg");
  if (blob === null) throw invalid();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
