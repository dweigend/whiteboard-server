import {
  type LiveElement,
  brokenReferences,
  liveElement,
  repairReferences,
} from "@whiteboard/shared";
import { z } from "zod";
import { type ImportAsset, assetResolver } from "./assets";
import { type Vector, drawPoints } from "./draw";
import { type ParsedDocument, type SourceRecord, ZipDecompressionLimitError, hash } from "./parser";

type Point = [number, number];
type Placement = {
  page: string;
  origin: Point;
  angle: number;
  groups: string[];
  frames: string[];
  order: string[];
  opacity: number;
  locked: boolean;
};

export type MappingIssue = {
  sourceId: string;
  sourceType: string;
  boardSourceId?: string;
  kind: "skipped" | "approximation";
  code: string;
  detail?: string;
};

export type ConvertedBoard = {
  sourceId: string;
  slug: string;
  name: string;
  elements: LiveElement[];
  sourceShapes: Record<string, number>;
  elementTypes: Record<string, number>;
  sources: Record<string, string[]>;
};

export type Conversion = {
  project: { sourceId: string; slug: string; name: string };
  boards: ConvertedBoard[];
  assets: Map<string, ImportAsset>;
  report: {
    issues: MappingIssue[];
    assetRecords: number;
    resolvedAssetRecords: number;
    assetBytes: number;
    elementValidation: { passed: number; failed: number };
  };
};

export function stableId(kind: string, ...parts: string[]) {
  return `${kind}-${hash(JSON.stringify(parts)).slice(0, 40)}`;
}

const palette: Record<string, string> = {
  black: "#1d1d1d",
  grey: "#9fa8b2",
  white: "#ffffff",
  violet: "#ae3ec9",
  "light-violet": "#e599f7",
  blue: "#4263eb",
  "light-blue": "#4dabf7",
  yellow: "#f59f00",
  orange: "#f76707",
  green: "#099268",
  "light-green": "#40c057",
  red: "#e03131",
  "light-red": "#ff8787",
};

const fontSizes: Record<string, number> = { s: 18, m: 24, l: 36, xl: 44 };
const strokes: Record<string, number> = { s: 2, m: 3.5, l: 5, xl: 10 };
const fonts: Record<string, number> = { draw: 1, sans: 2, mono: 3, serif: 2 };
const arrowheads: Record<string, string> = {
  arrow: "arrow",
  triangle: "triangle",
  square: "diamond",
  diamond: "diamond",
  inverted: "triangle_outline",
  dot: "dot",
  pipe: "bar",
};
const pointRecord = z.object({ x: z.number().finite(), y: z.number().finite() });
const number = (value: unknown, fallback = 0) =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;
const positive = (value: unknown, fallback = 1) => Math.max(0.01, number(value, fallback));
const clamp = (value: number, lower: number, upper: number) =>
  Math.max(lower, Math.min(upper, value));
const str = (value: unknown, fallback = "") => (typeof value === "string" ? value : fallback);
const name = (value: unknown, fallback: string) =>
  str(value).trim().slice(0, 128).trim() || fallback;
const color = (value: unknown) => palette[str(value)] ?? palette.black ?? "#1d1d1d";
const rotate = ([x, y]: Point, angle: number): Point => [
  x * Math.cos(angle) - y * Math.sin(angle),
  x * Math.sin(angle) + y * Math.cos(angle),
];
const add = ([x, y]: Point, [dx, dy]: Point): Point => [x + dx, y + dy];
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const richNode = z.object({
  type: z.string().optional(),
  text: z.string().optional(),
  content: z.array(z.unknown()).optional(),
});

export function flattenRichText(value: unknown, fallback = ""): string {
  function walk(raw: unknown, depth: number): string {
    if (depth > 64) return "";
    const node = richNode.safeParse(raw).data;
    if (!node) return "";
    if (node.type === "hardBreak") return "\n";
    if (node.text !== undefined) return node.text;
    return (node.content ?? [])
      .map((child) => walk(child, depth + 1))
      .join(node.type === "paragraph" || node.type === "heading" ? "" : "\n");
  }
  return walk(value, 0) || fallback;
}

