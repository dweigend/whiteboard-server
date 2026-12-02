import type { IconName } from "./icons";

/** Agents read these from the start of a task. The text itself stays plain. */
export const commands = [
  { name: "picture", hint: "Generate images from a sketch or prompt" },
  { name: "style", hint: "Match reference frames or an @Frame" },
  { name: "mermaid", hint: "Turn a sketch or text into a diagram" },
  { name: "research", hint: "Research a topic and add structured notes" },
] as const;

/** A frame that a prompt can name. */
export type Mention = { name: string; role?: string };

/** The part of a prompt that is being completed. It ends at the caret. */
export type Token = { type: "command" | "mention"; query: string; start: number; end: number };

export type Suggestion = {
  /** Replaces the token. */
  text: string;
  label: string;
  icon: IconName;
  hint?: string;
  tag?: string;
};

/** Brackets go around names in a prompt, so they can't be part of one. */
const clean = (text: string | null | undefined) => text?.replace(/[\s[\]]+/g, " ").trim() ?? "";

/** Finds the command or mention that ends at the caret. */
export function tokenAt(text: string, caret: number): Token | undefined {
  const before = text.slice(0, caret);
  const command = /^\/(\S*)$/.exec(before);
  if (command) return { type: "command", query: command[1] ?? "", start: 0, end: caret };
  // Only brackets can hold spaces. Otherwise, the list would stay open after a mention.
  const mention = /(?:^|\s)(@(?:\[([^\]\n]*)|([^\s[\]]*)))$/.exec(before);
  if (!mention) return;
  const [, typed = "", bracketed, plain = ""] = mention;
  return {
    type: "mention",
    query: bracketed ?? plain,
    start: caret - typed.length,
    end: caret,
  };
}

export function mentionText(frameName: string) {
  const name = clean(frameName);
  return /\s/.test(name) ? `@[${name}]` : `@${name}`;
}

/** Frames as a prompt can name them: references first, then the other named frames. */
export function mentions(
  frames: readonly {
    name: string | null;
    reference?: { role: string; label?: string | undefined } | undefined;
  }[],
): Mention[] {
  const found = new Map<string, Mention>();
  const add = (mention: Mention) => {
    // Frames with the same name would insert the same text.
    const key = mention.name.toLowerCase();
    if (mention.name && !found.has(key)) found.set(key, mention);
  };
  for (const { name, reference } of frames) {
    if (!reference) continue;
    const { role, label } = reference;
    add({ name: clean(label) || clean(name) || role, role });
  }
  for (const { name, reference } of frames) if (!reference) add({ name: clean(name) });
  return [...found.values()];
}

export function suggestionsFor(
  { type, query }: Token,
  frames: () => readonly Mention[],
): Suggestion[] {
  const wanted = query.toLowerCase();
  if (type === "command") {
    return commands
      .filter(({ name }) => name.startsWith(wanted))
      .map(({ name, hint }) => ({ text: `/${name}`, label: `/${name}`, icon: "spark", hint }));
  }
  return frames()
    .filter(({ name, role }) => [name, role].some((text) => text?.toLowerCase().includes(wanted)))
    .map(({ name, role }) => ({
      text: mentionText(name),
      label: name,
      icon: role ? "reference" : "frame",
      ...(role && { tag: role }),
    }));
}

/**
 * Replaces the token and puts the caret after one space. Text after the caret stays,
 * except for the rest of the same word, as in "/pic|ture".
 */
export function complete(text: string, { start, end }: Token, { text: insert }: Suggestion) {
  const whole = text.slice(start, start + insert.length).toLowerCase() === insert.toLowerCase();
  const rest = text.slice(whole ? Math.max(end, start + insert.length) : end).replace(/^ /, "");
  return { text: `${text.slice(0, start)}${insert} ${rest}`, caret: start + insert.length + 1 };
}

type Key = Pick<
  KeyboardEvent,
  "key" | "isComposing" | "keyCode" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey"
>;

/** An input method needs this key. In Safari, only the key code says so for the last one. */
export const isComposing = (event: Pick<Key, "isComposing" | "keyCode">) =>
  event.isComposing || event.keyCode === 229;

/** What a key does while the list is open. Every other key belongs to the text. */
export function listAction(event: Key): "next" | "previous" | "accept" | "close" | undefined {
  if (isComposing(event)) return;
  const { key, shiftKey, altKey, ctrlKey, metaKey } = event;
  if (key === "Escape") return "close";
  // Shift+Enter still starts a new line, and Shift+Tab still goes back.
  if (shiftKey) return;
  // The prompt is also sent with Ctrl+Enter, which must not happen here.
  if (key === "Enter" || key === "Tab") return "accept";
  if (altKey || ctrlKey || metaKey) return;
  if (key === "ArrowDown") return "next";
  if (key === "ArrowUp") return "previous";
}
