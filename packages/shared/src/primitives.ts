import { z } from "zod";

export const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const counter = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER - 1);
