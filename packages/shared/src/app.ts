import { z } from "zod";
import {
  bounds,
  counter,
  elementType,
  id,
  noInlineBase64,
  origin,
  referenceFrameMeta,
  sha256,
} from "./primitives";

export const LIBRARY_ITEM_LIMIT = 2 * 1024 * 1024;
export const LIBRARY_PAGE_LIMIT = 4 * 1024 * 1024;

const name = z.string().trim().min(1).max(128);
const description = z.string().max(4096);
const timestamp = counter;
const coordinate = z.number().finite();
const booleanQuery = z.enum(["true", "false"]).transform((value) => value === "true");
const changed = (value: object) => Object.keys(value).length > 0;

export const project = z.object({
  id,
  parentId: id.nullable(),
  slug: id,
  name,
  description,
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const createProject = z
  .object({
    name,
    slug: id.optional(),
    parentId: id.nullable().optional(),
    description: description.optional(),
  })
  .strict();
export const patchProject = createProject
  .omit({ slug: true })
  .partial()
  .refine(changed, "Provide a change");
// Force moves boards to the default project and promotes direct children to top-level projects.
export const deleteProjectQuery = z.object({ force: booleanQuery.optional() }).strict();

// Unassigned boards use the default project ID. Sending null as projectId moves a board there.
export const boardMetadata = z.object({
  id,
  projectId: id,
  slug: id,
  name: z.string(),
  description,
  feedbackTargetId: id.nullable(),
  agentId: id.nullable().default(null),
  archivedAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
  revision: counter,
});
export const createBoard = z
  .object({
    name,
    slug: id.optional(),
    projectId: id.nullable().optional(),
    description: description.optional(),
    feedbackTargetId: id.nullable().optional(),
  })
  .strict();
export const patchBoard = createBoard
  .omit({ slug: true })
  .extend({
    archived: z.boolean().optional(),
    agentId: id.nullable().optional(),
    expectedAgentId: id.nullable().optional(),
  })
  .partial()
  .refine(({ expectedAgentId, ...update }) => changed(update), "Provide a change");
export const boardFilters = z
  .object({
    projectId: id.optional(),
    includeArchived: z.boolean().optional(),
    q: z.string().trim().max(128).optional(),
  })
  .strict();
export const listBoardsQuery = boardFilters.extend({
  includeArchived: booleanQuery.optional(),
});
const numericQuery = z
  .string()
  .regex(/^[0-9]+$/)
  .transform(Number)
  .pipe(counter);
const elementPageLimit = counter.min(1).max(500);
export const elementFilters = z
  .object({
    type: elementType.optional(),
    frameId: id.optional(),
    origin: origin.optional(),
    ids: z.array(id).min(1).optional(),
    limit: elementPageLimit.default(100),
    cursor: counter.default(0),
  })
  .strict();
export const listBoardElementsQuery = elementFilters.extend({
  ids: z
    .string()
    .transform((value) => value.split(","))
    .pipe(elementFilters.shape.ids)
    .optional(),
  limit: numericQuery.pipe(elementPageLimit).default("100"),
  cursor: numericQuery.default("0"),
});
export const discardOriginOptions = z.object({ expectedRevision: counter.optional() }).strict();
export const discardOriginQuery = discardOriginOptions.extend({
  expectedRevision: numericQuery.optional(),
});
export const discardOriginResult = z.object({
  boardId: id,
  origin,
  deletedIds: z.array(id),
  revision: counter,
  changed: z.boolean(),
});

const referenceFrame = referenceFrameMeta.extend({
  id,
  name: z.string().nullable(),
  label: referenceFrameMeta.shape.label.unwrap().nullable(),
  bounds,
  childCount: counter,
  imageAssetIds: z.array(sha256),
});
export type ReferenceFrame = z.infer<typeof referenceFrame>;

export const boardSummary = z.object({
  boardId: id,
  name: z.string(),
  revision: counter,
  elementCount: counter,
  countsByType: z.record(elementType, counter),
  frames: z.array(z.object({ id, name: z.string().nullable(), bounds, childCount: counter })),
  textItems: z.array(z.object({ id, text: z.string(), containerId: id.nullable() })),
  arrowCount: counter,
  commentCounts: z.object({ open: counter, resolved: counter }),
  aiTasks: z.object({ open: counter, working: counter, done: counter, failed: counter }),
  referenceFrames: z.array(referenceFrame),
  bounds: bounds.nullable(),
});
export type BoardSummary = z.infer<typeof boardSummary>;

export type Project = z.infer<typeof project>;
export type BoardMetadata = z.infer<typeof boardMetadata>;

const boardAnchor = z.object({ type: z.literal("board") }).strict();
const pointAnchor = z.object({ type: z.literal("point"), x: coordinate, y: coordinate }).strict();
const inputAnchor = z.discriminatedUnion("type", [
  boardAnchor,
  pointAnchor,
  z.object({ type: z.literal("element"), elementId: id }).strict(),
]);
export const commentAnchor = z.discriminatedUnion("type", [
  boardAnchor,
  pointAnchor,
  z.object({ type: z.literal("element"), elementId: id, x: coordinate, y: coordinate }).strict(),
]);
const libraryCategory = z
  .string()
  .trim()
  .max(60)
  .refine(noInlineBase64, "Inline Base64 data is forbidden");
export const libraryItemFields = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine(noInlineBase64, "Inline Base64 data is forbidden"),
    category: libraryCategory,
  })
  .strict();
