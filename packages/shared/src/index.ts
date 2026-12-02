import { z } from "zod";
import {
  boardAgentEvent,
  boardMetadata,
  commentEvents,
  feedbackTargetsJson,
  httpUrl,
  libraryItemFields,
} from "./app";
import { LAYOUT_DIAGNOSTIC_LIMIT, layoutDiagnostic } from "./layout";
import {
  bounds,
  counter,
  elementType,
  id,
  noInlineBase64,
  origin,
  referenceFrameMeta,
  sha256,
  shortText,
} from "./primitives";

export * from "./app";
export * from "./layout";
export {
  type Bounds,
  counter,
  elementType,
  id,
  noInlineBase64,
  origin,
  referenceFrameMeta,
  sha256,
} from "./primitives";

export const ASSET_LIMIT = 15 * 1024 * 1024;
export const REST_LIMIT = 16 * 1024 * 1024;
export const WS_LIMIT = 2 * 1024 * 1024;
export const BROADCAST_LIMIT = 1.5 * 1024 * 1024;

const nonce = z.number().int().min(0).max(0xffffffff);
const point = z.tuple([z.number().finite(), z.number().finite()]);
const binding = z.object({ elementId: id }).passthrough();
const relation = z.object({ id, type: z.enum(["arrow", "text"]) }).passthrough();

function hasUnsupportedData(value: unknown): boolean {
  const values: Array<[unknown, number]> = [[value, 0]];
  while (values.length > 0) {
    const entry = values.pop();
    if (!entry) break;
    const [next, depth] = entry;
    if (depth > 64) return true;
    if (typeof next === "string" && !noInlineBase64(next)) return true;
    if (typeof next === "object" && next !== null) {
      for (const child of Object.values(next)) values.push([child, depth + 1]);
    }
  }
  return false;
}

const storedLiveElement = z
  .object({
    id,
    type: elementType,
    version: counter,
    versionNonce: nonce,
    isDeleted: z.literal(false),
    index: z
      .string()
      .regex(/^[A-Za-z][0-9A-Za-z]+$/)
      .max(256)
      .refine((value) => {
        const head = value.charCodeAt(0);
        const length = head >= 97 ? head - 97 + 2 : 90 - head + 2;
        return (
          value !== `A${"0".repeat(26)}` &&
          (value.length === length || (value.length > length && !value.endsWith("0")))
        );
      }, "Invalid fractional index")
      .nullable()
      .optional(),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    width: z.number().finite().nonnegative().optional(),
    height: z.number().finite().nonnegative().optional(),
    points: z.array(point).optional(),
    customData: z.record(z.unknown()).optional(),
    boundElements: z.array(relation).nullable().optional(),
    containerId: id.nullable().optional(),
    startBinding: binding.nullable().optional(),
    endBinding: binding.nullable().optional(),
    frameId: id.nullable().optional(),
    fileId: sha256.nullable().optional(),
  })
  .passthrough()
  .superRefine((el, ctx) => {
    if (hasUnsupportedData(el)) {
      ctx.addIssue({
        code: "custom",
        message: "Inline Base64 data and deeply nested payloads are forbidden",
      });
    }
    if (el.type === "image" && !el.fileId && el.status !== "pending") {
      ctx.addIssue({ code: "custom", message: "Image requires a stored fileId" });
    }
  });

const expectedGroupIds = z.array(z.string());
const expectedPressures = z.array(z.number().finite());
const positive = z.number().finite().positive();
const rendererFields = z.object({
  angle: z.number().finite(),
  backgroundColor: z.string(),
  strokeColor: z.string(),
  fillStyle: z.string(),
  strokeWidth: z.number().finite(),
  strokeStyle: z.string(),
  roughness: z.number().finite(),
  opacity: z.number().finite().min(0).max(100),
  seed: z.number().int(),
  roundness: z.record(z.unknown()).nullable(),
});

