import { useEffect, useRef, useState } from "react";
import type { Editor } from "./canvas";
import { type Diagram, convertMermaid, insertDiagram, previewDiagram } from "./mermaid";
import { Dialog, ErrorText, message, useAction, useDraft } from "./ui";

const example = `flowchart LR
  Browser[Browser] -->|WebSocket| Server[Board server]
  Agent[Coding agent] -->|REST| Server
  Server --> Store[(SQLite)]`;

type Result = { source: string; diagram?: Diagram; error?: string };

export function MermaidDialog({
  boardId,
  editor,
  onClose,
}: {
  boardId: string;
  editor: Editor;
  onClose: () => void;
}) {
  const [source, setSource] = useDraft(`mermaid:${boardId}`);
  const [result, setResult] = useState<Result>();
  const preview = useRef<HTMLDivElement>(null);
  const { pending, error, run } = useAction();
  const definition = source.trim();
  // The last result stays visible while new input is converted.
  const current = result?.source === definition ? result : undefined;

  useEffect(() => {
    if (!definition) {
      preview.current?.replaceChildren();
      setResult(undefined);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const diagram = await convertMermaid(definition);
        const canvas = await previewDiagram(diagram);
        if (cancelled) return;
        canvas.removeAttribute("style");
        preview.current?.replaceChildren(canvas);
        setResult({ source: definition, diagram });
      } catch (failure) {
        if (!cancelled) setResult({ source: definition, error: message(failure) });
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [definition]);

  async function insert() {
    const diagram = current?.diagram;
    if (!diagram) return;
    if (await run(() => insertDiagram(editor.api, diagram))) {
      setSource("");
      onClose();
    }
  }

  return (
    <Dialog title="Import Mermaid diagram" className="mermaid" onClose={onClose}>
      <div className="mermaid-panes">
        <label className="field">
          <span>Mermaid code</span>
          <textarea
            className="code"
            value={source}
            spellCheck={false}
            placeholder={"flowchart LR\n  A --> B"}
            onChange={(event) => setSource(event.target.value)}
          />
        </label>
        <section className="field" aria-label="Preview">
          <span>Preview</span>
          <div className="mermaid-preview" aria-busy={!!definition && !current}>
            <div ref={preview} className="mermaid-canvas" hidden={!definition || !!result?.error} />
            {!definition && (
              <div className="mermaid-empty">
                <p>Paste Mermaid code to see the diagram here.</p>
                <button type="button" className="button" onClick={() => setSource(example)}>
                  Use an example
                </button>
              </div>
            )}
            {definition && !result && <p className="mermaid-empty">Creating preview…</p>}
            {definition && result?.error && (
              <div className="mermaid-error" role="alert">
                <strong>This diagram can't be read</strong>
                <pre>{result.error}</pre>
              </div>
            )}
          </div>
        </section>
      </div>
      <ErrorText>{error}</ErrorText>
      <footer className="dialog-actions">
        <p className="hint">
          {current?.diagram?.files.length
            ? "This diagram type is inserted as a single image."
            : "Flowcharts, sequence, class, ER and state diagrams become editable shapes."}
        </p>
        <button type="button" className="button" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="button primary"
          disabled={!current?.diagram || pending}
          onClick={insert}
        >
          Insert diagram
        </button>
      </footer>
    </Dialog>
  );
}