const libraryPageLimit = counter.min(1).max(200);
export const libraryFilters = z
  .object({
    q: z.string().trim().max(120).optional(),
    category: libraryCategory.optional(),
    limit: libraryPageLimit.default(100),
    offset: counter.default(0),
  })
  .strict();
export const listLibraryQuery = libraryFilters.extend({
  limit: numericQuery.pipe(libraryPageLimit).default("100"),
  offset: numericQuery.default("0"),
});

const commentAuthor = name.refine(noInlineBase64, "Inline Base64 data is forbidden");
const commentBody = z
  .string()
  .trim()
  .min(1)
  .max(8192)
  .refine(noInlineBase64, "Inline Base64 data is forbidden");
const commentKind = z.enum(["note", "ai_task"]);
const commentStatus = z.enum(["open", "working", "done", "failed"]);
const snapshotSha256 = sha256.nullable();
export const boardComment = z
  .object({
    id,
    boardId: id,
    threadId: id,
    anchor: commentAnchor,
    orphaned: z.boolean(),
    author: commentAuthor,
    body: commentBody,
    resolved: z.boolean(),
    resolvedAt: timestamp.nullable().optional(),
    kind: commentKind.default("note"),
    status: commentStatus.optional(),
    snapshotSha256: snapshotSha256.default(null),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .transform((comment) => ({
    ...comment,
    status: comment.status ?? (comment.resolved ? "done" : "open"),
    resolvedAt:
      comment.resolvedAt === undefined
        ? comment.resolved
          ? comment.updatedAt
          : null
        : comment.resolvedAt,
  }))
  .refine(
    ({ status, resolved, resolvedAt }) =>
      (status === "done") === resolved && (resolvedAt !== null) === resolved,
    "Status and resolution disagree",
  );
const newComment = z
  .object({
    author: commentAuthor.default("Operator"),
    body: commentBody,
    kind: commentKind.default("note"),
    status: commentStatus.optional(),
    snapshotSha256: snapshotSha256.optional(),
    idempotencyKey: id.optional(),
    parentId: id.optional(),
    reopen: z.boolean().optional(),
  })
  .strict();
export const nestedCommentInput = newComment.extend({
  threadId: id.optional(),
  anchor: inputAnchor.optional(),
});
export const hasValidCommentAnchor = (value: z.output<typeof nestedCommentInput>) =>
  !((value.threadId || value.parentId) && value.anchor);
export const hasValidCommentReopen = ({ parentId, reopen }: z.output<typeof newComment>) =>
  !reopen || parentId !== undefined;
const nestedComment = nestedCommentInput
  .refine(hasValidCommentAnchor, "Replies inherit the thread anchor")
  .refine(hasValidCommentReopen, "Reopening requires parentId");
const flatComment = z
  .discriminatedUnion("anchorType", [
    newComment.extend({ anchorType: z.literal("board") }),
    newComment.extend({ anchorType: z.literal("point"), anchorX: coordinate, anchorY: coordinate }),
    newComment.extend({ anchorType: z.literal("element"), anchorElementId: id }),
  ])
  .transform((value) => {
    const { anchorType, ...fields } = value;
    const { author, body, kind, status, snapshotSha256, idempotencyKey, parentId, reopen } = fields;
    let anchor: z.output<typeof inputAnchor>;
    switch (anchorType) {
      case "board":
        anchor = { type: anchorType };
        break;
      case "point":
        anchor = { type: anchorType, x: value.anchorX, y: value.anchorY };
        break;
      case "element":
        anchor = { type: anchorType, elementId: value.anchorElementId };
        break;
    }
    return {
      author,
      body,
      kind,
      status,
      snapshotSha256,
      idempotencyKey,
      parentId,
      reopen,
      anchor: parentId && anchorType === "board" ? undefined : anchor,
      threadId: undefined,
    };
  })
  .refine(hasValidCommentAnchor, "Replies inherit the thread anchor")
  .refine(hasValidCommentReopen, "Reopening requires parentId");
export const createComment = z.union([nestedComment, flatComment]);
// The legacy resolved flag applies to the whole thread. Explicit status applies to one comment.
export const patchCommentInput = z
  .object({
    body: commentBody.optional(),
    resolved: z.boolean().optional(),
    kind: commentKind.optional(),
    status: commentStatus.optional(),
    expectedStatus: commentStatus.optional(),
    snapshotSha256: snapshotSha256.optional(),
  })
  .strict();
export function validateCommentPatch(
  { body, resolved, kind, status, snapshotSha256 }: z.output<typeof patchCommentInput>,
  ctx: z.RefinementCtx,
) {
  if ([body, resolved, kind, status, snapshotSha256].every((value) => value === undefined))
    ctx.addIssue({ code: "custom", message: "Provide a change" });
  if (status !== undefined && resolved !== undefined && (status === "done") !== resolved)
    ctx.addIssue({ code: "custom", message: "Status and resolved disagree" });
}
export const patchComment = patchCommentInput.superRefine(validateCommentPatch);
export const commentFilters = z
  .object({
    resolved: z.boolean().optional(),
    kind: commentKind.optional(),
    status: commentStatus.optional(),
  })
  .strict();
export const listCommentsQuery = commentFilters.extend({ resolved: booleanQuery.optional() });

const commentEventPayload = { boardId: id, comment: boardComment };
export const commentEvents = [
  z.object({ type: z.literal("comment:created"), ...commentEventPayload }),
  z.object({ type: z.literal("comment:updated"), ...commentEventPayload }),
  z.object({ type: z.literal("comment:deleted"), ...commentEventPayload }),
] as const;
export const commentEvent = z.discriminatedUnion("type", commentEvents);
// Older clients can still construct comments and events without task metadata.
export type BoardComment = z.input<typeof boardComment>;
export type CanonicalBoardComment = z.output<typeof boardComment>;
export type CommentEvent = z.input<typeof commentEvent>;
export type CommentAnchor = z.infer<typeof commentAnchor>;

export const FEEDBACK_PNG_LIMIT = 10 * 1024 * 1024;
export const FEEDBACK_PAYLOAD_LIMIT = 128 * 1024;
export const httpUrl = z
  .string()
  .url()
  .refine((value) => {
    const url = URL.canParse(value) ? new URL(value) : undefined;
    return !!url && /^https?:\/\//i.test(value) && !url.username && !url.password;
  }, "Expected an HTTP(S) URL without credentials");

const agentText = (limit: number) =>
  z.string().trim().min(1).max(limit).refine(noInlineBase64, "Inline Base64 data is forbidden");
const agentFields = {
  name: agentText(120),
  group: agentText(80).nullable(),
  kind: agentText(40).nullable(),
  link: httpUrl.refine(noInlineBase64, "Inline Base64 data is forbidden").nullable(),
  ref: z.string().max(256).refine(noInlineBase64, "Inline Base64 data is forbidden").nullable(),
  targetId: id.nullable(),
};

export const upsertAgent = z
  .object({
    name: agentFields.name,
    group: agentFields.group.optional(),
    kind: agentFields.kind.optional(),
    link: agentFields.link.optional(),
    ref: agentFields.ref.optional(),
    targetId: agentFields.targetId.optional(),
  })
  .strict();
export const agentSession = z.object({
  id,
  name: agentFields.name,
  group: agentFields.group.default(null),
  kind: agentFields.kind.default(null),
  link: agentFields.link.default(null),
  ref: agentFields.ref.default(null),
  targetId: agentFields.targetId.default(null),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const deleteAgentQuery = z.object({ unboundOnly: booleanQuery.optional() }).strict();
export const attachAgentInput = upsertAgent.extend({ id });
export const attachAgentResult = z.object({ board: boardMetadata, agent: agentSession });
export const detachAgentOptions = z.object({ expectedAgentId: id.optional() }).strict();
export const boardAgentEvent = z.object({
  type: z.literal("board:agent"),
  boardId: id,
  agentId: id.nullable(),
  agent: agentSession.nullable(),
});
export type AgentSession = z.output<typeof agentSession>;
export type BoardAgentEvent = z.output<typeof boardAgentEvent>;

export const feedbackTarget = z.object({
  id,
  name,
  format: z.enum(["multipart", "json"]),
});
const headerName = z
  .string()
  .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/)
  .max(128);
const reservedHeader =
  /^(?:x-whiteboard-.*|content-.*|host|connection|transfer-encoding|upgrade|expect|trailer|te|keep-alive|proxy-.*)$/i;
export const feedbackTargetConfig = feedbackTarget
  .extend({
    name: name.optional(),
    format: feedbackTarget.shape.format.default("multipart"),
    url: httpUrl,
    secret: z.string().min(1).max(4096).optional(),
    signatureHeader: headerName
      .refine((value) => !reservedHeader.test(value), "Reserved header")
      .optional(),
    signaturePrefix: z
      .string()
      .regex(/^[\x20-\x7e]*$/)
      .max(128)
      .optional(),
    timeoutMs: z.number().int().min(1).max(120_000).default(15_000),
  })
  .strict();
export const feedbackTargetsJson = z
  .string()
  .transform((value, ctx): unknown => {
    try {
      return JSON.parse(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "Expected a JSON array of feedback targets" });
      return z.NEVER;
    }
  })
  .pipe(
    z
      .array(feedbackTargetConfig)
      .refine(
        (targets) => new Set(targets.map(({ id }) => id)).size === targets.length,
        "Feedback target IDs must be unique",
      ),
  );

const screenshotGeometry = {
  pixelWidth: z.number().int().positive().safe().optional(),
  pixelHeight: z.number().int().positive().safe().optional(),
  padding: coordinate.nonnegative().optional(),
};
export const selectionBounds = bounds.extend(screenshotGeometry);
const screenshotScope = z.enum(["board", "selection", "none"]);

export const sendFeedback = z
  .object({
    targetId: id.optional(),
    expectedRevision: counter.optional(),
    expectedAgentId: id.nullable().optional(),
    note: z.string().max(8192).default(""),
    selectedIds: z
      .array(id)
      .max(4096)
      .default([])
      .transform((ids) => [...new Set(ids)]),
    pngSha256: sha256.optional(),
    screenshotScope: screenshotScope.optional(),
    idempotencyKey: id.optional(),
    ...screenshotGeometry,
  })
  .strict()
  .superRefine(({ screenshotScope: scope, pngSha256, selectedIds, ...input }, ctx) => {
    if (scope === "none" && pngSha256 !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["pngSha256"],
        message: "Screenshot scope none cannot include a PNG",
      });
    }
    if (scope === "selection" && selectedIds.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["selectedIds"],
        message: "Selection screenshots require at least one selected ID",
      });
    }
    for (const field of ["pixelWidth", "pixelHeight", "padding"] as const) {
      if (scope !== "selection" && input[field] !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: "Screenshot geometry requires selection scope",
        });
      }
    }
  });