export const liveElement = storedLiveElement
  .superRefine((el, ctx) => {
    function requireField(field: keyof typeof el, present: boolean) {
      if (!present)
        ctx.addIssue({ code: "custom", path: [field], message: `Required for ${el.type}` });
    }
    for (const field of ["x", "y", "width", "height"] as const) {
      requireField(field, el[field] !== undefined);
    }
    const whiteboard = el.customData?.whiteboard;
    if (typeof whiteboard === "object" && whiteboard !== null) {
      for (const [field, schema] of [
        ["ref", referenceFrameMeta],
        ["import", imageImportMetadata],
      ] as const) {
        if (!Object.hasOwn(whiteboard, field)) continue;
        const value = (whiteboard as Record<string, unknown>)[field];
        for (const issue of schema.safeParse(value).error?.issues ?? []) {
          ctx.addIssue({ ...issue, path: ["customData", "whiteboard", field, ...issue.path] });
        }
      }
    }
    // Previously stored scenes still use the read schema above.
    const rendering = rendererFields.safeParse(el);
    if (!rendering.success) {
      for (const issue of rendering.error.issues) ctx.addIssue(issue);
    }
    requireField("groupIds", expectedGroupIds.safeParse(el.groupIds).success);
    switch (el.type) {
      case "line":
      case "arrow":
        requireField("points", !!el.points?.length);
        break;
      case "freedraw":
        requireField("points", !!el.points?.length);
        requireField("simulatePressure", typeof el.simulatePressure === "boolean");
        if (el.simulatePressure === false) {
          const pressures = expectedPressures.safeParse(el.pressures);
          requireField(
            "pressures",
            pressures.success && pressures.data.length === el.points?.length,
          );
        }
        break;
      case "text":
        requireField("text", typeof el.text === "string");
        requireField("originalText", typeof el.originalText === "string");
        for (const field of ["fontSize", "fontFamily", "lineHeight"] as const) {
          requireField(field, positive.safeParse(el[field]).success);
        }
        break;
      case "image":
        requireField("fileId", !!el.fileId);
        requireField("scale", point.safeParse(el.scale).success);
        break;
      case "frame":
      case "magicframe":
        if (el.name !== undefined && el.name !== null && typeof el.name !== "string") {
          ctx.addIssue({
            code: "custom",
            path: ["name"],
            message: "Frame name must be string or null",
          });
        }
        break;
    }
  })
  .transform((el) =>
    (el.type === "frame" || el.type === "magicframe") && el.name === undefined
      ? { ...el, name: null }
      : el,
  );

const libraryElements = liveElement.array().min(1).max(500);
export const libraryItem = libraryItemFields.extend({
  id,
  elements: libraryElements,
  createdAt: counter,
  updatedAt: counter,
});
export const createLibraryItem = libraryItemFields.extend({
  category: libraryItemFields.shape.category.default(""),
  elements: libraryElements,
});
export const patchLibraryItem = libraryItemFields
  .extend({ elements: libraryElements })
  .partial()
  .refine(
    ({ name, category, elements }) =>
      name !== undefined || category !== undefined || elements !== undefined,
    "Provide a change",
  );
export const libraryListResponse = z.object({
  items: libraryItem.array(),
  categories: libraryItemFields.shape.category.array(),
  total: counter,
  nextOffset: counter.nullable(),
});

