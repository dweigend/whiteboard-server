import {
  type AgentBatch,
  type Bounds,
  type ImportMermaidRequest,
  mermaidSupportedTypes,
} from "@whiteboard/shared";
import { HttpError } from "./errors";

type Operation = Exclude<AgentBatch["operations"][number], { type: "update" | "delete" | "raw" }>;
type WithoutId<T> = T extends Operation ? Omit<T, "id"> : never;
type Arrow = Extract<Operation, { type: "arrow" }>;
type Point = [number, number];
type Shape = "box" | "diamond" | "ellipse";
type Direction = "TD" | "TB" | "LR" | "RL" | "BT";
type Node = { key: string; label: string; shape: Shape; group?: string };
type Edge = { from: string; to: string; operator: string; label?: string };
type Group = { key: string; title: string };
type Statement = { text: string; line: number };

const identifier = String.raw`[\p{L}\p{N}_]+(?:-[\p{L}\p{N}_]+)*`;
const readId = new RegExp(`^${identifier}`, "u");
const ignoredDirective = new RegExp(
  `^(?:(?:style|classDef|linkStyle|click)\\s+${identifier}(?:,\\s*${identifier})*\\s+\\S|class\\s+${identifier}(?:,\\s*${identifier})*\\s+${identifier}$)`,
  "u",
);

function invalid(message: string, line?: number): never {
  throw new HttpError(400, `${line === undefined ? "" : `Line ${line}: `}${message}`);
}

function label(value: string) {
  const clean = value
    .trim()
    .replace(/^"([\s\S]*)"$/, "$1")
    .replaceAll('\\"', '"');
  return clean.replaceAll(/<br\s*\/?>|\\n/gi, "\n");
}

function statements(source: string): Statement[] {
  return source.split(/\r?\n/).flatMap((raw, index) => {
    let quoted = false;
    let piped = false;
    const delimiters: string[] = [];
    const result: Statement[] = [];
    let start = 0;
    const emit = (end: number) => {
      const text = raw.slice(start, end).trim();
      if (text) result.push({ text, line: index + 1 });
    };
    for (let cursor = 0; cursor < raw.length; cursor++) {
      const char = raw[cursor];
      if (quoted && char === "\\") {
        cursor++;
        continue;
      }
      if (char === '"') quoted = !quoted;
      if (quoted) continue;
      if (!delimiters.length && char === "|") piped = !piped;
      if (piped) continue;
      if (raw.startsWith("%%", cursor)) {
        emit(cursor);
        return result;
      }
      if (char === "[" || char === "(" || char === "{") delimiters.push(char);
      if (char === "]" && delimiters.at(-1) === "[") delimiters.pop();
      if (char === ")" && delimiters.at(-1) === "(") delimiters.pop();
      if (char === "}" && delimiters.at(-1) === "{") delimiters.pop();
      if (char === ";" && !delimiters.length) {
        emit(cursor);
        start = cursor + 1;
      }
    }
    emit(raw.length);
    return result;
  });
}

function graphModel() {
  const nodes = new Map<string, Node>();
  const edges: Edge[] = [];
  function node(key: string, fields: Partial<Omit<Node, "key">> = {}) {
    const existing = nodes.get(key);
    if (!existing && nodes.size >= 200) invalid("Mermaid diagrams are limited to 200 nodes");
    const entry = {
      ...existing,
      key,
      label: existing?.label ?? key,
      shape: existing?.shape ?? "box",
      ...fields,
    } satisfies Node;
    nodes.set(key, entry);
    return entry;
  }
  function edge(value: Edge) {
    if (edges.length >= 400) invalid("Mermaid diagrams are limited to 400 edges");
    edges.push(value);
  }
  return { nodes, edges, node, edge };
}

const shapes = [
  ["([", "])", "box"],
  ["((", "))", "ellipse"],
  ["(", ")", "box"],
  ["[", "]", "box"],
  ["{", "}", "diamond"],
] as const;