function placements(records: Map<string, SourceRecord>) {
  const cache = new Map<string, Placement | null>();
  return function place(id: string): Placement | null {
    const ancestry: SourceRecord[] = [];
    const visited = new Set<string>();
    let cursor: string | undefined = id;
    let result: Placement | null = null;
    // Walk upwards iteratively so a deep hierarchy cannot overflow the call stack.
    while (cursor) {
      const memo = cache.get(cursor);
      if (memo !== undefined) {
        result = memo;
        break;
      }
      const node = records.get(cursor);
      if (!node || visited.has(cursor)) break;
      if (node.typeName === "page") {
        result = {
          page: cursor,
          origin: [0, 0],
          angle: 0,
          groups: [],
          frames: [],
          order: [],
          opacity: 1,
          locked: false,
        };
        cache.set(cursor, result);
        break;
      }
      if (node.typeName !== "shape") break;
      visited.add(cursor);
      ancestry.push(node);
      cursor = node.parentId;
    }
    for (const node of ancestry.reverse()) {
      if (result) {
        const parent = node.parentId ? records.get(node.parentId) : undefined;
        result = {
          page: result.page,
          origin: add(result.origin, rotate([node.x ?? 0, node.y ?? 0], result.angle)),
          angle: result.angle + (node.rotation ?? 0),
          groups: parent?.type === "group" ? [parent.id, ...result.groups] : result.groups,
          frames: parent?.type === "frame" ? [parent.id, ...result.frames] : result.frames,
          order: [...result.order, node.index ?? "", node.id],
          opacity: result.opacity * clamp(node.opacity ?? 1, 0, 1),
          locked: result.locked || !!node.isLocked,
        };
      }
      cache.set(node.id, result);
    }
    return result;
  };
}

function compareOrder(a: string[], b: string[]) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const diff = compare(a[i] ?? "", b[i] ?? "");
    if (diff) return diff;
  }
  return a.length - b.length;
}

function rendererPosition(origin: Point, angle: number, width: number, height: number) {
  const [dx, dy] = rotate([width / 2, height / 2], angle);
  return { x: origin[0] + dx - width / 2, y: origin[1] + dy - height / 2, width, height };
}

function boundsOf(points: Point[]) {
  const first = points[0] ?? [0, 0];
  let [left, top] = first;
  let [right, bottom] = first;
  for (const [x, y] of points) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  return { left, top, width: right - left, height: bottom - top };
}

function linearGeometry(points: Point[], origin: Point) {
  const first = points[0] ?? [0, 0];
  const { width, height } = boundsOf(points);
  return {
    x: origin[0] + first[0],
    y: origin[1] + first[1],
    angle: 0,
    width,
    height,
    points: points.map(([x, y]): Point => [x - first[0], y - first[1]]),
  };
}

function textElement(
  base: LiveElement,
  text: string,
  props: SourceRecord["props"],
  containerId: string | null,
) {
  const fontSize = (fontSizes[str(props.size)] ?? 24) * positive(props.scale);
  const align = containerId ? str(props.align, "middle") : str(props.textAlign);
  const vertical = str(props.verticalAlign);
  return {
    ...base,
    type: "text" as const,
    text,
    originalText: text,
    fontSize,
    fontFamily: fonts[str(props.font)] ?? 2,
    lineHeight: 1.25,
    textAlign: /^(center|middle)$/.test(align)
      ? "center"
      : align === "end" || align === "right"
        ? "right"
        : "left",
    verticalAlign: vertical === "end" ? "bottom" : vertical === "start" ? "top" : "middle",
    autoResize: !containerId && props.autoSize !== false,
    strokeColor: color(props.labelColor ?? props.color),
    backgroundColor: "transparent",
    containerId,
  };
}

function textDimensions(text: string, props: SourceRecord["props"]) {
  const lines = text.split("\n");
  const size = fontSizes[str(props.size)] ?? 24;
  let longest = 1;
  for (const line of lines) longest = Math.max(longest, [...line].length);
  return {
    width: Math.max(positive(props.w, 0), props.autoSize === false ? 0 : longest * size * 0.55),
    height: positive(props.h, lines.length * size * 1.25),
  };
}

