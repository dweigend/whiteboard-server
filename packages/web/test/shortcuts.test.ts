import { expect, test } from "bun:test";
import {
  type Mention,
  commands,
  complete,
  isComposing,
  listAction,
  mentionText,
  mentions,
  suggestionsFor,
  tokenAt,
} from "../src/shortcuts";

const board: Mention[] = [
  { name: "Mood Board", role: "style" },
  { name: "Colors", role: "palette" },
  { name: "Landing page" },
  { name: "Checkout" },
];

/** Marks the caret with "|", like an editor. */
function at(marked: string) {
  const caret = marked.indexOf("|");
  const text = marked.replace("|", "");
  const token = tokenAt(text, caret);
  const suggestions = token ? suggestionsFor(token, () => board) : [];
  return { text, token, suggestions, labels: suggestions.map(({ label }) => label) };
}

/** Accepts the first suggestion, or the one with this label. */
function accept(marked: string, label?: string) {
  const { text, token, suggestions } = at(marked);
  const item = label ? suggestions.find((entry) => entry.label === label) : suggestions[0];
  if (!token || !item) throw new Error(`No suggestion for ${marked}`);
  const next = complete(text, token, item);
  return `${next.text.slice(0, next.caret)}|${next.text.slice(next.caret)}`;
}

test("commands only start a prompt", () => {
  expect(at("/|").labels).toEqual(commands.map(({ name }) => `/${name}`));
  expect(at("/|").labels).toEqual(["/picture", "/style", "/mermaid", "/research"]);
  expect(at("/p|").labels).toEqual(["/picture"]);
  expect(at("/ST|").labels).toEqual(["/style"]);
  for (const text of ["|/p", " /p|", "a /p|", "\n/p|", "/picture |", "/picture /st|", "/p\n|"]) {
    expect(at(text).token).toBeUndefined();
  }
  // An unknown command is only text, so nothing opens and Enter sends it.
  for (const text of ["/foo|", "/picturesque|", "/home/|", "//|"]) {
    expect(at(text).labels).toEqual([]);
  }
});

test("mentions start the prompt or follow a space", () => {
  for (const text of ["@|", "like @|", "like\n@|", "/style @|"]) {
    expect(at(text).labels).toEqual(["Mood Board", "Colors", "Landing page", "Checkout"]);
  }
  for (const text of ["me@|", "me@mood|", "@mood |", "@[Mood Board]|", "@[Mood\n|", "|@mood"]) {
    expect(at(text).token).toBeUndefined();
  }
  expect(at("@CHECK|").labels).toEqual(["Checkout"]);
  expect(at("@board|").labels).toEqual(["Mood Board"]);
  expect(at("@palette|").labels).toEqual(["Colors"]);
  expect(at("@[mood bo|").labels).toEqual(["Mood Board"]);
  expect(at("@nothing|").labels).toEqual([]);
});

test("reference frames come first, by label, name or role", () => {
  const frame = (name: string | null, role?: string, label?: string) => ({
    name,
    reference: role ? { role, label } : undefined,
  });
  expect(
    mentions([
      frame("Landing  page\n"),
      frame("Frame A", "style", " Mood Board "),
      frame(null),
      frame("  "),
      frame("Grid", "layout"),
      frame("mood board"),
      frame(null, "palette"),
      frame("Landing page"),
    ]),
  ).toEqual([
    { name: "Mood Board", role: "style" },
    { name: "Grid", role: "layout" },
    { name: "palette", role: "palette" },
    { name: "Landing page" },
  ]);
  const [reference, , plain] = at("@|").suggestions;
  expect([reference?.tag, reference?.icon]).toEqual(["style", "reference"]);
  expect([plain?.tag, plain?.icon]).toEqual([undefined, "frame"]);
});

test("a suggestion becomes plain text, with brackets only around spaces", () => {
  expect(mentionText("Checkout")).toBe("@Checkout");
  expect(mentionText("Mood Board")).toBe("@[Mood Board]");
  expect(accept("/p|")).toBe("/picture |");
  expect(accept("@che|")).toBe("@Checkout |");
  expect(accept("like @moo|")).toBe("like @[Mood Board] |");
  expect(accept("like @[mood b|")).toBe("like @[Mood Board] |");
  expect(accept("@|", "Landing page")).toBe("@[Landing page] |");
  for (const done of ["/picture |", "@Checkout |", "like @[Mood Board] |"]) {
    expect(at(done).token).toBeUndefined();
  }
});

test("brackets in the name of a frame can't end its mention early", () => {
  expect(mentionText("Plan [v2]")).toBe("@[Plan v2]");
  expect(mentionText("Plan[v2]")).toBe("@[Plan v2]");
  expect(mentionText("[v2]")).toBe("@v2");
  // Both would insert the same text, and a name without any text can't be mentioned.
  const frames = mentions(["Plan [v2]", "plan v2", "[ ]"].map((name) => ({ name })));
  expect(frames).toEqual([{ name: "Plan v2" }]);
  // An inserted mention can be completed again.
  const token = tokenAt("@[Plan v2", 9);
  expect(token && suggestionsFor(token, () => frames).map(({ text }) => text)).toEqual([
    "@[Plan v2]",
  ]);
  expect(tokenAt("@[Plan v2]", 10)).toBeUndefined();
});

test("completing keeps the text after the caret", () => {
  expect(accept("/p|make it blue")).toBe("/picture |make it blue");
  expect(accept("/p| make it blue")).toBe("/picture |make it blue");
  expect(accept("like @che|, please")).toBe("like @Checkout |, please");
  expect(accept("@che|\nNext")).toBe("@Checkout |\nNext");
  // The rest of the same word isn't repeated.
  expect(accept("/pic|ture a cat")).toBe("/picture |a cat");
  expect(accept("@[Mood| Board] now")).toBe("@[Mood Board] |now");
});

test("the open list uses its keys and leaves the others to the text", () => {
  const key = (name: string, changes: Partial<KeyboardEvent> = {}) =>
    listAction({
      ...{ key: name, keyCode: 0, isComposing: false },
      ...{ shiftKey: false, altKey: false, ctrlKey: false, metaKey: false },
      ...changes,
    });
  expect(["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].map((name) => key(name))).toEqual([
    "next",
    "previous",
    "accept",
    "accept",
    "close",
  ]);
  for (const name of ["a", " ", "ArrowLeft", "Home", "Backspace"]) {
    expect(key(name)).toBeUndefined();
  }
  // New lines, moving back and selecting text still work. No variant of Enter sends the prompt.
  for (const name of ["Enter", "Tab", "ArrowDown"]) {
    expect(key(name, { shiftKey: true })).toBeUndefined();
  }
  expect(key("Enter", { ctrlKey: true })).toBe("accept");
  expect(key("Enter", { metaKey: true })).toBe("accept");
  expect(key("ArrowUp", { altKey: true })).toBeUndefined();
});

test("an input method keeps all of its keys", () => {
  const plain = { shiftKey: false, altKey: false, ctrlKey: false, metaKey: false };
  for (const state of [
    { isComposing: true, keyCode: 13 },
    { isComposing: false, keyCode: 229 },
  ]) {
    expect(isComposing(state)).toBe(true);
    for (const key of ["Enter", "Escape", "Tab", "ArrowDown", "ArrowUp"]) {
      expect(listAction({ key, ...plain, ...state })).toBeUndefined();
    }
  }
  expect(isComposing({ isComposing: false, keyCode: 13 })).toBe(false);
});
