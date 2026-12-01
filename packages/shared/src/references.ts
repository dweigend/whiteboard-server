import type { LiveElement } from "./index";

type ReferenceFields = "containerId" | "frameId" | "startBinding" | "endBinding";
type References = Partial<Pick<LiveElement, ReferenceFields>>;

function isFrame(el?: LiveElement) {
  return el?.type === "frame" || el?.type === "magicframe";
}

function isBindable(el?: LiveElement) {
  return (
    !!el &&
    ([
      "rectangle",
      "diamond",
      "ellipse",
      "image",
      "iframe",
      "embeddable",
      "frame",
      "magicframe",
    ].includes(el.type) ||
      (el.type === "text" && !el.containerId))
  );
}

export function brokenReferences(
  el: LiveElement,
  elements: ReadonlyMap<string, LiveElement>,
): ReferenceFields[] {
  const broken: ReferenceFields[] = [];
  if (el.containerId) {
    const parent = elements.get(el.containerId);
    if (
      el.type !== "text" ||
      !parent ||
      !["rectangle", "diamond", "ellipse", "arrow"].includes(parent.type)
    ) {
      broken.push("containerId");
    }
  }
  if (el.frameId && (el.frameId === el.id || !isFrame(elements.get(el.frameId)) || isFrame(el))) {
    broken.push("frameId");
  }
  for (const field of ["startBinding", "endBinding"] as const) {
    const target = el[field]?.elementId;
    if (target && (el.type !== "arrow" || target === el.id || !isBindable(elements.get(target))))
      broken.push(field);
  }
  return broken;
}

export function repairReferences(elements: ReadonlyMap<string, LiveElement>): LiveElement[] {
  const fields = new Map<string, References>();
  const backlinks = new Map<string, NonNullable<LiveElement["boundElements"]>>();
  const previous = new Map<
    string,
    Map<string, NonNullable<LiveElement["boundElements"]>[number]>
  >();
  for (const el of elements.values()) {
    if (el.boundElements?.length) {
      previous.set(
        el.id,
        new Map(el.boundElements.map((entry) => [`${entry.type}:${entry.id}`, entry])),
      );
    }
  }
  const link = (target: string, el: LiveElement, type: "arrow" | "text") => {
    const links = backlinks.get(target) ?? [];
    const existing = previous.get(target)?.get(`${type}:${el.id}`);
    links.push(existing ?? { id: el.id, type });
    backlinks.set(target, links);
  };

  for (const el of [...elements.values()].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  )) {
    const broken = brokenReferences(el, elements);
    const updates: References = {};
    for (const field of broken) Object.assign(updates, { [field]: null });
    if (el.containerId && !broken.includes("containerId")) {
      if (backlinks.get(el.containerId)?.some((entry) => entry.type === "text")) {
        updates.containerId = null;
      } else {
        link(el.containerId, el, "text");
      }
    }
    const targets = new Set<string>();
    for (const field of ["startBinding", "endBinding"] as const) {
      const target = el[field]?.elementId;
      if (target && !broken.includes(field)) targets.add(target);
    }
    for (const target of targets) link(target, el, "arrow");
    if (Object.keys(updates).length) fields.set(el.id, updates);
  }

  const repaired: LiveElement[] = [];
  for (const el of elements.values()) {
    const links = backlinks.get(el.id) ?? [];
    const changed =
      links.length !== (el.boundElements?.length ?? 0) ||
      links.some((entry) => previous.get(el.id)?.get(`${entry.type}:${entry.id}`) !== entry);
    const patch = fields.get(el.id);
    if (patch || changed) {
      repaired.push({
        ...el,
        ...patch,
        ...(changed ? { boundElements: links.length ? links : null } : {}),
      });
    }
  }
  return repaired;
}
