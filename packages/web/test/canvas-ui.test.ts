import { expect, test } from "bun:test";
import { placeBeside } from "../src/floating";
import { referenceName, withReference } from "../src/references";

const area = { left: 12, top: 68, right: 1000, bottom: 700 };
const card = { width: 320, height: 200 };
const at = (left: number, top: number, width = 28, height = 28) => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
});

test("a card opens beside its target, on the first side with room", () => {
  expect(placeBeside(at(300, 200), card, area)).toEqual({ left: 340, top: 200 });
  expect(placeBeside(at(900, 200), card, area)).toEqual({ left: 568, top: 200 });
  // Too wide for both sides, so the card goes below and then above.
  expect(placeBeside(at(200, 100, 600, 100), card, area)).toEqual({ left: 340, top: 212 });
  expect(placeBeside(at(200, 400, 600, 200), card, area)).toEqual({ left: 340, top: 188 });
});

test("a card never leaves the free area", () => {
  for (const target of [
    at(-5000, -5000),
    at(5000, 5000),
    at(0, 0, 2000, 2000),
    at(300, -500),
    at(300, 690),
  ]) {
    const { left, top } = placeBeside(target, card, area);
    expect(left).toBeGreaterThanOrEqual(area.left);
    expect(top).toBeGreaterThanOrEqual(area.top);
    expect(left + card.width).toBeLessThanOrEqual(area.right);
    expect(top + card.height).toBeLessThanOrEqual(area.bottom);
  }
});

test("changing a reference keeps all other data of the frame", () => {
  const data = { note: "keep", whiteboard: { origin: "task", ref: { role: "layout" } } };
  const changed = withReference(data, { role: "style", label: "Warm" });
  expect(changed).toEqual({
    note: "keep",
    whiteboard: { origin: "task", ref: { role: "style", label: "Warm" } },
  });
  expect(withReference(changed, undefined)).toEqual({
    note: "keep",
    whiteboard: { origin: "task" },
  });
  expect(data.whiteboard.ref).toEqual({ role: "layout" });
  expect(withReference(undefined, { role: "palette" })).toEqual({
    whiteboard: { ref: { role: "palette" } },
  });
});

test("a badge names what its frame is for", () => {
  expect(referenceName("style")).toBe("Style reference");
  expect(referenceName("reference")).toBe("Reference");
});