function closingIndex(input: string, closing: string, line: number) {
  let quoted = false;
  for (let index = 0; index < input.length; index++) {
    if (quoted && input[index] === "\\") index++;
    else if (input[index] === '"') quoted = !quoted;
    else if (!quoted && input.startsWith(closing, index)) return index;
  }
  invalid(`Missing ${closing} near ${JSON.stringify(input)}`, line);
}

function flowNode(input: string, line: number) {
  const key =
    readId.exec(input)?.[0] ??
    invalid(`Expected a flowchart node ID near ${JSON.stringify(input)}`, line);
  const rest = input.slice(key.length).trimStart();
  const shape = shapes.find(([opening]) => rest.startsWith(opening));
  if (!shape) return { key, rest };
  const [opening, closing, type] = shape;
  const body = rest.slice(opening.length);
  const end = closingIndex(body, closing, line);
  return {
    key,
    shape: type,
    label: label(body.slice(0, end)),
    rest: body.slice(end + closing.length).trimStart(),
  };
}

function flowEdge(input: string, { text, line }: Statement) {
  const direct = /^(<-->|-\.->|==>|-->|---)/.exec(input)?.[0];
  if (direct) {
    const rest = input.slice(direct.length).trimStart();
    if (!rest.startsWith("|")) return { operator: direct, rest };
    const body = rest.slice(1);
    const end = closingIndex(body, "|", line);
    return {
      operator: direct,
      label: label(body.slice(0, end)),
      rest: body.slice(end + 1).trimStart(),
    };
  }
  if (input.startsWith("-- ")) {
    const body = input.slice(3);
    const end = closingIndex(body, "-->", line);
    return {
      operator: "-->",
      label: label(body.slice(0, end)),
      rest: body.slice(end + 3).trimStart(),
    };
  }
  invalid(`Unsupported or malformed flowchart statement ${JSON.stringify(text)}`, line);
}

