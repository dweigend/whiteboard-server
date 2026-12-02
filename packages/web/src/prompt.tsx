import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { type KeyboardEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { PROMPT_LIMIT } from "./dispatch";
import { Icon } from "./icons";
import { mentionFrames } from "./scene";
import {
  type Suggestion,
  complete,
  isComposing,
  listAction,
  mentions,
  suggestionsFor,
  tokenAt,
} from "./shortcuts";
import { ErrorText, IconButton } from "./ui";
import { useVoiceInput } from "./voice";

/**
 * Suggests commands and frames for a textarea. The list opens while the operator types.
 * Moving the caret through finished text only closes it.
 */
function useSuggestions(
  api: ExcalidrawImperativeAPI | undefined,
  value: string,
  onChange: (value: string) => void,
) {
  const input = useRef<HTMLTextAreaElement>(null);
  const nextCaret = useRef<number | undefined>(undefined);
  const [caret, setCaret] = useState<number>();
  const [index, setIndex] = useState(0);
  /** Where a token starts whose list was closed with Escape. */
  const [dismissed, setDismissed] = useState<number>();

  const token = api && caret !== undefined ? tokenAt(value, caret) : undefined;
  const items =
    api && token && token.start !== dismissed
      ? suggestionsFor(token, () => mentions(mentionFrames(api.getSceneElements())))
      : [];
  const active = Math.min(index, items.length - 1);

  // React moves the caret to the end when it changes the text.
  useLayoutEffect(() => {
    if (nextCaret.current === undefined) return;
    input.current?.setSelectionRange(nextCaret.current, nextCaret.current);
    nextCaret.current = undefined;
  });

  function track(text: string, { selectionStart, selectionEnd }: HTMLTextAreaElement) {
    const next =
      selectionStart === selectionEnd && tokenAt(text, selectionStart) ? selectionStart : undefined;
    setCaret(next);
    if (next === undefined || tokenAt(text, next)?.start !== dismissed) setDismissed(undefined);
  }

  function accept(item: Suggestion) {
    if (!token) return;
    const next = complete(value, token, item);
    setCaret(undefined);
    if (next.text.length > PROMPT_LIMIT) return;
    nextCaret.current = next.caret;
    onChange(next.text);
  }

  return {
    input,
    items,
    active,
    setIndex,
    accept,
    onChange(element: HTMLTextAreaElement) {
      setIndex(0);
      track(element.value, element);
      onChange(element.value);
    },
    onSelect(element: HTMLTextAreaElement) {
      if (caret !== undefined) track(element.value, element);
    },
    onBlur: () => setCaret(undefined),
    /** Returns whether the list used the key. */
    onKeyDown(event: KeyboardEvent) {
      const item = items[active];
      const action = item && listAction(event.nativeEvent);
      if (!action) return false;
      event.preventDefault();
      // Excalidraw listens for keys on the whole page.
      event.stopPropagation();
      if (action === "accept") accept(item);
      else if (action === "close") setDismissed(token?.start);
      else setIndex((active + (action === "next" ? 1 : items.length - 1)) % items.length);
      return true;
    },
  };
}

/**
 * Sends on Enter. Shift+Enter starts a new line. With `api`, it suggests commands after "/"
 * and the frames of the board after "@".
 */
export function PromptField({
  api,
  value,
  label,
  placeholder,
  submitLabel,
  autoFocus = false,
  disabled = false,
  onChange,
  onSubmit,
}: {
  api?: ExcalidrawImperativeAPI;
  value: string;
  label: string;
  placeholder: string;
  submitLabel: string;
  autoFocus?: boolean;
  disabled?: boolean;
  onChange: (value: string) => void;
  onSubmit: (body: string) => void;
}) {
  const { input, items, active, ...list } = useSuggestions(api, value, onChange);
  const listId = useId();
  const optionId = (index: number) => `${listId}-${index}`;
  const open = items.length > 0;
  const body = value.trim();
  const voice = useVoiceInput((text) => {
    const separator = value && !/\s$/.test(value) ? " " : "";
    onChange((value + separator + text).slice(0, PROMPT_LIMIT));
    input.current?.focus({ preventScroll: true });
  });
  const recording = voice.phase === "recording";
  const busy = voice.phase === "starting" || voice.phase === "transcribing";
  const micLabel = recording
    ? "Stop recording"
    : voice.phase === "transcribing"
      ? "Cancel transcription"
      : voice.phase === "starting"
        ? "Cancel microphone startup"
        : "Microphone";

  useEffect(() => {
    if (autoFocus) input.current?.focus({ preventScroll: true });
  }, [autoFocus, input]);

  function submit() {
    if (!body || disabled) return;
    voice.cancel();
    onSubmit(body);
  }

  function onKeyDown(event: KeyboardEvent) {
    if (list.onKeyDown(event)) return;
    if (event.key !== "Enter" || event.shiftKey || isComposing(event.nativeEvent)) return;
    event.preventDefault();
    submit();
  }

  return (
    <>
      <form
        className="prompt"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <textarea
          ref={input}
          value={value}
          rows={1}
          maxLength={PROMPT_LIMIT}
          aria-label={label}
          aria-autocomplete={api && "list"}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open ? optionId(active) : undefined}
          placeholder={placeholder}
          onChange={(event) => list.onChange(event.target)}
          onSelect={(event) => list.onSelect(event.currentTarget)}
          onBlur={list.onBlur}
          onKeyDown={onKeyDown}
        />
        {voice.available && (
          <IconButton
            className="prompt-mic"
            icon={recording ? "stop" : busy ? "spinner" : "mic"}
            label={micLabel}
            title={voice.phase === "idle" ? "Dictate prompt" : micLabel}
            data-phase={voice.phase}
            aria-busy={busy}
            disabled={disabled && voice.phase === "idle"}
            onClick={voice.toggle}
          />
        )}
        <IconButton
          type="submit"
          className="prompt-send"
          icon="send"
          label={submitLabel}
          title={`${submitLabel} — Enter`}
          disabled={!body || disabled}
        />
      </form>
      <ErrorText>{voice.error}</ErrorText>
      {open && (
        <div
          id={listId}
          className="suggestions"
          // biome-ignore lint/a11y/useSemanticElements: a <select> can't complete text
          role="listbox"
          aria-label="Suggestions"
          tabIndex={-1}
          // Keeps the focus in the text.
          onMouseDown={(event) => event.preventDefault()}
        >
          {items.map((item, index) => (
            <SuggestionOption
              key={item.text}
              id={optionId(index)}
              item={item}
              selected={index === active}
              onHover={() => list.setIndex(index)}
              onAccept={() => list.accept(item)}
            />
          ))}
        </div>
      )}
    </>
  );
}

function SuggestionOption({
  id,
  item,
  selected,
  onHover,
  onAccept,
}: {
  id: string;
  item: Suggestion;
  selected: boolean;
  onHover: () => void;
  onAccept: () => void;
}) {
  const option = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected) option.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the textarea handles the keys for the list
    <div
      ref={option}
      id={id}
      className="suggestion"
      // biome-ignore lint/a11y/useSemanticElements: an <option> only works in a <select>
      role="option"
      aria-selected={selected}
      tabIndex={-1}
      // Unlike an enter event, this needs a real movement. The list can open below the pointer.
      onPointerMove={selected ? undefined : onHover}
      onClick={onAccept}
    >
      <Icon name={item.icon} />
      <span className="suggestion-label">{item.label}</span>
      {item.hint && <span className="hint">{item.hint}</span>}
      {item.tag && <span className="tag">{item.tag}</span>}
    </div>
  );
}
