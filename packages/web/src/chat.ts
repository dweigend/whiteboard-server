import { type BoardComment, id as idSchema } from "@whiteboard/shared";
import type { Thread } from "./comments";

/**
 * Marks prompts. An agent chat is an ordinary board thread with at least one
 * prompt, so every browser recognizes it without extra server state.
 */
export const PROMPT_AUTHOR = "Operator (agent chat)";
/** Marks the operator's replies from Comments, which are never sent to an agent. */
export const REPLY_AUTHOR = "Operator (comment)";
/** Leaves room in the 8,192 character note for the reply instruction. */
export const PROMPT_LIMIT = 8000;

export const isPrompt = ({ author }: BoardComment) => author === PROMPT_AUTHOR;

/** Prompts and replies from Comments. In an agent chat, every other author counts as an agent. */
export const isOperator = (comment: BoardComment) =>
  isPrompt(comment) || comment.author === REPLY_AUTHOR;

export const isChat = ({ anchor, comments }: Pick<Thread, "anchor" | "comments">) =>
  anchor.type === "board" && comments.some(isPrompt);

/** Agents that don't give a name get the server's default author, "Operator". */
export const messageAuthor = (comment: BoardComment) =>
  isOperator(comment) ? "You" : comment.author === "Operator" ? "Agent" : comment.author;

export function chatTitle({ comments }: Pick<Thread, "comments">) {
  const title = (comments.find(isPrompt)?.body ?? "").replace(/\s+/g, " ");
  return title.length > 60 ? `${title.slice(0, 59).trimEnd()}…` : title;
}

/** The envelope holds every thread, so the note says which one belongs to this prompt. */
export const promptNote = (prompt: string, threadId: string) =>
  `${prompt}\n\nReply in comment thread ${threadId}.`;

/** Stays the same for every attempt, so the server sends each prompt to its target only once. */
export const promptKey = (commentId: string) => `chat-${commentId}`;

/** A saved prompt without a delivery receipt. */
export type UnsentPrompt = {
  state: "not_sent" | "not_confirmed";
  idempotencyKey: string;
  error: string;
};

const linksKey = "whiteboard:agent-deliveries";
const unsentKey = "whiteboard:agent-unsent";
const storedLimit = 200;

function readStored<T>(key: string, valid: (value: unknown) => value is T): Record<string, T> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
    return Object.fromEntries(
      Object.entries(stored as object).filter((entry): entry is [string, T] => valid(entry[1])),
    );
  } catch {
    return {};
  }
}

function writeStored(key: string, values: Record<string, unknown>) {
  try {
    const entries = Object.entries(values).slice(-storedLimit);
    localStorage.setItem(key, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Storage can be blocked. The values then last until the board is closed.
  }
}

function isUnsent(value: unknown): value is UnsentPrompt {
  const { state, idempotencyKey, error } = (value ?? {}) as Partial<UnsentPrompt>;
  return (
    (state === "not_sent" || state === "not_confirmed") &&
    idSchema.safeParse(idempotencyKey).success &&
    typeof error === "string"
  );
}

/**
 * Deliveries don't name the comment that they belong to. This browser remembers
 * which delivery it sent for each prompt. Other browsers show the chat without it.
 */
export const readLinks = () =>
  readStored(linksKey, (value): value is string => typeof value === "string");

/** Prompts that can be sent again. A delivery link is proof of a receipt, so it wins. */
export function readUnsent(): Record<string, UnsentPrompt> {
  const links = readLinks();
  return Object.fromEntries(
    Object.entries(readStored(unsentKey, isUnsent)).filter(([id]) => !Object.hasOwn(links, id)),
  );
}

// Other tabs save links and prompts too, so read them again before each write.
export function saveLink(commentId: string, deliveryId: string) {
  writeStored(linksKey, { ...readLinks(), [commentId]: deliveryId });
  const { [commentId]: _, ...unsent } = readUnsent();
  writeStored(unsentKey, unsent);
}

export function saveUnsent(commentId: string, prompt: UnsentPrompt) {
  writeStored(unsentKey, { ...readUnsent(), [commentId]: prompt });
}