function parseFlow(lines: Statement[]) {
  const graph = graphModel();
  const groups: Group[] = [];
  let group: Group | undefined;
  for (const { text, line } of lines) {
    if (ignoredDirective.test(text)) continue;
    if (text === "end") {
      if (!group || ![...graph.nodes.values()].some((node) => node.group === group?.key)) {
        invalid("Unexpected end or empty subgraph", line);
      }
      group = undefined;
      continue;
    }
    if (/^subgraph\s/.test(text)) {
      if (group) invalid("Nested subgraphs are unsupported", line);
      const body = text.slice(8).trim();
      const named = /^(\S+)\s*\[/.exec(body);
      let title = label(body);
      if (named?.[1]) {
        const node = flowNode(body, line);
        if (!node.shape || node.rest) invalid("Invalid subgraph title", line);
        title = node.label || named[1];
      }
      if (!title) invalid("Expected a subgraph title", line);
      group = { key: `:${groups.length}`, title };
      groups.push(group);
      continue;
    }
    const register = ({ key, label, shape }: ReturnType<typeof flowNode>) =>
      graph.node(key, {
        ...(label !== undefined && { label, shape }),
        ...(group && !graph.nodes.has(key) && { group: group.key }),
      });
    let current = flowNode(text, line);
    register(current);
    while (current.rest) {
      const { operator, label, rest } = flowEdge(current.rest, { text, line });
      const next = flowNode(rest, line);
      register(next);
      graph.edge({ from: current.key, to: next.key, operator, label });
      current = next;
    }
  }
  if (group) invalid("Unclosed subgraph");
  return { ...graph, groups };
}

const classHead = new RegExp(`^class\\s+(${identifier})(?:\\s*\\{(.*))?$`, "u");
const classMember = new RegExp(`^(${identifier})\\s*:\\s*(.+)$`, "u");
const relation = new RegExp(
  `^(${identifier})\\s*(?:"[^"]*"\\s*)?(<\\|--|--\\|>|<\\|\\.\\.|\\.\\.\\|>|\\*--|--\\*|o--|--o|-->|<--|\\.\\.>|<\\.\\.|--|\\.\\.)\\s*(?:"[^"]*"\\s*)?(${identifier})(?:\\s*:\\s*(.+))?$`,
  "u",
);

function parseClasses(lines: Statement[]) {
  const graph = graphModel();
  const members = new Map<string, string[]>();
  let block: string | undefined;
  function member(key: string, text: string) {
    const entries = members.get(key) ?? [];
    entries.push(label(text));
    members.set(key, entries);
  }
  for (const { text, line } of lines) {
    const head = classHead.exec(text);
    if (!block && head?.[1]) {
      graph.node(head[1]);
      if (head[2] === undefined) continue;
      block = head[1];
    }
    if (block) {
      const body = (head?.[2] ?? text).trim();
      const end = body.indexOf("}");
      if (end !== -1 && end !== body.length - 1) invalid("Unexpected text after class block", line);
      const entry = (end === -1 ? body : body.slice(0, end)).trim();
      if (entry.includes("{")) invalid("Unexpected class block", line);
      for (const value of entry.split(";")) if (value.trim()) member(block, value.trim());
      if (end !== -1) block = undefined;
      continue;
    }
    if (ignoredDirective.test(text)) continue;
    const item = classMember.exec(text);
    if (item?.[1] && item[2]) {
      graph.node(item[1]);
      member(item[1], item[2]);
      continue;
    }
    const edge = relation.exec(text);
    if (!edge?.[1] || !edge[2] || !edge[3])
      invalid(`Unsupported or malformed class statement ${JSON.stringify(text)}`, line);
    const [, from, operator, to, caption] = edge;
    graph.node(from);
    graph.node(to);
    graph.edge({ from, to, operator, label: caption && label(caption) });
  }
  if (block) invalid("Unclosed class block");
  for (const [key, entries] of members) graph.node(key, { label: [key, ...entries].join("\n") });
  return { ...graph, groups: [] };
}

type Note = { side: string; participants: string[]; label: string };
const participant = new RegExp(
  `^(?:participant|actor)\\s+(${identifier})(?:\\s+as\\s+(.+))?$`,
  "u",
);
const message = new RegExp(
  `^(${identifier})\\s*(-->>|-->|->>|->)\\s*(${identifier})\\s*:\\s*(.*)$`,
  "u",
);
const note = new RegExp(
  `^Note\\s+(over|left of|right of)\\s+(${identifier})(?:\\s*,\\s*(${identifier}))?\\s*:\\s*(.+)$`,
  "iu",
);

function parseSequence(lines: Statement[]) {
  const graph = graphModel();
  const events: (Edge | Note)[] = [];
  for (const { text, line } of lines) {
    const declared = participant.exec(text);
    if (declared?.[1]) {
      graph.node(declared[1], declared[2] ? { label: label(declared[2]) } : {});
      continue;
    }
    const sent = message.exec(text);
    if (sent?.[1] && sent[2] && sent[3]) {
      const [, from, operator, to, caption] = sent;
      graph.node(from);
      graph.node(to);
      const edge = { from, to, operator, label: label(caption ?? "") };
      graph.edge(edge);
      events.push(edge);
      continue;
    }
    const written = note.exec(text);
    if (!written?.[1] || !written[2] || !written[4])
      invalid(`Unsupported or malformed sequence statement ${JSON.stringify(text)}`, line);
    const side = written[1].toLowerCase();
    if (written[3] && side !== "over")
      invalid("Only notes over participants may name two participants", line);
    const participants = written[3] ? [written[2], written[3]] : [written[2]];
    for (const key of participants) graph.node(key);
    if (events.length - graph.edges.length >= 200)
      invalid("Sequence diagrams are limited to 200 notes");
    events.push({ side, participants, label: label(written[4]) });
  }
  return { ...graph, events };
}

function wrap(text: string) {
  return text
    .split("\n")
    .flatMap((line) => {
      const result: string[] = [];
      let rest = [...line];
      while (rest.length > 32) {
        const space = rest.slice(0, 33).lastIndexOf(" ");
        const end = space > 0 ? space : 32;
        result.push(rest.slice(0, end).join(""));
        rest = rest.slice(end + Number(space > 0));
      }
      result.push(rest.join(""));
      return result;
    })
    .join("\n");
}

function textSize(text: string) {
  const lines = text.split("\n");
  const width = Math.max(
    ...lines.map((line) =>
      [...line].reduce(
        (sum, char) => sum + (/[\x20-\x7e]/.test(char) && !/[MW@]/.test(char) ? 13 : 20),
        0,
      ),
    ),
  );
  return { width: Math.max(20, width), height: lines.length * 23 };
}

function nodeSize(text: string, shape: Shape) {
  const { width, height } = textSize(text);
  const scale = shape === "diamond" ? 2 : shape === "ellipse" ? 1.5 : 1;
  return {
    width: Math.max(116, Math.ceil(width * scale + 36)),
    height: Math.max(58, Math.ceil(height * scale + 26)),
  };
}

function enclose(boxes: Bounds[], padding = 0): Bounds {
  const x = Math.min(...boxes.map((box) => box.x)) - padding;
  const y = Math.min(...boxes.map((box) => box.y)) - padding;
  return {
    x,
    y,
    width: Math.max(...boxes.map((box) => box.x + box.width)) - x + padding,
    height: Math.max(...boxes.map((box) => box.y + box.height)) - y + padding,
  };
}

function pointBounds(points: Point[]) {
  return enclose(points.map(([x, y]) => ({ x, y, width: 0, height: 0 })));
}

function emitter(prefix: string, origin?: string) {
  const operations: Operation[] = [];
  const bounds: Bounds[] = [];
  function add(operation: WithoutId<Operation>) {
    const id = `${prefix}_${bounds.length}`;
    operations.push({ ...operation, id, expectedVersion: 0, origin });
    if (operation.type === "arrow" && operation.points) {
      bounds.push(
        pointBounds(operation.points.map(([x, y]) => [x + operation.x, y + operation.y])),
      );
    } else {
      bounds.push({
        x: operation.x,
        y: operation.y,
        width: operation.width ?? 0,
        height: operation.height ?? 0,
      });
    }
    return id;
  }
  function arrow(points: Point[], style: Partial<Arrow>) {
    const [x, y] = points[0] ?? [0, 0];
    add({ ...style, type: "arrow", x, y, points: points.map(([px, py]) => [px - x, py - y]) });
  }
  function text(value: string, center: number, y: number, frameId?: string) {
    if (!value) return;
    const size = textSize(value);
    add({ ...size, type: "text", text: value, x: center - size.width / 2, y, frameId });
  }
  return { add, arrow, text, operations, bounds };
}
type Emitter = ReturnType<typeof emitter>;

type Sized = { key: string; width: number; height: number };

function layers(items: Sized[], edges: Edge[]) {
  const outgoing = new Map(items.map(({ key }) => [key, new Set<string>()]));
  for (const { from, to } of edges) if (from !== to) outgoing.get(from)?.add(to);
  const active = new Set<string>();
  const visited = new Set<string>();
  const ordered: string[] = [];
  function visit(key: string) {
    if (visited.has(key)) return;
    visited.add(key);
    active.add(key);
    for (const next of outgoing.get(key) ?? []) {
      // Route back edges without letting cycles influence the rank.
      if (active.has(next)) outgoing.get(key)?.delete(next);
      else visit(next);
    }
    active.delete(key);
    ordered.push(key);
  }
  for (const { key } of items) visit(key);
  const ranks = new Map<string, number>();
  for (const key of ordered.reverse()) {
    for (const next of outgoing.get(key) ?? []) {
      ranks.set(next, Math.max(ranks.get(next) ?? 0, (ranks.get(key) ?? 0) + 1));
    }
  }
  const result: Sized[][] = [];
  for (const item of items) {
    const rank = ranks.get(item.key) ?? 0;
    const layer = result[rank] ?? [];
    layer.push(item);
    result[rank] = layer;
  }
  return result;
}

function arrange(items: Sized[], edges: Edge[], direction: Direction) {
  const horizontal = direction === "LR" || direction === "RL";
  const reversed = direction === "RL" || direction === "BT";
  const primary = horizontal ? "width" : "height";
  const cross = horizontal ? "height" : "width";
  const ranks = layers(items, edges);
  if (reversed) ranks.reverse();
  const labelGap = Math.max(
    0,
    ...edges.map(({ label }) => (label ? textSize(wrap(label))[primary] : 0)),
  );
  const result = new Map<string, Bounds>();
  const rankWidths = ranks.map((rank) => rank.reduce((sum, item) => sum + item[cross] + 88, -88));
  const crossSize = Math.max(0, ...rankWidths);
  let offset = 0;
  for (const [index, rank] of ranks.entries()) {
    const size = Math.max(...rank.map((item) => item[primary]));
    let lane = (crossSize - (rankWidths[index] ?? 0)) / 2;
    for (const item of rank) {
      const along = offset + (size - item[primary]) / 2;
      result.set(item.key, {
        x: horizontal ? along : lane,
        y: horizontal ? lane : along,
        width: item.width,
        height: item.height,
      });
      lane += item[cross] + 88;
    }
    offset += size + labelGap + 100;
  }
  return result;
}

function edgeStyle(operator: string): Partial<Arrow> {
  const startArrowhead = operator.startsWith("<|")
    ? "triangle"
    : operator.startsWith("<")
      ? "arrow"
      : operator.startsWith("*")
        ? "diamond"
        : operator.startsWith("o")
          ? "diamond_outline"
          : null;
  const endArrowhead = operator.endsWith("|>")
    ? "triangle"
    : operator.endsWith(">")
      ? "arrow"
      : operator.endsWith("*")
        ? "diamond"
        : operator.endsWith("o")
          ? "diamond_outline"
          : null;
  return {
    startArrowhead,
    endArrowhead,
    strokeStyle:
      operator.includes("..") || operator === "-->>"
        ? "dashed"
        : operator === "-.->"
          ? "dotted"
          : "solid",
    strokeWidth: operator === "==>" ? 4 : 2,
  };
}

function intersects([x, y]: Point, [nextX, nextY]: Point, box: Bounds) {
  return (
    Math.min(x, nextX) < box.x + box.width + 3 &&
    Math.max(x, nextX) > box.x - 3 &&
    Math.min(y, nextY) < box.y + box.height + 3 &&
    Math.max(y, nextY) > box.y - 3
  );
}

type Side = "right" | "left" | "bottom" | "top";
const opposite: Record<Side, Side> = { right: "left", left: "right", bottom: "top", top: "bottom" };

function port(box: Bounds, side: Side): Point {
  switch (side) {
    case "right":
      return [box.x + box.width, box.y + box.height / 2];
    case "left":
      return [box.x, box.y + box.height / 2];
    case "bottom":
      return [box.x + box.width / 2, box.y + box.height];
    case "top":
      return [box.x + box.width / 2, box.y];
  }
}

function orthogonal(start: Point, end: Point, channel: number, xAxis: boolean) {
  const turns: Point[] = xAxis
    ? [
        [channel, start[1]],
        [channel, end[1]],
      ]
    : [
        [start[0], channel],
        [end[0], channel],
      ];
  return [start, ...turns, end].filter(
    ([x, y], i, all) => x !== all[i - 1]?.[0] || y !== all[i - 1]?.[1],
  );
}

function segments(points: Point[]): [Point, Point][] {
  return points.slice(1).flatMap((point, index) => {
    const previous = points[index];
    return previous ? [[previous, point]] : [];
  });
}

function connector(
  from: Bounds,
  to: Bounds,
  obstacles: Bounds[],
  horizontal: boolean,
  lane: number,
) {
  const gap = 20 + lane * 8;
  if (from === to) {
    const right = from.x + from.width + gap;
    const top = from.y - gap;
    const start = port(from, "right");
    const end = port(to, "top");
    return [start, [right, start[1]], [right, top], [end[0], top], end] satisfies Point[];
  }
  const axes = horizontal ? [true, false] : [false, true];
  let fallback: Point[] | undefined;
  const clear = (points: Point[]) =>
    !segments(points).some(([start, end]) => obstacles.some((box) => intersects(start, end, box)));
  for (const detour of lane ? [true, false] : [false, true]) {
    for (const xAxis of detour ? [...axes].reverse() : axes) {
      const axis = xAxis ? 0 : 1;
      const positive: Side = xAxis ? "right" : "bottom";
      const negative = opposite[positive];
      const low = (box: Bounds) => (xAxis ? box.x : box.y);
      const high = (box: Bounds) => low(box) + (xAxis ? box.width : box.height);
      if (detour) {
        const outer = enclose([from, to, ...obstacles], gap);
        const sides = lane % 2 === 0 ? [positive, negative] : [negative, positive];
        for (const side of sides) {
          const channels =
            side === positive
              ? [Math.max(high(from), high(to)) + gap, high(outer)]
              : [Math.min(low(from), low(to)) - gap, low(outer)];
          for (const channel of channels) {
            const points = orthogonal(port(from, side), port(to, side), channel, xAxis);
            if (clear(points)) return points;
          }
        }
        continue;
      }
      const side = high(from) <= low(to) ? positive : negative;
      const start = port(from, side);
      const end = port(to, opposite[side]);
      if (side === negative && end[axis] >= start[axis]) continue;
      const middle = (start[axis] + end[axis]) / 2;
      const channels = [middle, ...obstacles.flatMap((box) => [low(box) - 12, high(box) + 12])];
      channels.sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle));
      for (const channel of channels) {
        if (
          channel <= Math.min(start[axis], end[axis]) ||
          channel >= Math.max(start[axis], end[axis])
        )
          continue;
        const points = orthogonal(start, end, channel, xAxis);
        fallback ??= points;
        if (clear(points)) return points;
      }
    }
  }
  return fallback ?? [port(from, "right"), port(to, "left")];
}

