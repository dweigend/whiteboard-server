import { z } from "zod";

const vector = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  z: z.number().finite().optional(),
});
export type Vector = z.output<typeof vector>;
const legacy = z.array(vector);
const segment = z.object({ points: z.unknown(), path: z.unknown(), dim: z.unknown() });

function half(bits: number) {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >>> 10) & 31;
  const mantissa = bits & 1023;
  if (exponent === 31) return Number.NaN;
  if (exponent === 0) return sign * mantissa * 2 ** -24;
  return sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
}

function decode(path: unknown, dimension: unknown): Vector[] | undefined {
  // Missing dim denotes the original three-component encoding, including segment zero.
  const dim = dimension === undefined ? 3 : dimension;
  if (
    (dim !== 2 && dim !== 3) ||
    typeof path !== "string" ||
    !/^[A-Za-z0-9+/_-]+={0,2}$/.test(path) ||
    path.replace(/=+$/, "").length % 4 === 1
  )
    return;
  const bytes = Buffer.from(path, "base64");
  const stride = dim * 2;
  const header = stride * 2;
  if (bytes.length < header || (bytes.length - header) % stride !== 0) return;
  let x = bytes.readFloatLE(0);
  let y = bytes.readFloatLE(4);
  let z = dim === 3 ? bytes.readFloatLE(8) : 0.5;
  const points = [{ x, y, z }];
  for (let offset = header; offset < bytes.length; offset += stride) {
    x += half(bytes.readUInt16LE(offset));
    y += half(bytes.readUInt16LE(offset + 2));
    if (dim === 3) z += half(bytes.readUInt16LE(offset + 4));
    points.push({ x, y, z });
  }
  if (
    points.every(({ x, y, z }) => Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z))
  ) {
    return points;
  }
}

export function drawPoints(input: unknown) {
  const segments: unknown[] = Array.isArray(input) ? input : [];
  const points: Vector[] = [];
  let undecodable = 0;
  let legacyFallback = 0;
  for (const raw of segments) {
    const part = segment.safeParse(raw).data;
    const decoded = part && decode(part.path, part.dim);
    const fallback = part && legacy.safeParse(part.points).data;
    const next = decoded ?? fallback;
    if (!next?.length) {
      undecodable++;
      continue;
    }
    if (!decoded && part?.path !== undefined) legacyFallback++;
    for (const point of next) points.push(point);
  }
  return { points, undecodable, legacyFallback };
}
