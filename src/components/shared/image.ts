/** 图片预览的共享规则：白名单、8 MiB 上限与魔数识别；纯函数、无状态、无 I/O。 */

export const PREVIEW_IMAGE_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/avif",
] as const;

export type PreviewImageMediaType = (typeof PREVIEW_IMAGE_MEDIA_TYPES)[number];

/** 图片原始字节读取结果；`bytes` 已按魔数验证，至多 8 MiB。 */
export type PreviewImageFile = {
  mediaType: PreviewImageMediaType;
  bytes: Uint8Array<ArrayBuffer>;
};

export const MAX_PREVIEW_IMAGE_BYTES = 8 * 1024 * 1024;

export const PREVIEW_IMAGE_TOO_LARGE_DETAILS: Record<string, unknown> = {
  limit: "preview_image_bytes",
  maxBytes: MAX_PREVIEW_IMAGE_BYTES,
};

export const UNSUPPORTED_IMAGE_FORMAT_DETAILS: Record<string, unknown> = {
  reason: "unsupported_image_format",
};

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = new Uint8Array([0xff, 0xd8, 0xff]);
const BMP_DIB_HEADER_SIZES = new Set([12, 40, 52, 56, 64, 108, 124]);

/** 按实际字节魔数判定白名单图片 MIME；不支持或字节不足时返回 null。 */
export function detectPreviewImageMediaType(bytes: Uint8Array): PreviewImageMediaType | null {
  if (startsWithBytes(bytes, PNG_SIGNATURE)) return "image/png";
  if (startsWithBytes(bytes, JPEG_SIGNATURE)) return "image/jpeg";
  if (matchesText(bytes, 0, "GIF87a") || matchesText(bytes, 0, "GIF89a")) return "image/gif";
  if (isWebp(bytes)) return "image/webp";
  if (isBmp(bytes)) return "image/bmp";
  if (isAvif(bytes)) return "image/avif";
  return null;
}

function isWebp(bytes: Uint8Array): boolean {
  return matchesText(bytes, 0, "RIFF") && matchesText(bytes, 8, "WEBP");
}

function isBmp(bytes: Uint8Array): boolean {
  if (!matchesText(bytes, 0, "BM") || bytes.length < 18) return false;
  const headerSize = readUint32LE(bytes, 14);
  return headerSize !== null && BMP_DIB_HEADER_SIZES.has(headerSize) && bytes.length >= 14 + headerSize;
}

function isAvif(bytes: Uint8Array): boolean {
  if (!matchesText(bytes, 4, "ftyp")) return false;
  const boxSize = readUint32BE(bytes, 0);
  if (boxSize === null || boxSize < 16) return false;
  const end = Math.min(boxSize, bytes.length);
  if (isAvifBrand(bytes, 8)) return true;
  for (let offset = 16; offset + 4 <= end; offset += 4) {
    if (isAvifBrand(bytes, offset)) return true;
  }
  return false;
}

function isAvifBrand(bytes: Uint8Array, offset: number): boolean {
  return matchesText(bytes, offset, "avif") || matchesText(bytes, offset, "avis");
}

function startsWithBytes(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix[index]) return false;
  }
  return true;
}

function matchesText(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

function readUint32LE(bytes: Uint8Array, offset: number): number | null {
  if (bytes.length < offset + 4) return null;
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

function readUint32BE(bytes: Uint8Array, offset: number): number | null {
  if (bytes.length < offset + 4) return null;
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}
