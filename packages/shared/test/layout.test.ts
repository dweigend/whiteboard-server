import { expect, test } from "bun:test";
import {
  type LayoutDiagnostic,
  type LiveElement,
  contentBounds,
  diagnoseLayout,
  elementBounds,
  layoutDiagnostic,
} from "../src";

function shape(id: string, fields: Partial<LiveElement> = {}): LiveElement {
  return {
    id,
    type: "rectangle",
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    version: 1,
    versionNonce: 0,
    isDeleted: false,
    ...fields,
  };
}

test("layout diagnoses broken arrows and overflowing labels with stable sibling pairs", () => {
  const elements = [
    shape("a", { frameId: "frame" }),
    shape("b", { x: 10, frameId: "frame" }),
    shape("sliver", { x: 99, frameId: "frame" }),
    shape("outside"),
    shape("frame", { type: "frame" }),
    shape("line", { type: "line", frameId: "frame" }),
    shape("arrow", { type: "arrow", startBinding: { elementId: "missing" } }),
    shape("label", {
      type: "text",
      frameId: "frame",
      containerId: "a",
      text: "Wide".repeat(12),
      fontSize: 20,
      fontFamily: 2,
      lineHeight: 1.15,
    }),
  ];
  const expected: LayoutDiagnostic[] = [
    { type: "broken_arrow_reference", elementId: "arrow", endpoint: "start" },
    { type: "text_overflow", elementId: "label", containerId: "a" },
    { type: "overlap", elementIds: ["a", "b"] },
  ];
  expect(layoutDiagnostic.array().parse(diagnoseLayout(elements))).toEqual(expected);
  expect(diagnoseLayout(elements.reverse())).toEqual(expected);
  expect(diagnoseLayout(elements, new Set(["a"]))).toEqual(expected.slice(1));
  expect(diagnoseLayout(elements, new Set(["b"]))).toEqual(expected.slice(2));
  expect(diagnoseLayout(elements, new Set(["outside"]))).toEqual([]);
  expect(diagnoseLayout(Array.from({ length: 60 }, (_, i) => shape(`box-${i}`)))).toHaveLength(50);
});

test("bounds account for negative points and rotation in board coordinates", () => {
  const arrow = shape("arrow", {
    type: "arrow",
    x: 10,
    y: 20,
    width: 50,
    height: 12,
    points: [
      [0, 0],
      [-50, -12],
    ],
  });
  const box = shape("box", {
    x: 10,
    y: 20,
    width: 40,
    height: 20,
    angle: Math.PI / 2,
  });
  expect(elementBounds(arrow)).toEqual({ x: -40, y: 8, width: 50, height: 12 });
  const rotated = elementBounds(box);
  expect(rotated.x).toBeCloseTo(20);
  expect(rotated.y).toBeCloseTo(10);
  expect(rotated.width).toBeCloseTo(20);
  expect(rotated.height).toBeCloseTo(40);
  expect(contentBounds([arrow, box])).toEqual({ x: -40, y: 8, width: 80, height: 42 });
  expect(contentBounds([])).toBeNull();
});
