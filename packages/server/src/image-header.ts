import { HttpError } from "./errors";

export const HEADER_LIMIT = 1024 * 1024;
const pixels = 40_000_000;
const jpegSof = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function jpegDimensions(data: Buffer): [number, number] | undefined {
  for (let offset = 2; offset + 4 <= data.length; ) {
    if (data[offset++] !== 0xff) return;
    while (data[offset] === 0xff) offset++;
    const marker = data[offset++];
    if (marker === undefined || marker === 0xda || marker === 0xd9 || offset + 2 > data.length)
      return;
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length) return;
    if (jpegSof.has(marker) && length >= 8) {
      return [data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3)];
    }
    offset += length;
  }
}

function webpDimensions(data: Buffer): [number, number] | undefined {
  const format = data.toString("ascii", 12, 16);
  if (format === "VP8X" && data.readUInt32LE(16) >= 10) {
    return [1 + data.readUIntLE(24, 3), 1 + data.readUIntLE(27, 3)];
  }
  if (format === "VP8L" && data[20] === 0x2f && data.readUInt32LE(16) >= 5) {
    const packed = data.readUInt32LE(21);
    return [1 + (packed & 0x3fff), 1 + ((packed >>> 14) & 0x3fff)];
  }
  if (format === "VP8 " && data.readUInt32LE(16) >= 10 && data.readUIntBE(23, 3) === 0x9d012a) {
    return [data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff];
  }
}

function svgDimensions(data: Buffer, size: number): [number, number] | undefined {
  if (size > HEADER_LIMIT) return;
  const text = data
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trim();
  if (text.includes("\0") || text.includes("\uFFFD") || /<!\s*(DOCTYPE|ENTITY)/i.test(text)) return;
  const xml = text.replace(/^(?:<\?xml\s[^?]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*/, "");
  const root = /^<svg(?=\s|\/?>)((?:[^"'>]|"[^"]*"|'[^']*')*)>/.exec(xml);
  if (!root || root[1] === undefined) return;
  const attributes = root[1];
  const stack = /\/\s*$/.test(attributes) ? [] : ["svg"];
  const tag =
    /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([^\s<>/=?!"']+)((?:[^"'<>]|"[^"]*"|'[^']*')*)>/y;
  let end = root[0].length;
  while (stack.length) {
    tag.lastIndex = xml.indexOf("<", end);
    if (tag.lastIndex === -1) return;
    const match = tag.exec(xml);
    if (!match) return;
    end = tag.lastIndex;
    const [, closing, name, tail] = match;
    if (!name || tail === undefined) continue;
    if (closing) {
      if (tail.trim() || stack.pop() !== name) return;
    } else if (!/\/\s*$/.test(tail)) {
      stack.push(name);
    }
  }
  if (end !== xml.length) return;
  const attrs = new Map<string, string>();
  const attrPattern = /([^\s=/>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (let m = attrPattern.exec(attributes); m !== null; m = attrPattern.exec(attributes)) {
    const key = m[1];
    const value = m[2] ?? m[3];
    if (key && value !== undefined && !attrs.has(key)) attrs.set(key, value);
  }
  const read = (name: string) => attrs.get(name);
  const xmlns = read("xmlns");
  if (xmlns !== undefined && xmlns !== "http://www.w3.org/2000/svg") return;
  const view = read("viewBox")
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  const dimension = (name: string, fallback?: number) => {
    const value = read(name);
    if (value === undefined || /^\d+(?:\.\d+)?%$/.test(value)) return fallback;
    return /^\d+(?:\.\d+)?(?:px)?$/.test(value) ? Number.parseFloat(value) : undefined;
  };
  const width = dimension("width", view?.length === 4 ? view[2] : undefined);
  const height = dimension("height", view?.length === 4 ? view[3] : undefined);
  if (width !== undefined && height !== undefined) return [Math.ceil(width), Math.ceil(height)];
}

export function sniffImage(data: Buffer, size: number) {
  let mime: string;
  let dims: [number, number] | undefined;
  const signature = data.toString("ascii", 0, 6);
  if (
    data.length >= 33 &&
    data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    data.readUInt32BE(8) === 13 &&
    data.toString("ascii", 12, 16) === "IHDR"
  ) {
    mime = "image/png";
    dims = [data.readUInt32BE(16), data.readUInt32BE(20)];
  } else if (data[0] === 0xff && data[1] === 0xd8) {
    mime = "image/jpeg";
    dims = jpegDimensions(data);
  } else if (data.length >= 13 && (signature === "GIF87a" || signature === "GIF89a")) {
    mime = "image/gif";
    dims = [data.readUInt16LE(6), data.readUInt16LE(8)];
  } else if (
    data.length >= 30 &&
    data.toString("ascii", 0, 4) === "RIFF" &&
    data.toString("ascii", 8, 12) === "WEBP" &&
    data.readUInt32LE(4) + 8 === size
  ) {
    mime = "image/webp";
    dims = webpDimensions(data);
  } else {
    mime = "image/svg+xml";
    dims = svgDimensions(data, size);
  }
  if (!dims || dims.some((value) => !Number.isSafeInteger(value) || value <= 0)) {
    throw new HttpError(400, "Unsupported image or invalid image header");
  }
  const [width, height] = dims;
  if (width * height > pixels) throw new HttpError(413, "Image exceeds 40 megapixels");
  return { mime, width, height };
}
