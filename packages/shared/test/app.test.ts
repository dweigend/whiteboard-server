import { expect, test } from "bun:test";
import {
  commentEvent,
  createComment,
  envSchema,
  listBoardsQuery,
  patchBoard,
  patchComment,
  sendFeedback,
  serverEvent,
} from "../src";

test("feedback configuration validates protocols, duplicate IDs and protected headers", () => {
  const target = { id: "local", url: "http://127.0.0.1:8080/hooks" };
  const parse = (targets: unknown) =>
    envSchema.safeParse({ FEEDBACK_TARGETS_JSON: JSON.stringify(targets) });
  expect(parse([target]).data?.FEEDBACK_TARGETS_JSON).toEqual([
    { ...target, format: "multipart", timeoutMs: 15_000 },
  ]);
  for (const invalid of [
    [target, target],
    [{ ...target, url: "file:///etc/hosts" }],
    [{ ...target, url: "http://name:password@localhost" }],
    [{ ...target, signatureHeader: "x-WHITEBOARD-signature" }],
    [{ ...target, signatureHeader: "Content-Length" }],
    [{ ...target, signaturePrefix: "prefix\r\n" }],
    [{ ...target, timeoutMs: 0 }],
    { local: target },
  ])
    expect(parse(invalid).success).toBe(false);
  expect(envSchema.safeParse({ FEEDBACK_TARGETS_JSON: "[" }).success).toBe(false);
  expect(envSchema.safeParse({ PUBLIC_BASE_URL: "https://example.net/subpath" }).success).toBe(
    true,
  );
  expect(envSchema.safeParse({ PUBLIC_BASE_URL: "https://example.net/?token=value" }).success).toBe(
    false,
  );
});

test("metadata, comment and feedback schemas reject ambiguous or unsafe inputs", () => {
  expect(patchBoard.safeParse({}).success).toBe(false);
  expect(patchBoard.safeParse({ feedbackTargetId: null, archived: false }).success).toBe(true);
  expect(patchBoard.safeParse({ targetUrl: "http://localhost" }).success).toBe(false);
  expect(listBoardsQuery.parse({ includeArchived: "false" }).includeArchived).toBe(false);
  expect(createComment.safeParse({ body: " ", anchor: { type: "board" } }).success).toBe(false);
  expect(
    createComment.safeParse({
      body: "note",
      anchor: { type: "point", x: 5, y: Number.POSITIVE_INFINITY },
    }).success,
  ).toBe(false);
  expect(sendFeedback.parse({ selectedIds: ["one", "two", "one"] }).selectedIds).toEqual([
    "one",
    "two",
  ]);
  expect(sendFeedback.parse({ expectedRevision: 0 }).expectedRevision).toBe(0);
  expect(sendFeedback.safeParse({ expectedRevision: -1 }).success).toBe(false);
  expect(sendFeedback.safeParse({ pngSha256: "wrong" }).success).toBe(false);
  expect(sendFeedback.safeParse({ targetId: "local", url: "http://localhost" }).success).toBe(
    false,
  );
  expect(createComment.safeParse({ body: "Check data:image/png;base64,AAAA" }).success).toBe(false);
  expect(
    createComment.safeParse({ author: "data:image/png;base64,AAAA", body: "ok" }).success,
  ).toBe(false);
  expect(patchComment.safeParse({ body: "data:image/svg+xml;base64,PHN2Zz4=" }).success).toBe(
    false,
  );
});

test("the base WebSocket event parser handles comments without treating them as command errors", () => {
  const event = {
    type: "comment:created",
    boardId: "default",
    comment: {
      id: "one",
      boardId: "default",
      threadId: "one",
      anchor: { type: "board" },
      orphaned: false,
      author: "Operator",
      body: "A note",
      resolved: false,
      resolvedAt: null,
      kind: "note",
      status: "open",
      snapshotSha256: null,
      createdAt: 1,
      updatedAt: 1,
    },
  } as const;
  expect(commentEvent.parse(event)).toEqual(event);
  expect(serverEvent.parse(event)).toEqual(event);
});