function bindingGeometry(target: LiveElement, anchor: Vector, from: Point, exact: boolean) {
  const width = positive(target.width);
  const height = positive(target.height);
  const angle = number(target.angle);
  const center: Point = [number(target.x) + width / 2, number(target.y) + height / 2];
  const fx = clamp(anchor.x, 0, 1);
  const fy = clamp(anchor.y, 0, 1);
  const [ax, ay] = [(fx - 0.5) * width, (fy - 0.5) * height];
  const local = rotate([from[0] - center[0], from[1] - center[1]], -angle);
  const dx = (local[0] - ax) / (width / 2);
  const dy = (local[1] - ay) / (height / 2);
  const norm =
    target.type === "ellipse"
      ? Math.hypot(dx, dy)
      : target.type === "diamond"
        ? Math.abs(dx) + Math.abs(dy)
        : Math.max(Math.abs(dx), Math.abs(dy));
  const point: Point = exact
    ? [ax, ay]
    : norm > 0
      ? [(dx / norm) * (width / 2), (dy / norm) * (height / 2)]
      : [ax, ay];
  return { point: add(center, rotate(point, angle)), focus: 0, gap: exact ? 0 : 1 };
}

function counts<T>(values: Iterable<T>, key: (value: T) => string) {
  const result = new Map<string, number>();
  for (const value of values) {
    const k = key(value);
    result.set(k, (result.get(k) ?? 0) + 1);
  }
  return Object.fromEntries([...result].sort(([a], [b]) => compare(a, b)));
}

type PlacedShape = { row: SourceRecord; placement: Placement };
type ReportIssue = (
  row: SourceRecord,
  kind: MappingIssue["kind"],
  code: string,
  boardSourceId?: string,
  detail?: string,
) => void;

function shapeContext(
  { row, placement }: PlacedShape,
  sourceId: string,
  issue: ReportIssue,
  addElement: (row: SourceRecord, element: LiveElement) => boolean,
) {
  const { props, type } = row;
  const eid = (id: string) => stableId("el", sourceId, id);
  const noteIssue = (code: string, detail?: string) =>
    issue(row, "approximation", code, placement.page, detail);
  const skip = (code: string, detail?: string) =>
    issue(row, "skipped", code, placement.page, detail);
  const { origin, angle, groups, frames, opacity, locked } = placement;
  const text = flattenRichText(props.richText, str(props.text));
  const scale = positive(props.scale);
  const frameId = frames[0] && type !== "frame" ? eid(frames[0]) : null;
  const width =
    positive(props.w, type === "note" ? 200 : 100) *
    (type === "image" || type === "frame" ? 1 : scale);
  const height =
    positive(number(props.h, type === "note" ? 200 : 100) + number(props.growY)) *
    (type === "image" || type === "frame" ? 1 : scale);
  const id = eid(row.id);
  const base: LiveElement = {
    id,
    type: "rectangle",
    isDeleted: false,
    version: 1,
    versionNonce: 0,
    ...rendererPosition(origin, angle, width, height),
    angle,
    frameId,
    groupIds: groups.map((group) => stableId("group", sourceId, group)),
    strokeColor: color(props.color),
    backgroundColor: props.fill && props.fill !== "none" ? color(props.color) : "transparent",
    fillStyle: props.fill === "pattern" ? "hachure" : "solid",
    strokeWidth: (strokes[str(props.size)] ?? 2) * scale,
    strokeStyle: props.dash === "dashed" || props.dash === "dotted" ? props.dash : "solid",
    roughness: props.dash === "draw" ? 1 : 0,
    opacity: Math.round(opacity * 100),
    seed: Number.parseInt(id.slice(-7), 16),
    roundness: null,
    locked,
    link: null,
    updated: 0,
    boundElements: null,
  };
  if (frames.length && type === "frame")
    noteIssue("nested-frame", "Nested frame membership is unavailable");
  if (typeof props.url === "string" && props.url) noteIssue("shape-link");
  if (props.richText !== undefined && text) noteIssue("rich-text-plaintext");
  return {
    props,
    type,
    origin,
    angle,
    text,
    scale,
    width,
    height,
    base,
    noteIssue,
    skip,
    addElement: (element: LiveElement) => addElement(row, element),
    labelId: () => stableId("label", sourceId, row.id),
  };
}

