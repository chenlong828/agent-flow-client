/** 读取窗口的文本/二进制判定；截断时最多丢弃尾部 3 字节以落到 UTF-8 字符边界。 */
export function decodeText(
  buffer: Buffer,
  truncated: boolean,
): { content: string | null; encoding: "utf-8" | null; binary: boolean } {
  if (buffer.includes(0)) return binaryContent();
  const maxTrim = truncated ? 3 : 0;
  for (let trim = 0; trim <= maxTrim; trim += 1) {
    const end = buffer.length - trim;
    if (end < 0) break;
    const decoded = tryDecode(buffer.subarray(0, end));
    if (decoded !== null) return { content: decoded, encoding: "utf-8", binary: false };
  }
  return binaryContent();
}

function tryDecode(bytes: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function binaryContent(): { content: null; encoding: null; binary: true } {
  return { content: null, encoding: null, binary: true };
}