export function normalizeStoredElement<T extends z.infer<typeof storedLiveElement>>(el: T): T {
  const normalized: Record<string, unknown> = { ...el };
  if (typeof normalized.angle !== "number" || !Number.isFinite(normalized.angle))
    normalized.angle = 0;
  if (typeof normalized.backgroundColor !== "string") normalized.backgroundColor = "transparent";
  if (typeof normalized.strokeColor !== "string") normalized.strokeColor = "#1e1e1e";
  if (typeof normalized.fillStyle !== "string") normalized.fillStyle = "solid";
  if (typeof normalized.strokeWidth !== "number" || !Number.isFinite(normalized.strokeWidth))
    normalized.strokeWidth = 2;
  if (typeof normalized.strokeStyle !== "string") normalized.strokeStyle = "solid";
  if (typeof normalized.roughness !== "number" || !Number.isFinite(normalized.roughness))
    normalized.roughness = 0;
  if (
    typeof normalized.opacity !== "number" ||
    !Number.isFinite(normalized.opacity) ||
    normalized.opacity < 0 ||
    normalized.opacity > 100
  ) {
    normalized.opacity = 100;
  }
  if (typeof normalized.seed !== "number" || !Number.isInteger(normalized.seed))
    normalized.seed = 1;
  if (
    normalized.roundness !== null &&
    (typeof normalized.roundness !== "object" || Array.isArray(normalized.roundness))
  ) {
    normalized.roundness = null;
  }
  if (!expectedGroupIds.safeParse(normalized.groupIds).success) normalized.groupIds = [];
  if (
    (el.type === "frame" || el.type === "magicframe") &&
    typeof normalized.name !== "string" &&
    normalized.name !== null
  ) {
    normalized.name = null;
  }
  return normalized as T;
}

export const tombstone = z.object({
  id,
  version: counter,
  versionNonce: nonce,
  isDeleted: z.literal(true),
  deletedAt: counter.optional(),
  deletedRevision: counter.optional(),
});
export const element = z.union([tombstone, liveElement]);
export type LiveElement = z.infer<typeof liveElement>;
export type Element = z.infer<typeof element>;
export function layerIdOf(element: LiveElement): string {
  const whiteboard = element.customData?.whiteboard;
  const layer =
    typeof whiteboard === "object" && whiteboard !== null && "layerId" in whiteboard
      ? whiteboard.layerId
      : undefined;
  return id.safeParse(layer).data ?? "default";
}

export function originOf(element: LiveElement): string | undefined {
  const whiteboard = element.customData?.whiteboard;
  return typeof whiteboard === "object" && whiteboard !== null && "origin" in whiteboard
    ? origin.safeParse(whiteboard.origin).data
    : undefined;
}

export type Tombstone = z.infer<typeof tombstone>;

const checkUnique = (elements: { id: string }[]) =>
  new Set(elements.map((entry) => entry.id)).size === elements.length;

export const browserBatch = z.object({
  batchId: id,
  senderClientId: id,
  baseRevision: counter,
  elements: z.array(element).min(1).refine(checkUnique, "Duplicate element ID"),
});

const position = z.number().finite();
const dimension = position.nonnegative();
const updateGeometry = {
  x: position.optional(),
  y: position.optional(),
  width: dimension.optional(),
  height: dimension.optional(),
  frameId: id.nullable().optional(),
  origin: origin.optional(),
};
const operationIdentity = { id, expectedVersion: counter.optional() };
const arrowhead = z.enum(["arrow", "triangle", "diamond", "diamond_outline"]).nullable();
const geometry = {
  ...operationIdentity,
  ...updateGeometry,
  x: position.default(0),
  y: position.default(0),
};
export const agentOperation = z.discriminatedUnion("type", [
  z.object({
    ...geometry,
    type: z.enum(["box", "diamond", "ellipse"]),
    text: z.string().optional(),
    textId: id.optional(),
  }),
  z.object({
    ...geometry,
    type: z.literal("text"),
    text: z.string().min(1),
    containerId: id.nullable().optional(),
  }),
  z.object({
    ...geometry,
    type: z.literal("arrow"),
    points: z.array(point).min(2).optional(),
    startId: id.nullable().optional(),
    endId: id.nullable().optional(),
    startArrowhead: arrowhead.optional(),
    endArrowhead: arrowhead.optional(),
    strokeStyle: z.enum(["solid", "dashed", "dotted"]).optional(),
    strokeWidth: position.positive().max(8).optional(),
  }),
  z.object({
    ...geometry,
    type: z.literal("frame"),
    name: z.string().nullable().optional(),
    ref: referenceFrameMeta.nullable().optional(),
  }),
  z.object({ ...geometry, type: z.literal("image"), fileId: sha256 }),
  z
    .object({
      ...operationIdentity,
      ...updateGeometry,
      type: z.literal("update"),
      expectedTextVersion: counter.optional(),
      text: z.string().optional(),
      name: z.string().nullable().optional(),
      ref: referenceFrameMeta.nullable().optional(),
      strokeColor: z.string().optional(),
      backgroundColor: z.string().optional(),
      fillStyle: z.string().optional(),
      opacity: position.min(0).max(100).optional(),
      locked: z.boolean().optional(),
    })
    .strict(),
  z.object({ type: z.literal("raw"), ...operationIdentity, element }),
  z.object({ type: z.literal("delete"), ...operationIdentity }),
]);