type ShapeContext = ReturnType<typeof shapeContext>;
type ImageAssetLookup = (id: string) => Promise<ImportAsset | undefined>;

function convertGeoOrNote(shape: ShapeContext) {
  const {
    props,
    type,
    width,
    height,
    scale,
    text,
    base,
    origin,
    angle,
    noteIssue,
    addElement,
    labelId,
  } = shape;
  const geo = str(props.geo, "rectangle");
  const mapped = geo === "ellipse" || geo === "diamond" ? geo : "rectangle";
  if (type === "geo" && mapped !== geo) noteIssue("geo-fallback", geo);
  if (type === "note") noteIssue("sticky-style");
  const box =
    type === "note" ? { ...base, strokeColor: "#e9c34b", backgroundColor: "#fff3a3" } : base;
  if (addElement({ ...box, type: mapped }) && text) {
    const metrics = textDimensions(text, { ...props, w: undefined, h: undefined });
    const labelWidth = Math.min(width * 0.9, metrics.width * scale);
    const labelHeight = Math.min(height * 0.9, metrics.height * scale);
    const padX = Math.min(8 * scale, (width - labelWidth) / 2);
    const padY = Math.min(8 * scale, (height - labelHeight) / 2);
    const align = str(props.align, "middle");
    const vertical = str(props.verticalAlign, "middle");
    const x =
      align === "start"
        ? padX
        : align === "end"
          ? width - labelWidth - padX
          : (width - labelWidth) / 2;
    const y =
      vertical === "start"
        ? padY
        : vertical === "end"
          ? height - labelHeight - padY
          : (height - labelHeight) / 2;
    addElement(
      textElement(
        {
          ...base,
          id: labelId(),
          ...rendererPosition(add(origin, rotate([x, y], angle)), angle, labelWidth, labelHeight),
        },
        text,
        props,
        base.id,
      ),
    );
  }
}

function convertText(shape: ShapeContext) {
  const { props, text, scale, base, origin, angle, noteIssue, addElement } = shape;
  const dimensions = textDimensions(text, props);
  if (props.h === undefined)
    noteIssue("text-metrics", "Height estimated without source font metrics");
  addElement(
    textElement(
      {
        ...base,
        ...rendererPosition(origin, angle, dimensions.width * scale, dimensions.height * scale),
      },
      text,
      props,
      null,
    ),
  );
}

function convertFrame(shape: ShapeContext) {
  const { props, base, angle, noteIssue, addElement } = shape;
  if (angle !== 0) noteIssue("frame-rotation", "Target frame outline rendering may differ");
  addElement({
    ...base,
    type: "frame",
    frameId: null,
    name: typeof props.name === "string" ? props.name : null,
  });
}

async function convertImage(
  shape: ShapeContext,
  resolveImageAsset: ImageAssetLookup,
  assets: Map<string, ImportAsset>,
) {
  const { props, base, noteIssue, skip, addElement } = shape;
  if (props.crop != null) noteIssue("image-crop");
  const asset = await resolveImageAsset(str(props.assetId));
  if (!asset) {
    skip("missing-image-asset", str(props.assetId));
    return;
  }
  if (
    addElement({
      ...base,
      type: "image",
      fileId: asset.hash,
      status: "saved",
      scale: [props.flipX ? -1 : 1, props.flipY ? -1 : 1],
      crop: null,
    })
  ) {
    assets.set(asset.hash, asset);
  }
}

