import { z } from "zod";

export const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const counter = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER - 1);

export const elementType = z.enum([
  "rectangle",
  "diamond",
  "ellipse",
  "text",
  "line",
  "arrow",
  "freedraw",
  "image",
  "frame",
  "magicframe",
  "embeddable",
  "iframe",
]);

const coordinate = z.number().finite();
export const bounds = z.object({
  x: coordinate,
  y: coordinate,
  width: coordinate.nonnegative(),
  height: coordinate.nonnegative(),
});
export type Bounds = z.infer<typeof bounds>;