export const agentBatchInput = z
  .object({
    idempotencyKey: id,
    baseRevision: counter.optional(),
    operations: z.array(agentOperation).min(1).refine(checkUnique, "Duplicate operation ID"),
  })
  .strict();

export const agentBatch = agentBatchInput.superRefine(validateAgentBatch);

export function validateAgentBatch(batch: z.output<typeof agentBatchInput>, ctx: z.RefinementCtx) {
  if (
    batch.baseRevision === undefined &&
    batch.operations.some((op) => op.expectedVersion === undefined)
  ) {
    ctx.addIssue({
      code: "custom",
      message: "Provide baseRevision or expected versions (0 for new IDs)",
    });
  }
  for (const [index, op] of batch.operations.entries()) {
    if (op.type === "update") {
      const {
        id: _id,
        type: _type,
        expectedVersion: _version,
        expectedTextVersion: _textVersion,
        ...patch
      } = op;
      if (!Object.values(patch).some((value) => value !== undefined)) {
        ctx.addIssue({
          code: "custom",
          path: ["operations", index],
          message: "Update requires at least one change",
        });
      }
    }
    if (op.type === "raw" && op.id !== op.element.id) {
      ctx.addIssue({ code: "custom", message: "Raw operation IDs must match" });
    }
  }
}

export const restoreBatch = z.object({ expectedRevision: counter, idempotencyKey: id });
export const sessionRequest = z.object({ token: z.string().min(1).max(4096) });

