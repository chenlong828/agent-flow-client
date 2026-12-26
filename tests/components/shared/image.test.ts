import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  MAX_PREVIEW_IMAGE_BYTES,
  PREVIEW_IMAGE_MEDIA_TYPES,
  detectPreviewImageMediaType,
  type PreviewImageMediaType,
} from "../../../src/components/shared/image.ts";

const FIXTURES = join(import.meta.dir, "../../fixtures/image-preview");

async function fixtureBytes(name: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await Bun.file(join(FIXTURES, name)).arrayBuffer());
}

function ascii(value: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(value) as Uint8Array<ArrayBuffer>;
}

function avifBox(majorBrand: string, compatibleBrands: string[] = []): Uint8Array<ArrayBuffer> {
  const boxSize = 16 + compatibleBrands.length * 4;
  const bytes = new Uint8Array(boxSize);
  new DataView(bytes.buffer).setUint32(0, boxSize, false);
  bytes.set(ascii("ftyp"), 4);
  bytes.set(ascii(majorBrand), 8);
  compatibleBrands.forEach((brand, index) => bytes.set(ascii(brand), 16 + index * 4));
  return bytes;
}

describe("图片预览共享规则：魔数识别", () => {
  test("TC-IMG-001 六种真实图片与白名单常量", async () => {
    const expected: [string, PreviewImageMediaType][] = [
      ["pixel.png", "image/png"],
      ["pixel.jpg", "image/jpeg"],
      ["pixel.gif", "image/gif"],
      ["pixel.webp", "image/webp"],
      ["pixel.bmp", "image/bmp"],
      ["pixel.avif", "image/avif"],
    ];
    for (const [name, mediaType] of expected) {
      expect(detectPreviewImageMediaType(await fixtureBytes(name))).toBe(mediaType);
    }
    expect([...PREVIEW_IMAGE_MEDIA_TYPES]).toEqual(expected.map(([, mediaType]) => mediaType));
    expect(MAX_PREVIEW_IMAGE_BYTES).toBe(8388608);
  });

  test("TC-IMG-002 文本伪装、SVG、PDF、ZIP 均不识别", async () => {
    for (const name of ["not-image.png", "vector.svg", "document.pdf", "archive.zip.bin"]) {
      expect(detectPreviewImageMediaType(await fixtureBytes(name))).toBeNull();
    }
  });

  test("TC-IMG-003 BMP DIB 头、AVIF brand 与截断头", () => {
    const bmp = new Uint8Array(54);
    bmp.set(ascii("BM"), 0);
    new DataView(bmp.buffer).setUint32(14, 40, true);
    expect(detectPreviewImageMediaType(bmp)).toBe("image/bmp");

    const invalidBmp = new Uint8Array(54);
    invalidBmp.set(ascii("BM"), 0);
    new DataView(invalidBmp.buffer).setUint32(14, 16, true);
    expect(detectPreviewImageMediaType(invalidBmp)).toBeNull();

    const shortBmp = new Uint8Array(20);
    shortBmp.set(ascii("BM"), 0);
    new DataView(shortBmp.buffer).setUint32(14, 124, true);
    expect(detectPreviewImageMediaType(shortBmp)).toBeNull();

    expect(detectPreviewImageMediaType(avifBox("avif", ["mif1"]))).toBe("image/avif");
    expect(detectPreviewImageMediaType(avifBox("mif1", ["avif", "miaf"]))).toBe("image/avif");
    expect(detectPreviewImageMediaType(avifBox("avis"))).toBe("image/avif");
    expect(detectPreviewImageMediaType(avifBox("heic", ["mif1", "heic"]))).toBeNull();

    const notFtyp = avifBox("avif");
    notFtyp.set(ascii("meta"), 4);
    expect(detectPreviewImageMediaType(notFtyp)).toBeNull();

    expect(detectPreviewImageMediaType(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    expect(detectPreviewImageMediaType(ascii("RIFF0000NOPE"))).toBeNull();
    expect(detectPreviewImageMediaType(new Uint8Array([0xff, 0xd8]))).toBeNull();
  });
});
