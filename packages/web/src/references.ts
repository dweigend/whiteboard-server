import type { referenceFrameMeta } from "@whiteboard/shared";

export type Reference = ReturnType<typeof referenceFrameMeta.parse>;

export const referenceRoles = [
  { value: "style", label: "Style" },
  { value: "layout", label: "Layout" },
  { value: "palette", label: "Palette" },
  { value: "reference", label: "General" },
] as const;

export const referenceName = (role: Reference["role"]) =>
  role === "reference" ? "Reference" : `${role.charAt(0).toUpperCase()}${role.slice(1)} reference`;

/** Sets or removes the reference and keeps everything else, such as an origin. */
export function withReference(
  customData: Record<string, unknown> | undefined,
  reference: Reference | undefined,
): Record<string, unknown> {
  const { ref, ...whiteboard } = (customData?.whiteboard ?? {}) as Record<string, unknown>;
  return { ...customData, whiteboard: reference ? { ...whiteboard, ref: reference } : whiteboard };
}
