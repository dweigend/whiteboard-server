import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { referenceFrameMeta } from "@whiteboard/shared";
import { useRef, useState } from "react";
import { useScene } from "./floating";
import { Icon } from "./icons";
import { type Reference, referenceName, referenceRoles } from "./references";
import { referenceOf, setReference } from "./scene";
import { Segments } from "./ui";

/** A pill below the selected frame. It turns the frame into a reference for agents. */
export function ReferenceFrame({
  api,
  frameId,
}: {
  api: ExcalidrawImperativeAPI;
  frameId: string;
}) {
  const { elements, toScreen } = useScene(api);
  const [editing, setEditing] = useState(false);
  const labelInput = useRef<HTMLInputElement>(null);
  const frame = elements.find(({ id }) => id === frameId);
  const reference = referenceOf(frame);
  const { selectedElementsAreBeingDragged, isResizing } = api.getAppState();
  if (frame?.type !== "frame" || selectedElementsAreBeingDragged || isResizing) return null;
  const { x, y } = toScreen({ x: frame.x + frame.width / 2, y: frame.y + frame.height });
  const save = (next: Reference | undefined) => setReference(api, frameId, next);

  /** Leaving the label and choosing a role can both happen before the next render. */
  function saveFields(chosen?: Reference["role"]) {
    const saved = referenceOf(api.getSceneElements().find(({ id }) => id === frameId));
    if (!saved) return;
    const role = chosen ?? saved.role;
    const label = labelInput.current ? labelInput.current.value.trim() : saved.label;
    const parsed = referenceFrameMeta.safeParse(label ? { role, label } : { role });
    // A label that isn't allowed doesn't stop the new role.
    const next = parsed.success ? parsed.data : { ...saved, role };
    if (next.role !== saved.role || next.label !== saved.label) save(next);
  }

  return (
    <div
      className="reference-control"
      style={{
        left: `clamp(var(--half) + 12px, ${x}px, 100% - var(--half) - 12px)`,
        top: `clamp(var(--chrome-top), ${y + 16}px, 100% - var(--chrome-bottom) - 100px)`,
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") setEditing(false);
      }}
    >
      {editing && reference ? (
        <fieldset className="surface reference-editor" aria-label="Reference frame">
          <Segments
            label="What this frame shows"
            value={reference.role}
            options={referenceRoles}
            onChange={saveFields}
          />
          <form
            className="reference-fields"
            onSubmit={(event) => {
              event.preventDefault();
              saveFields();
              setEditing(false);
            }}
          >
            <input
              ref={labelInput}
              className="input"
              name="label"
              aria-label="Label"
              placeholder="Label (optional)"
              maxLength={128}
              defaultValue={reference.label ?? ""}
              onBlur={() => saveFields()}
            />
            <button
              type="button"
              className="button quiet"
              onClick={() => {
                save(undefined);
                setEditing(false);
              }}
            >
              Remove
            </button>
            <button type="submit" className="button primary">
              Done
            </button>
          </form>
        </fieldset>
      ) : (
        <button
          type="button"
          className="surface reference-pill"
          data-active={reference !== undefined || undefined}
          onClick={() => {
            if (!reference) save({ role: "style" });
            setEditing(true);
          }}
        >
          <Icon name="reference" />
          {reference ? referenceName(reference.role) : "Use as reference"}
        </button>
      )}
    </div>
  );
}