export const retryFeedback = z.object({ expectedAgentId: id.nullable().optional() }).strict();
export const feedbackItem = z.object({
  id,
  origin: id.optional(),
  type: z.string(),
  text: z.string().nullable(),
  x: coordinate,
  y: coordinate,
  width: coordinate.nonnegative(),
  height: coordinate.nonnegative(),
});
const endpoint = z.object({ elementId: id, text: z.string().nullable() });
export const feedbackArrow = feedbackItem.extend({
  type: z.literal("arrow"),
  from: endpoint.nullable(),
  to: endpoint.nullable(),
});
export const feedbackThread = z.object({
  threadId: id,
  anchor: commentAnchor,
  orphaned: z.boolean(),
  resolved: z.boolean(),
  comments: z.array(boardComment),
});
export const feedbackEnvelope = z.object({
  schemaVersion: z.literal(1),
  deliveryId: id,
  createdAt: timestamp,
  boardId: id,
  boardName: z.string(),
  boardUrl: httpUrl.nullable(),
  boardRevision: counter,
  agent: z.object({ id, name: z.string(), ref: z.string().nullable() }).nullable().default(null),
  note: z.string(),
  selectedIds: z.array(id),
  selectionBounds: selectionBounds.nullable().optional(),
  items: z.array(feedbackItem),
  arrows: z.array(feedbackArrow),
  comments: z.array(feedbackThread),
  referenceFrames: z.array(referenceFrame).default([]),
  pngSha256: sha256.nullable(),
  screenshotUrl: httpUrl.nullable(),
  screenshotScope: screenshotScope.optional(),
});
export const feedbackDelivery = z.object({
  deliveryId: id,
  boardId: id,
  targetId: id,
  status: z.enum(["pending", "delivered", "failed"]),
  attempts: counter,
  httpStatus: z.number().int().min(100).max(599).nullable(),
  lastError: z.string().nullable(),
  pngSha256: sha256.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type FeedbackTarget = z.infer<typeof feedbackTarget>;
export type FeedbackTargetConfig = z.infer<typeof feedbackTargetConfig>;
export type FeedbackEnvelope = z.infer<typeof feedbackEnvelope>;
export type FeedbackDelivery = z.infer<typeof feedbackDelivery>;

export const feedbackDeliverySelection = feedbackEnvelope.pick({
  selectedIds: true,
  selectionBounds: true,
  boardRevision: true,
});
export const feedbackDeliveryHistoryEntry = feedbackDelivery.merge(feedbackDeliverySelection);

export const assetMetadata = z.object({
  sha256,
  mime: z.string(),
  size: counter,
  width: counter,
  height: counter,
});
export type AssetMetadata = z.infer<typeof assetMetadata>;
export const snapshotMetadata = z.object({ id, revision: counter });