export const serverCapabilities = z.object({ transcribe: z.boolean() });
export const transcriptionResponse = z.object({ text: z.string() });
export const transcriptionLanguage = z.string().regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/);
const importUrl = httpUrl.refine((value) => value.length <= 2048, "URL exceeds 2048 characters");
export const imageImportMetadata = z.object({
  sourceUrl: importUrl.optional(),
  pageUrl: importUrl.optional(),
  pageTitle: z.string().trim().min(1).max(300).optional(),
  capturedAt: z.string().datetime(),
  dominantColors: z
    .array(z.string().regex(/^#[0-9a-fA-F]{6}$/))
    .max(5)
    .optional(),
});
export type ServerCapabilities = z.infer<typeof serverCapabilities>;
export type TranscriptionResponse = z.infer<typeof transcriptionResponse>;
export type ImageImportMetadata = z.infer<typeof imageImportMetadata>;

const blankToUndefined = (value: unknown) =>
  typeof value === "string" ? value.trim() || undefined : value;

export const envSchema = z.object({
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  AUTH_MODE: z.enum(["none", "token", "proxy-header"]).default("none"),
  WHITEBOARD_API_TOKEN: z.string().min(1).max(4096).optional(),
  TRUSTED_PROXY_IPS: z.string().optional(),
  ALLOWED_PROXY_USERS: z.string().optional(),
  ALLOWED_HOSTS: z.string().optional(),
  ALLOWED_ORIGINS: z.string().optional(),
  COOKIE_SECURE: z.enum(["auto", "true", "false"]).default("auto"),
  DATA_DIR: z.string().default("./data"),
  WEB_DIST: z.string().optional(),
  PUBLIC_BASE_URL: httpUrl
    .refine((value) => {
      const url = new URL(value);
      return !url.search && !url.hash;
    }, "Public base URL cannot include a query or fragment")
    .optional(),
  FEEDBACK_TARGETS_JSON: feedbackTargetsJson.optional(),
  STT_ENDPOINT_URL: z.preprocess(blankToUndefined, httpUrl.optional()),
  STT_API_KEY: z.preprocess(blankToUndefined, z.string().optional()),
  STT_MODEL: z.preprocess(blankToUndefined, z.string().default("whisper-1")),
  STT_LANGUAGE: z.preprocess(blankToUndefined, transcriptionLanguage.optional()),
  STT_TIMEOUT_MS: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(1000).max(120000).default(30000),
  ),
});

const normalizedStoredElement = storedLiveElement.transform((el) => normalizeStoredElement(el));

export const scene = boardMetadata
  .partial({
    projectId: true,
    description: true,
    feedbackTargetId: true,
    archivedAt: true,
    createdAt: true,
    updatedAt: true,
  })
  .extend({
    elements: z.array(normalizedStoredElement),
    tombstones: z.array(tombstone),
  });
export const boardElementsPage = z.object({
  revision: counter,
  total: counter,
  nextCursor: counter.nullable(),
  elements: z.array(normalizedStoredElement),
});
export type BoardElementsPage = z.infer<typeof boardElementsPage>;
export const ack = z.object({
  type: z.literal("ack"),
  batchId: id,
  revision: counter,
  accepted: z.array(id),
  canonicalElements: z.array(z.union([tombstone, normalizedStoredElement])),
  replayed: z.literal(true).optional(),
});
export const agentBatchResult = ack.extend({
  diagnostics: z.array(layoutDiagnostic).max(LAYOUT_DIAGNOSTIC_LIMIT),
});
export const mermaidSupportedTypes =
  "Supported types: flowchart, graph, sequenceDiagram, classDiagram.";
export const mermaidDiagramType = z.enum(["flowchart", "sequenceDiagram", "classDiagram"]);
export const importMermaidRequest = z
  .object({
    source: z
      .string()
      .min(1, `Provide Mermaid source. ${mermaidSupportedTypes}`)
      .max(32768)
      .refine(noInlineBase64, "Inline Base64 data is forbidden"),
    x: position.optional(),
    y: position.optional(),
    origin: origin.optional(),
    frameTitle: shortText.optional(),
    idempotencyKey: id.optional(),
    expectedRevision: counter.optional(),
  })
  .strict();
export const importMermaidResult = z.object({
  boardId: id,
  revision: counter,
  diagramType: mermaidDiagramType,
  createdIds: z.array(id),
  bounds,
  diagnostics: z.array(layoutDiagnostic).max(LAYOUT_DIAGNOSTIC_LIMIT),
});
export type ImportMermaidRequest = z.infer<typeof importMermaidRequest>;
export type AgentBatchResult = z.infer<typeof agentBatchResult>;
export const serverEvent = z.discriminatedUnion("type", [
  ack,
  z.object({
    type: z.literal("delta"),
    revision: counter,
    elements: z.array(z.union([tombstone, normalizedStoredElement])),
  }),
  z.object({ type: z.literal("sync_required"), revision: counter, batchId: id.optional() }),
  z.object({
    type: z.literal("error"),
    status: z.number(),
    error: z.string(),
    batchId: id.optional(),
  }),
  boardAgentEvent,
  ...commentEvents,
]);
export type Scene = z.infer<typeof scene>;
export type BrowserBatch = z.infer<typeof browserBatch>;
export type AgentBatch = z.infer<typeof agentBatch>;
export type Ack = z.infer<typeof ack>;

export function winsLww(
  incoming: Pick<Element, "version" | "versionNonce">,
  current?: Pick<Element, "version" | "versionNonce">,
) {
  return (
    !current ||
    incoming.version > current.version ||
    (incoming.version === current.version && incoming.versionNonce < current.versionNonce)
  );
}

export { brokenReferences, repairReferences } from "./references";