function inside(box: Bounds, frame?: Bounds) {
  return (
    !frame ||
    (box.x >= frame.x &&
      box.y >= frame.y &&
      box.x + box.width <= frame.x + frame.width &&
      box.y + box.height <= frame.y + frame.height)
  );
}

function captionPosition(
  points: Point[],
  size: { width: number; height: number },
  obstacles: Bounds[],
  frame?: Bounds,
) {
  const route = segments(points);
  const { width, height } = size;
  const free = (box: Bounds) =>
    !obstacles.some((other) =>
      intersects([box.x, box.y], [box.x + box.width, box.y + box.height], other),
    ) && !route.some(([start, end]) => intersects(start, end, box));
  const options = route
    .map(([start, end]) => {
      const x = (start[0] + end[0]) / 2;
      const y = (start[1] + end[1]) / 2;
      const horizontal = start[1] === end[1];
      return horizontal
        ? {
            room: Math.abs(start[0] - end[0]) / width,
            choices: [
              [x - width / 2, y - height - 8],
              [x - width / 2, y + 8],
            ] as Point[],
          }
        : {
            room: Math.abs(start[1] - end[1]) / height,
            choices: [
              [x + 8, y - height / 2],
              [x - width - 8, y - height / 2],
            ] as Point[],
          };
    })
    .sort((a, b) => b.room - a.room)
    .flatMap(({ choices }) => choices.map(([x, y]) => ({ x, y, width, height })));
  const near = options.find((box) => inside(box, frame) && free(box)) ?? options.find(free);
  if (near) return near;
  const area = pointBounds(points);
  const box = { ...size, x: area.x + (area.width - width) / 2, y: area.y + area.height + 8 };
  while (!free(box)) box.y += height + 8;
  return box;
}

