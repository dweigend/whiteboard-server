import {
  type ButtonHTMLAttributes,
  type FormEvent,
  type ReactNode,
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Icon, type IconName } from "./icons";
import { isComposing } from "./shortcuts";

/** Returns a message to show. An expired session opens the sign-in dialog and returns "". */
export const ReportContext = createContext<(error: unknown) => string>(() => "");
export const useReport = () => useContext(ReportContext);

export function message(error: unknown) {
  return error instanceof Error && error.message ? error.message : "Something went wrong.";
}

/** Handles Escape wherever the focus is, after anything that is open above. */
export function useEscape(active: boolean, onEscape: () => void) {
  const handler = useRef(onEscape);
  useEffect(() => {
    handler.current = onEscape;
  });
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isComposing(event)) return;
      if (document.querySelector("dialog[open], :popover-open, .suggestions")) return;
      handler.current();
    };
    // Excalidraw stops this event while the canvas has the focus.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active]);
}

/** Runs one action at a time and keeps its error for display. */
export function useAction() {
  const report = useReport();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function run(action: () => Promise<unknown>) {
    if (pending) return false;
    setPending(true);
    setError("");
    try {
      await action();
      return true;
    } catch (failure) {
      setError(report(failure));
      return false;
    } finally {
      setPending(false);
    }
  }
  return { pending, error, setError, run };
}

export function useStored<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => {
    try {
      const stored = localStorage.getItem(`whiteboard:${key}`);
      return stored === null ? initial : (JSON.parse(stored) as T);
    } catch {
      return initial;
    }
  });
  function update(next: T) {
    setValue(next);
    try {
      localStorage.setItem(`whiteboard:${key}`, JSON.stringify(next));
    } catch {
      // Storage can be blocked. The setting then lasts until the page reloads.
    }
  }
  return [value, update] as const;
}

// Drafts outlive their form so that switching boards does not discard text.
const drafts = new Map<string, string>();
export function useDraft(key: string) {
  const [value, setValue] = useState(() => drafts.get(key) ?? "");
  function update(next: string) {
    if (next) drafts.set(key, next);
    else drafts.delete(key);
    setValue(next);
  }
  /** Clears the draft after it was sent, unless it has changed since. */
  function clearSent(sent: string) {
    if ((drafts.get(key) ?? "") !== sent) return false;
    update("");
    return true;
  }
  return [value, update, clearSent] as const;
}

export function IconButton({
  icon,
  label,
  className = "",
  ...props
}: { icon: IconName; label: string } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={`icon-button ${className}`}
      aria-label={label}
      title={label}
      {...props}
    >
      <Icon name={icon} />
    </button>
  );
}

export function ErrorText({ children }: { children: string }) {
  return children ? (
    <p className="error" role="alert">
      {children}
    </p>
  ) : null;
}

export function Time({ value }: { value: number }) {
  const date = new Date(value);
  const today = date.toDateString() === new Date().toDateString();
  return (
    <time dateTime={date.toISOString()} title={date.toLocaleString()}>
      {date.toLocaleString("en-GB", {
        ...(today ? {} : { day: "numeric", month: "short" }),
        hour: "2-digit",
        minute: "2-digit",
      })}
    </time>
  );
}

export function Segments<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  const name = useId();
  return (
    <fieldset className="segments">
      <legend className="sr-only">{label}</legend>
      {options.map((option) => (
        <label key={option.value}>
          <input
            type="radio"
            name={name}
            checked={value === option.value}
            onChange={() => onChange(option.value)}
          />
          <span>{option.label}</span>
        </label>
      ))}
    </fieldset>
  );
}

export function Menu({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  function place() {
    const anchor = button.current?.getBoundingClientRect();
    const style = menu.current?.style;
    if (!anchor || !style) return;
    style.left = `${Math.max(8, Math.min(anchor.left, innerWidth - 216))}px`;
    const below = anchor.bottom + 220 < innerHeight;
    style.top = below ? `${anchor.bottom + 4}px` : "auto";
    style.bottom = below ? "auto" : `${innerHeight - anchor.top + 4}px`;
  }

  return (
    <>
      <button
        ref={button}
        type="button"
        className="icon-button row-action"
        popoverTarget={id}
        aria-label={label}
        title={label}
      >
        <Icon name="more" />
      </button>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: the clicks come from the buttons inside */}
      <div
        ref={menu}
        id={id}
        popover="auto"
        className="menu"
        onBeforeToggle={place}
        onClick={() => menu.current?.hidePopover()}
      >
        {children}
      </div>
    </>
  );
}

export function Dialog({
  title,
  className = "",
  onClose,
  children,
}: {
  title: string;
  className?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  // Closing before the element is removed returns focus to the control that opened it.
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className={`dialog ${className}`}
      aria-labelledby={titleId}
      onCancel={(event) => {
        if (event.target !== dialog.current) return;
        event.preventDefault();
        onClose();
      }}
    >
      <header className="dialog-header">
        <h2 id={titleId}>{title}</h2>
        <IconButton icon="close" label="Close" onClick={onClose} />
      </header>
      {children}
    </dialog>
  );
}

/** A dialog form that closes after its action succeeds. */
export function FormDialog({
  title,
  submit,
  danger = false,
  cancel = "Cancel",
  action,
  onClose,
  children,
}: {
  title: string;
  submit: string;
  danger?: boolean;
  cancel?: string;
  action: (form: FormData) => Promise<unknown>;
  onClose: () => void;
  children: ReactNode;
}) {
  const { pending, error, run } = useAction();
  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    if (await run(() => action(form))) onClose();
  }
  return (
    <Dialog title={title} onClose={onClose}>
      <form className="dialog-form" onSubmit={onSubmit}>
        {children}
        <ErrorText>{error}</ErrorText>
        <footer className="dialog-actions">
          <button type="button" className="button" onClick={onClose}>
            {cancel}
          </button>
          <button
            type="submit"
            className={`button ${danger ? "danger" : "primary"}`}
            disabled={pending}
          >
            {submit}
          </button>
        </footer>
      </form>
    </Dialog>
  );
}
