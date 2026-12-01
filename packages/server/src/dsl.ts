import { type AgentBatch, type Element, type LiveElement, element } from "@whiteboard/shared";
import { HttpError } from "./errors";

export function nextVersion(previous: number) {
  if (previous >= Number.MAX_SAFE_INTEGER - 1)
    throw new HttpError(409, "Element version exhausted");
  return previous + 1;
}

function textElement(base: LiveElement, text: string, containerId?: string | null): LiveElement {
  const fontSize = 20;
  const lines = text.split("\n");
  return {
    ...base,
    type: "text",
    text,
    originalText: text,
    fontSize,
    fontFamily: 2,
    lineHeight: 1.15,
    width:
      base.width ??
      lines.reduce((longest, line) => Math.max(longest, [...line].length), 0) * fontSize * 0.6,
    height: base.height ?? lines.length * fontSize * 1.15,
    containerId: containerId ?? null,
    textAlign: containerId ? "center" : "left",
    verticalAlign: containerId ? "middle" : "top",
    autoResize: true,
  };
}

export function compile(batch: AgentBatch, current: ReadonlyMap<string, Element>): Element[] {
  const output = [...batch.elements];
  const reserved = new Set([...batch.elements, ...batch.operations].map(({ id }) => id));
  for (const op of batch.operations) {
    const old = current.get(op.id);
    if (op.type === "raw") {
      output.push(op.element);
      continue;
    }
    if (op.type !== "delete" && old && !old.isDeleted) {
      throw new HttpError(409, "Shape operations are create-only");
    }
    const version = nextVersion(old?.version ?? 0);
    const versionNonce = 0;
    if (op.type === "delete") {
      output.push({ id: op.id, version, versionNonce, isDeleted: true });
      continue;
    }
    const base: LiveElement = {
      id: op.id,
      type: "rectangle",
      isDeleted: false,
      version,
      versionNonce,
      x: op.x,
      y: op.y,
      width: op.width,
      height: op.height,
      index: null,
      customData: { whiteboard: { layerId: "default" } },
      seed: 1,
      angle: 0,
      strokeColor: "#1e1e1e",
      backgroundColor: "transparent",
      fillStyle: "solid",
      strokeWidth: 2,
      strokeStyle: "solid",
      roughness: 1,
      opacity: 100,
      groupIds: [],
      frameId: op.frameId ?? null,
      roundness: null,
      boundElements: null,
      updated: Date.now(),
      link: null,
      locked: false,
    };
    switch (op.type) {
      case "box": {
        const width = op.width ?? 160;
        const height = op.height ?? 88;
        output.push({ ...base, width, height });
        if (op.text) {
          const id = op.textId ?? `${op.id.slice(0, 118)}_text`;
          const existing = current.get(id);
          if (reserved.has(id)) throw new HttpError(400, "Box label ID is already in use");
          if (existing) throw new HttpError(409, "Box label ID is already in use");
          reserved.add(id);
          output.push(
            textElement(
              {
                ...base,
                id,
                version: 1,
                x: op.x + 5,
                y: op.y + (height - 23) / 2,
                width: Math.max(0, width - 10),
                height: undefined,
              },
              op.text,
              op.id,
            ),
          );
        }
        break;
      }
      case "text":
        output.push(textElement(base, op.text, op.containerId));
        break;
      case "arrow": {
        const points = op.points ?? [
          [0, 0],
          [op.width ?? 120, op.height ?? 0],
        ];
        let minX = 0;
        let maxX = 0;
        let minY = 0;
        let maxY = 0;
        for (const [x, y] of points) {
          minX = Math.min(minX, x);
          maxX = Math.max(maxX, x);
          minY = Math.min(minY, y);
          maxY = Math.max(maxY, y);
        }
        const binding = (elementId?: string | null) =>
          elementId ? { elementId, focus: 0, gap: 1, fixedPoint: null } : null;
        output.push({
          ...base,
          type: "arrow",
          width: maxX - minX,
          height: maxY - minY,
          points,
          startBinding: binding(op.startId),
          endBinding: binding(op.endId),
          startArrowhead: null,
          endArrowhead: "arrow",
          elbowed: false,
        });
        break;
      }
      case "frame":
        output.push({
          ...base,
          type: "frame",
          width: base.width ?? 480,
          height: base.height ?? 320,
          name: op.name ?? null,
        });
        break;
      case "image":
        output.push({
          ...base,
          type: "image",
          width: base.width ?? 240,
          height: base.height ?? 160,
          fileId: op.fileId,
          status: "saved",
          scale: [1, 1],
          crop: null,
        });
    }
  }
  return output.map((entry) => element.parse(entry));
}