function drawGraph(graph: ReturnType<typeof parseFlow>, direction: Direction, output: Emitter) {
  const nodes = [...graph.nodes.values()].map((node) => {
    const label = wrap(node.label);
    return { ...node, label, ...nodeSize(label, node.shape) };
  });
  const layouts = graph.groups.map((group) => {
    const members = nodes.filter((node) => node.group === group.key);
    const edges = graph.edges.filter(
      ({ from, to }) =>
        graph.nodes.get(from)?.group === group.key && graph.nodes.get(to)?.group === group.key,
    );
    const positions = arrange(members, edges, direction);
    const size = enclose([...positions.values()], 36);
    return {
      ...group,
      width: Math.max(size.width, textSize(group.title).width + 36),
      height: size.height,
      positions,
    };
  });
  const rootEdges = graph.edges
    .map((edge) => ({
      ...edge,
      from: graph.nodes.get(edge.from)?.group ?? edge.from,
      to: graph.nodes.get(edge.to)?.group ?? edge.to,
    }))
    .filter(({ from, to }) => from !== to);
  const root = arrange([...nodes.filter((node) => !node.group), ...layouts], rootEdges, direction);
  const ids = new Map<string, string>();
  const groups = new Map<string, string>();
  const placed = new Map<string, Bounds>();
  for (const group of layouts) {
    const box = root.get(group.key);
    if (!box) continue;
    groups.set(group.key, output.add({ ...box, type: "frame", name: group.title }));
    for (const [key, bounds] of group.positions) {
      placed.set(key, { ...bounds, x: bounds.x + box.x + 36, y: bounds.y + box.y + 36 });
    }
  }
  for (const node of nodes) {
    const box = placed.get(node.key) ?? root.get(node.key);
    if (!box) continue;
    placed.set(node.key, box);
    ids.set(
      node.key,
      output.add({
        ...box,
        type: node.shape,
        text: node.label,
        frameId: node.group ? groups.get(node.group) : undefined,
      }),
    );
  }
  const lanes = new Map<string, number>();
  const captions: Bounds[] = [];
  for (const edge of graph.edges) {
    const from = placed.get(edge.from);
    const to = placed.get(edge.to);
    if (!from || !to) continue;
    const group = graph.nodes.get(edge.from)?.group;
    const frameId =
      group && group === graph.nodes.get(edge.to)?.group ? groups.get(group) : undefined;
    const pair = [edge.from, edge.to].sort().join(":");
    const lane = lanes.get(pair) ?? 0;
    lanes.set(pair, lane + 1);
    const obstacles = [...placed.values()].filter((box) => box !== from && box !== to);
    const frame = group && frameId ? root.get(group) : undefined;
    const points = connector(
      from,
      to,
      [...obstacles, ...captions],
      direction === "LR" || direction === "RL",
      lane,
    );
    output.arrow(points, {
      ...edgeStyle(edge.operator),
      startId: ids.get(edge.from),
      endId: ids.get(edge.to),
      frameId: inside(pointBounds(points), frame) ? frameId : undefined,
    });
    if (edge.label) {
      const value = wrap(edge.label);
      const box = captionPosition(
        points,
        textSize(value),
        [...placed.values(), ...captions],
        frame,
      );
      captions.push(box);
      output.text(value, box.x + box.width / 2, box.y, inside(box, frame) ? frameId : undefined);
    }
  }
}