function convertDraw(shape: ShapeContext) {
  const { props, scale, base, origin, angle, noteIssue, skip, addElement } = shape;
  const result = drawPoints(props.segments);
  if (!result.points.length) {
    skip("unsupported-draw-path");
    return;
  }
  if (result.undecodable || result.legacyFallback)
    noteIssue(
      "draw-path-fallback",
      `${result.undecodable} missing segments, ${result.legacyFallback} legacy fallbacks`,
    );
  if (props.isClosed && props.fill !== "none") noteIssue("draw-fill");
  const path = result.points.map(({ x, y }) =>
    rotate([x * scale * number(props.scaleX, 1), y * scale * number(props.scaleY, 1)], angle),
  );
  const simulatePressure = !props.isPen || result.points.some(({ z }) => z === undefined);
  addElement({
    ...base,
    ...linearGeometry(path, origin),
    type: "freedraw",
    simulatePressure,
    pressures: simulatePressure ? [] : result.points.map(({ z }) => clamp(z ?? 0.5, 0, 1)),
    lastCommittedPoint: null,
  });
}

function convertArrow(
  shape: ShapeContext,
  bindings: SourceRecord[],
  elements: Map<string, LiveElement>,
  sourceId: string,
) {
  const { props, text, scale, base, origin, angle, noteIssue, addElement, labelId } = shape;
  const start = pointRecord.safeParse(props.start).data ?? { x: 0, y: 0 };
  const end = pointRecord.safeParse(props.end).data ?? { x: 100, y: 0 };
  const localStart = rotate([start.x, start.y], angle);
  const localEnd = rotate([end.x, end.y], angle);
  const pointStart = add(origin, localStart);
  const pointEnd = add(origin, localEnd);
  if (props.arrowheadStart === "square" || props.arrowheadEnd === "square") {
    noteIssue("arrowhead-fallback", "Square arrowhead mapped to diamond");
  }
  let arrow: LiveElement = {
    ...base,
    ...linearGeometry([pointStart, pointEnd], [0, 0]),
    type: "arrow",
    startArrowhead: arrowheads[str(props.arrowheadStart)] ?? null,
    endArrowhead: arrowheads[str(props.arrowheadEnd, "arrow")] ?? null,
    startBinding: null,
    endBinding: null,
    elbowed: false,
    lastCommittedPoint: null,
  };
  let mappedStart = pointStart;
  let mappedEnd = pointEnd;
  for (const binding of bindings) {
    const field =
      binding.props.terminal === "start"
        ? "startBinding"
        : binding.props.terminal === "end"
          ? "endBinding"
          : null;
    const target = binding.toId ? elements.get(stableId("el", sourceId, binding.toId)) : undefined;
    if (
      !field ||
      !target ||
      arrow[field] ||
      brokenReferences({ ...arrow, [field]: { elementId: target.id } }, elements).includes(field)
    ) {
      noteIssue("arrow-binding-unavailable", binding.id);
      continue;
    }
    const anchor = pointRecord.safeParse(binding.props.normalizedAnchor).data ?? {
      x: 0.5,
      y: 0.5,
    };
    const { point, ...geometry } = bindingGeometry(
      target,
      anchor,
      field === "startBinding" ? pointEnd : pointStart,
      binding.props.isExact === true,
    );
    arrow = { ...arrow, [field]: { elementId: target.id, ...geometry, fixedPoint: null } };
    if (field === "startBinding") mappedStart = point;
    else mappedEnd = point;
    noteIssue("arrow-binding-anchor", binding.id);
  }
  const path: Point[] = [mappedStart];
  const bend = number(props.bend);
  if (bend || props.kind === "elbow") {
    const dx = mappedEnd[0] - mappedStart[0];
    const dy = mappedEnd[1] - mappedStart[1];
    const distance = Math.hypot(dx, dy) || 1;
    path.push([
      mappedStart[0] + dx / 2 - (dy / distance) * bend,
      mappedStart[1] + dy / 2 + (dx / distance) * bend,
    ]);
    noteIssue("arrow-geometry");
  }
  path.push(mappedEnd);
  if (addElement({ ...arrow, ...linearGeometry(path, [0, 0]) }) && text) {
    const dimensions = textDimensions(text, props);
    const labelWidth = dimensions.width * scale;
    const labelHeight = dimensions.height * scale;
    const position = clamp(number(props.labelPosition, 0.5), 0, 1);
    const center =
      path[1] && path.length === 3 && position === 0.5
        ? path[1]
        : [
            mappedStart[0] + position * (mappedEnd[0] - mappedStart[0]),
            mappedStart[1] + position * (mappedEnd[1] - mappedStart[1]),
          ];
    const centeredOrigin: Point = [
      number(center[0]) - labelWidth / 2,
      number(center[1]) - labelHeight / 2,
    ];
    addElement(
      textElement(
        {
          ...base,
          id: labelId(),
          ...rendererPosition(centeredOrigin, 0, labelWidth, labelHeight),
          angle: 0,
        },
        text,
        props,
        base.id,
      ),
    );
  }
}

