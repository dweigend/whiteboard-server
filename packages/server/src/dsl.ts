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

type MetadataPatch = Pick<
  Extract<AgentBatch["operations"][number], { type: "update" }>,
  "origin" | "ref"
>;

function withMetadata(customData: LiveElement["customData"], { origin, ref }: MetadataPatch) {
  const whiteboard = customData?.whiteboard;
  if (
    whiteboard !== undefined &&
    (typeof whiteboard !== "object" || whiteboard === null || Array.isArray(whiteboard))
  ) {
    throw new HttpError(
      400,
      "Origin and reference metadata require object-valued customData.whiteboard",
    );
  }
  const { ref: previousRef, ...metadata } =
    (whiteboard as Record<string, unknown> | undefined) ?? {};
  const reference = ref === undefined ? previousRef : ref;
  return {
    ...customData,
    whiteboard: {
      ...metadata,
      ...(origin === undefined ? {} : { origin }),
      ...(reference == null ? {} : { ref: reference }),
    },
  };
}

export function isTextContainer(element: LiveElement) {
  return ["rectangle", "ellipse", "diamond"].includes(element.type);
}

type ContainerUpdate = {
  container: LiveElement;
  text?: string;
};

function updateLabel(label: LiveElement, { container, text }: ContainerUpdate): LiveElement {
  const height =
    text === undefined
      ? (label.height ?? 0)
      : text.split("\n").length * Number(label.fontSize) * Number(label.lineHeight);
  return {
    ...label,
    ...(text === undefined ? {} : { text, originalText: text, height }),
    x: (container.x ?? 0) + ((container.width ?? 0) - (label.width ?? 0)) / 2,
    y: (container.y ?? 0) + ((container.height ?? 0) - height) / 2,
  };
}

export function compile(batch: AgentBatch, current: ReadonlyMap<string, Element>): Element[] {
  const output: Element[] = [];
  const containerUpdates: ContainerUpdate[] = [];
  const reserved = new Set(batch.operations.map(({ id }) => id));
  for (const op of batch.operations) {
    const old = current.get(op.id);
    if (op.type === "raw") {
      output.push(op.element);
      continue;
    }
    if (op.type === "update") {
      if (!old || old.isDeleted) throw new HttpError(404, "Live element not found");
      const {
        id: _id,
        type: _type,
        expectedVersion: _expectedVersion,
        expectedTextVersion: _expectedTextVersion,
        origin,
        ref,
        text,
        ...fields
      } = op;
      if (
        ["arrow", "line", "freedraw"].includes(old.type) &&
        (fields.width !== undefined || fields.height !== undefined)
      ) {
        throw new HttpError(400, "Cannot resize a linear element with update");
      }
      if (fields.name !== undefined && old.type !== "frame" && old.type !== "magicframe") {
        throw new HttpError(400, "Only frames can be named");
      }
      if (ref !== undefined && old.type !== "frame") {
        throw new HttpError(400, "Reference metadata requires a frame");
      }
      const container = isTextContainer(old);
      if (text !== undefined && !container && old.type !== "text") {
        throw new HttpError(400, "Text requires a text element or a container with a bound label");
      }
      const updated = {
        ...old,
        ...fields,
        ...(old.type === "text" && text !== undefined ? { text, originalText: text } : {}),
        ...(origin === undefined && ref === undefined
          ? {}
          : { customData: withMetadata(old.customData, { origin, ref }) }),
        version: nextVersion(old.version),
      };
      output.push(updated);
      if (
        container &&
        [text, fields.x, fields.y, fields.width, fields.height].some((value) => value !== undefined)
      ) {
        containerUpdates.push({ container: updated, text });
      }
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
      customData: {
        whiteboard: {
          layerId: "default",
          ...(op.origin === undefined ? {} : { origin: op.origin }),
        },
      },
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
      case "diamond":
      case "ellipse":
      case "box": {
        const width = op.width ?? 160;
        const height = op.height ?? 88;
        output.push({ ...base, type: op.type === "box" ? "rectangle" : op.type, width, height });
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
                y: op.y + (height - op.text.split("\n").length * 23) / 2,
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
          startArrowhead: op.startArrowhead ?? null,
          endArrowhead: op.endArrowhead === undefined ? "arrow" : op.endArrowhead,
          strokeStyle: op.strokeStyle ?? base.strokeStyle,
          strokeWidth: op.strokeWidth ?? base.strokeWidth,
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
          ...(op.ref ? { customData: withMetadata(base.customData, { ref: op.ref }) } : {}),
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
  if (containerUpdates.length) {
    // Resolve against the batch result so explicit edits to a label and its container compose.
    const positions = new Map(output.map((el, index) => [el.id, index]));
    const labels = new Map<string, LiveElement>();
    const projected = new Map(current);
    for (const el of output) projected.set(el.id, el);
    for (const el of projected.values()) {
      if (!el.isDeleted && el.type === "text" && el.containerId) labels.set(el.containerId, el);
    }
    for (const update of containerUpdates) {
      const label = labels.get(update.container.id);
      if (!label) {
        if (update.text !== undefined) throw new HttpError(400, "Container has no bound label");
        continue;
      }
      const updated = updateLabel(label, update);
      const position = positions.get(label.id);
      if (position === undefined) output.push({ ...updated, version: nextVersion(label.version) });
      else output[position] = updated;
    }
  }
  return output.map((entry) => element.parse(entry));
}