function drawSequence(graph: ReturnType<typeof parseSequence>, output: Emitter) {
  const events = graph.events.map((event) => ({ ...event, label: wrap(event.label ?? "") }));
  const participants = [...graph.nodes.values()].map((node) => {
    const label = wrap(node.label);
    return { ...node, label, ...nodeSize(label, "box") };
  });
  const spacing = Math.max(110, ...events.map((event) => textSize(event.label).width + 52));
  const headerHeight = Math.max(...participants.map(({ height }) => height));
  const centers = new Map<string, number>();
  let left = 0;
  for (const entry of participants) {
    centers.set(entry.key, left + entry.width / 2);
    output.add({
      type: "box",
      x: left,
      y: 0,
      width: entry.width,
      height: headerHeight,
      text: entry.label,
    });
    left += entry.width + spacing;
  }
  let y = headerHeight + 28;
  const firstEvent = output.operations.length;
  for (const event of events) {
    const { width, height } = textSize(event.label);
    if ("side" in event) {
      const [first, second = first] = event.participants.map((key) => centers.get(key) ?? 0);
      const min = Math.min(first ?? 0, second ?? 0);
      const max = Math.max(first ?? 0, second ?? 0);
      const noteWidth = Math.max(max - min + 40, width + 32);
      const x =
        event.side === "left of"
          ? min - noteWidth - 20
          : event.side === "right of"
            ? max + 20
            : (min + max - noteWidth) / 2;
      output.add({ type: "box", x, y, width: noteWidth, height: height + 24, text: event.label });
      y += height + 54;
      continue;
    }
    const from = centers.get(event.from) ?? 0;
    const to = centers.get(event.to) ?? 0;
    const lineY = y + (event.label ? height + 8 : 0);
    const loop = 42;
    const points: Point[] =
      from === to
        ? [
            [from, lineY],
            [from + loop, lineY],
            [from + loop, lineY + 28],
            [from, lineY + 28],
          ]
        : [
            [from, lineY],
            [to, lineY],
          ];
    output.text(event.label, from === to ? from + loop / 2 : (from + to) / 2, y);
    output.arrow(points, {
      endArrowhead: event.operator.endsWith(">>") ? "arrow" : null,
      strokeStyle: event.operator.startsWith("--") ? "dashed" : "solid",
    });
    y = lineY + (from === to ? 58 : 30);
  }
  const eventsToDraw = output.operations.splice(firstEvent);
  for (const center of centers.values()) {
    output.arrow(
      [
        [center, headerHeight],
        [center, y],
      ],
      { strokeStyle: "dashed", strokeWidth: 1, endArrowhead: null },
    );
  }
  // Draw events over the lifelines.
  output.operations.push(...eventsToDraw);
}