async function convertPage(
  page: SourceRecord,
  shapes: PlacedShape[],
  context: {
    sourceId: string;
    projectSourceId: string;
    pageName?: string;
    bindings: Map<string, SourceRecord[]>;
    assets: Map<string, ImportAsset>;
    resolveImageAsset: ImageAssetLookup;
    issue: ReportIssue;
    invalidElement: (row: SourceRecord, detail: string) => void;
  },
): Promise<ConvertedBoard> {
  const {
    sourceId,
    projectSourceId,
    pageName,
    bindings,
    assets,
    resolveImageAsset,
    issue,
    invalidElement,
  } = context;
  const ordered = shapes.sort((a, b) => compareOrder(a.placement.order, b.placement.order));
  const elements = new Map<string, LiveElement>();
  const mappings = new Map<string, string[]>();
  const addElement = (row: SourceRecord, element: LiveElement) => {
    const result = liveElement.safeParse(element);
    if (!result.success) {
      invalidElement(
        row,
        result.error.issues.map(({ path, message }) => `${path.join(".")} ${message}`).join("; "),
      );
      return false;
    }
    elements.set(element.id, result.data);
    const mapped = mappings.get(row.id) ?? [];
    mapped.push(element.id);
    mappings.set(row.id, mapped);
    return true;
  };
  for (const { row, placement } of [
    ...ordered.filter(({ row }) => row.type !== "arrow"),
    ...ordered.filter(({ row }) => row.type === "arrow"),
  ]) {
    if (row.type === "group") continue;
    const shape = shapeContext({ row, placement }, sourceId, issue, addElement);
    switch (row.type) {
      case "geo":
      case "note":
        convertGeoOrNote(shape);
        break;
      case "text":
        convertText(shape);
        break;
      case "frame":
        convertFrame(shape);
        break;
      case "image":
        await convertImage(shape, resolveImageAsset, assets);
        break;
      case "draw":
        convertDraw(shape);
        break;
      case "arrow":
        convertArrow(shape, bindings.get(row.id) ?? [], elements, sourceId);
        break;
      default:
        shape.skip("unsupported-shape");
    }
  }

  for (const el of elements.values()) {
    if (el.frameId && !elements.has(el.frameId)) {
      const row = ordered.find(({ row }) => mappings.get(row.id)?.includes(el.id))?.row;
      if (row) issue(row, "approximation", "frame-unavailable", page.id);
    }
  }
  for (const repaired of repairReferences(elements))
    elements.set(repaired.id, liveElement.parse(repaired));
  const arranged = ordered.flatMap(({ row }) =>
    (mappings.get(row.id) ?? []).flatMap((id) => {
      const element = elements.get(id);
      return element ? [element] : [];
    }),
  );
  return {
    sourceId: page.id,
    slug: stableId("tldraw-page", projectSourceId, sourceId, page.id),
    name: name(pageName ?? page.name, "Untitled page"),
    elements: arranged,
    sourceShapes: counts(
      ordered.map(({ row }) => row),
      (row) => row.type ?? "unknown",
    ),
    elementTypes: counts(arranged, (element) => element.type),
    sources: Object.fromEntries(mappings),
  };
}

