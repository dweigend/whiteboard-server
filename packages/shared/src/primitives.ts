import { z } from "zod";

export const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const origin = id;
export function noInlineBase64(value: string) {
  if (!/;base64,/i.test(value)) return true;
  let inDataUri = false;
  for (const [token] of value.matchAll(/data:|;base64,|[,\s]+/gi)) {
    if (inDataUri && token.startsWith(";")) return false;
    inDataUri = token.toLowerCase() === "data:";
  }
  return true;
}
export const shortText = z
  .string()
  .max(128)
  .refine(noInlineBase64, "Inline Base64 data is forbidden");
export const referenceFrameMeta = z
  .object({
    role: z.enum(["style", "layout", "palette", "reference"]),
    label: shortText.optional(),
  })
  .strict();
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