export function compileMermaid(input: ImportMermaidRequest, prefix: string) {
  const [header, ...lines] = statements(input.source);
  const output = emitter(prefix, input.origin);
  const flow = /^(?:flowchart|graph)(?:\s+(TD|TB|LR|RL|BT))?$/.exec(header?.text ?? "");
  let diagramType: "flowchart" | "sequenceDiagram" | "classDiagram";
  if (flow) {
    diagramType = "flowchart";
    const graph = parseFlow(lines);
    if (!graph.nodes.size) invalid("Diagram has no nodes");
    drawGraph(graph, (flow[1] ?? "TD") as Direction, output);
  } else if (header?.text === "sequenceDiagram") {
    diagramType = "sequenceDiagram";
    const graph = parseSequence(lines);
    if (!graph.nodes.size) invalid("Diagram has no participants");
    drawSequence(graph, output);
  } else if (header?.text === "classDiagram") {
    diagramType = "classDiagram";
    const graph = parseClasses(lines);
    if (!graph.nodes.size) invalid("Diagram has no classes");
    drawGraph(graph, "TD", output);
  } else {
    invalid(
      `Empty, malformed or unsupported Mermaid diagram. ${mermaidSupportedTypes}`,
      header?.line,
    );
  }
  if (input.frameTitle !== undefined) {
    const children = [...output.operations];
    const frame = output.add({
      ...enclose(output.bounds, 36),
      type: "frame",
      name: input.frameTitle,
    });
    for (const child of children) if (child.type !== "frame") child.frameId ??= frame;
    const wrapper = output.operations.pop();
    if (wrapper) output.operations.unshift(wrapper);
  }
  return { diagramType, operations: output.operations, bounds: enclose(output.bounds) };
}