function indexDocument(records: Map<string, SourceRecord>, issue: ReportIssue) {
  const place = placements(records);
  const pages: SourceRecord[] = [];
  const shapes = new Map<string, PlacedShape[]>();
  const bindings = new Map<string, SourceRecord[]>();
  for (const row of records.values()) {
    if (row.typeName === "page") pages.push(row);
    if (row.typeName === "shape") {
      const placement = place(row.id);
      if (!placement) {
        issue(row, "skipped", "invalid-parent");
        continue;
      }
      const siblings = shapes.get(placement.page) ?? [];
      siblings.push({ row, placement });
      shapes.set(placement.page, siblings);
    }
    if (row.typeName === "binding" && row.type === "arrow" && row.fromId) {
      const existing = bindings.get(row.fromId) ?? [];
      existing.push(row);
      bindings.set(row.fromId, existing);
    }
  }
  pages.sort((a, b) => compare(a.index ?? "", b.index ?? ""));
  return { pages, shapes, bindings };
}

function imageAssetLookup(
  records: Map<string, SourceRecord>,
  readAsset: ParsedDocument["readAsset"],
  issue: ReportIssue,
) {
  const resolveAsset = assetResolver(readAsset);
  const resolvedAssets = new Map<string, ImportAsset | undefined>();
  const resolveImageAsset: ImageAssetLookup = async (id) => {
    if (resolvedAssets.has(id)) return resolvedAssets.get(id);
    const row = records.get(id);
    if (row?.typeName !== "asset" || row.type !== "image") return undefined;
    let asset: ImportAsset | undefined;
    try {
      asset = await resolveAsset(row);
    } catch (error) {
      if (error instanceof ZipDecompressionLimitError) throw error;
      issue(row, "skipped", "unreadable-asset");
    }
    resolvedAssets.set(id, asset);
    return asset;
  };
  return { resolveImageAsset, resolvedAssets };
}

export async function convertDocument(
  input: ParsedDocument,
  options: { projectSourceId?: string; projectName?: string; singlePageName?: string } = {},
): Promise<Conversion> {
  const projectSourceId = options.projectSourceId ?? input.sourceId;
  const project = {
    sourceId: projectSourceId,
    slug: stableId("tldraw", projectSourceId),
    name: name(
      options.projectName ?? input.records.find((row) => row.typeName === "document")?.name,
      "Imported tldraw",
    ),
  };
  const assets = new Map<string, ImportAsset>();
  const issues: MappingIssue[] = [];
  const records = new Map(input.records.map((row) => [row.id, row]));
  let failed = 0;
  function issue(
    row: SourceRecord,
    kind: MappingIssue["kind"],
    code: string,
    boardSourceId?: string,
    detail?: string,
  ) {
    issues.push({
      sourceId: row.id,
      sourceType: row.type ?? row.typeName,
      boardSourceId,
      kind,
      code,
      detail,
    });
  }
  const { pages, shapes, bindings } = indexDocument(records, issue);
  const { resolveImageAsset, resolvedAssets } = imageAssetLookup(records, input.readAsset, issue);
  const boards: ConvertedBoard[] = [];
  for (const page of pages) {
    boards.push(
      await convertPage(page, shapes.get(page.id) ?? [], {
        sourceId: input.sourceId,
        projectSourceId,
        pageName: pages.length === 1 ? options.singlePageName : undefined,
        bindings,
        assets,
        resolveImageAsset,
        issue,
        invalidElement(row, detail) {
          failed++;
          issue(row, "skipped", "invalid-element", page.id, detail);
        },
      }),
    );
  }
  return {
    project,
    boards,
    assets,
    report: {
      issues,
      assetRecords: input.records.filter(({ typeName }) => typeName === "asset").length,
      resolvedAssetRecords: [...resolvedAssets.values()].filter(Boolean).length,
      assetBytes: [...assets.values()].reduce((sum, asset) => sum + asset.size, 0),
      elementValidation: {
        passed: boards.reduce((sum, { elements }) => sum + elements.length, 0),
        failed,
      },
    },
  };
}
