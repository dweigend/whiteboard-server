import { afterEach, expect, test } from "bun:test";
import { type BoardComment, boardComment, sendFeedback } from "@whiteboard/shared";
import {
  PROMPT_AUTHOR,
  PROMPT_LIMIT,
  REPLY_AUTHOR,
  chatTitle,
  isChat,
  isPrompt,
  messageAuthor,
  promptKey,
  promptNote,
  readLinks,
  readUnsent,
  saveLink,
  saveUnsent,
} from "../src/chat";

function comment(changes: Partial<BoardComment> = {}) {
  return boardComment.parse({
    id: "a",
    boardId: "board",
    threadId: "a",
    anchor: { type: "board" },
    orphaned: false,
    author: PROMPT_AUTHOR,
    body: "Add a cache",
    resolved: false,
    createdAt: 1,
    updatedAt: 1,
    ...changes,
  });
}

const browserStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
function setStorage(value: unknown) {
  Object.defineProperty(globalThis, "localStorage", { value, configurable: true });
}
function memoryStorage() {
  const items = new Map<string, string>();
  setStorage({
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
  });
  return items;
}
afterEach(() => {
  if (browserStorage) Object.defineProperty(globalThis, "localStorage", browserStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

test("a board thread with a prompt is an agent chat", () => {
  const board = { type: "board" } as const;
  const prompt = comment();
  const reply = comment({ author: "Drawing agent" });
  expect(isChat({ anchor: board, comments: [prompt, reply] })).toBe(true);
  // The first prompt can be deleted while later ones remain.
  expect(isChat({ anchor: board, comments: [reply, prompt] })).toBe(true);
  expect(isChat({ anchor: board, comments: [comment({ author: "Operator" })] })).toBe(false);
  expect(isChat({ anchor: { type: "point", x: 1, y: 2 }, comments: [prompt] })).toBe(false);
});

test("replies never look like the operator's prompts", () => {
  expect(messageAuthor(comment())).toBe("You");
  expect(messageAuthor(comment({ author: "Drawing agent" }))).toBe("Drawing agent");
  expect(messageAuthor(comment({ author: "Operator" }))).toBe("Agent");
});

test("the operator's replies from Comments are not prompts", () => {
  const reply = comment({ author: REPLY_AUTHOR });
  expect(messageAuthor(reply)).toBe("You");
  expect(isPrompt(reply)).toBe(false);
  expect(isChat({ anchor: { type: "board" }, comments: [reply] })).toBe(false);
});

test("each prompt has one valid idempotency key", () => {
  const id = crypto.randomUUID();
  const idempotencyKey = promptKey(id);
  expect(sendFeedback.parse({ idempotencyKey }).idempotencyKey).toBe(`chat-${id}`);
  expect(promptKey(id)).toBe(idempotencyKey);
});

test("chats are named after their first prompt", () => {
  const reply = comment({ author: "Drawing agent", body: "Done" });
  expect(chatTitle({ comments: [reply, comment({ body: "Add\n a cache" })] })).toBe("Add a cache");
  expect(chatTitle({ comments: [comment({ body: "x".repeat(80) })] })).toHaveLength(60);
});

test("the longest prompt and its reply instruction fit into a note", () => {
  const threadId = crypto.randomUUID();
  const note = promptNote("x".repeat(PROMPT_LIMIT), threadId);
  expect(sendFeedback.parse({ note }).note).toEndWith(`Reply in comment thread ${threadId}.`);
});

const unsent = (id: string) => ({
  state: "not_confirmed" as const,
  idempotencyKey: promptKey(id),
  error: "Bad gateway",
});

test("unsent prompts are stored until they have a delivery", () => {
  const items = memoryStorage();
  saveUnsent("a", unsent("a"));
  saveUnsent("b", { ...unsent("b"), state: "not_sent" });
  expect(readUnsent()).toEqual({ a: unsent("a"), b: { ...unsent("b"), state: "not_sent" } });
  saveLink("a", "delivery");
  expect(Object.keys(readUnsent())).toEqual(["b"]);
  // Another tab can report a failure after the prompt was delivered.
  saveUnsent("a", unsent("a"));
  expect(Object.keys(readUnsent())).toEqual(["b"]);

  for (let index = 0; index < 201; index++) saveUnsent(`c-${index}`, unsent(`c-${index}`));
  expect(Object.keys(readUnsent())).toHaveLength(200);

  const damaged = {
    ok: unsent("ok"),
    text: "x",
    empty: null,
    state: { ...unsent("a"), state: "sent" },
    key: { ...unsent("a"), idempotencyKey: "not valid" },
    error: { ...unsent("a"), error: 1 },
  };
  items.set("whiteboard:agent-unsent", JSON.stringify(damaged));
  expect(readUnsent()).toEqual({ ok: unsent("ok") });
});

test("delivery links are bounded and survive damaged or blocked storage", () => {
  const items = memoryStorage();
  for (let index = 0; index < 201; index++) saveLink(`comment-${index}`, `delivery-${index}`);
  const links = readLinks();
  expect(Object.keys(links)).toHaveLength(200);
  expect(links["comment-0"]).toBeUndefined();
  expect(links["comment-200"]).toBe("delivery-200");

  for (const key of items.keys()) items.set(key, "null");
  expect(readLinks()).toEqual({});
  for (const key of items.keys()) items.set(key, "{");
  expect(readLinks()).toEqual({});

  const blocked = () => {
    throw new Error("blocked");
  };
  setStorage({ getItem: blocked, setItem: blocked });
  expect(readLinks()).toEqual({});
  expect(readUnsent()).toEqual({});
  expect(() => saveLink("comment", "delivery")).not.toThrow();
  expect(() => saveUnsent("comment", unsent("comment"))).not.toThrow();
});
