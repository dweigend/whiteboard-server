import { expect, test } from "bun:test";
import { agentBatch, diagnoseLayout, importMermaidRequest } from "@whiteboard/shared";
import { compile } from "../src/dsl";
import { compileMermaid } from "../src/mermaid";

function diagram(source: string) {
  const result = compileMermaid(importMermaidRequest.parse({ source }), "test");
  const elements = compile(
    agentBatch.parse({ operations: result.operations, idempotencyKey: "test" }),
    new Map(),
  ).filter((element) => !element.isDeleted);
  const named = (label: string) => {
    const id = elements.find((el) => el.type === "text" && el.text === label)?.containerId;
    const element = elements.find((el) => el.id === id);
    if (!element) throw new Error(`Missing shape for ${label}`);
    return element;
  };
  return { ...result, elements, named, arrows: elements.filter(({ type }) => type === "arrow") };
}

test("flowchart parses shapes, semicolons, comments, subgraphs, edge labels and cycles", () => {
  const source = `%% leading comment
flowchart TD;
subgraph stages ["Review stages"]
  A["Draft; 20%% done"] -->|submit| B{"Review?"} -.-> C((Done)) %% trailing comment
  C -- start again --> A
  D(Rounded) --- E([Pill]) ==> F
end
  F <--> G
`;
  const result = diagram(source);
  const { named, arrows, elements } = result;
  const frame = elements.find(({ type }) => type === "frame");
  expect(frame?.name).toBe("Review stages");
  expect(named("Draft; 20%% done")).toMatchObject({ type: "rectangle", frameId: frame?.id });
  expect(named("Review?")).toMatchObject({ type: "diamond", frameId: frame?.id });
  expect(named("Done")).toMatchObject({ type: "ellipse", frameId: frame?.id });
  expect(named("Rounded").type).toBe("rectangle");
  expect(named("Pill").type).toBe("rectangle");
  expect(named("G").frameId).toBeNull();
  expect(arrows).toHaveLength(6);
  expect(
    arrows.map(({ strokeStyle, strokeWidth, startArrowhead, endArrowhead }) => [
      strokeStyle,
      strokeWidth,
      startArrowhead,
      endArrowhead,
    ]),
  ).toEqual([
    ["solid", 2, null, "arrow"],
    ["dotted", 2, null, "arrow"],
    ["solid", 2, null, "arrow"],
    ["solid", 2, null, null],
    ["solid", 4, null, "arrow"],
    ["solid", 2, "arrow", "arrow"],
  ]);
  expect(elements.map(({ text }) => text)).toEqual(
    expect.arrayContaining(["submit", "start again"]),
  );
  expect(named("Draft; 20%% done").y).toBeLessThan(named("Review?").y ?? 0);
  expect(diagnoseLayout(elements)).toEqual([]);
  expect(compileMermaid({ source }, "test").operations).toEqual(result.operations);
});

test("return connectors take a separate path from forward connectors", () => {
  const { arrows } = diagram("flowchart TD; A --> B; B -.-> A; B --> C; C --> A");
  const [forward, reverse, , cycle] = arrows;
  expect(forward?.width).toBe(0);
  expect(reverse?.width).toBeGreaterThan(0);
  expect(cycle?.width).toBeGreaterThan(0);
});

test.each([
  ["LR", "x", "A", "C"],
  ["RL", "x", "C", "A"],
  ["TB", "y", "A", "C"],
  ["BT", "y", "C", "A"],
] as const)("graph %s positions chained nodes in rank order", (direction, axis, first, last) => {
  const { named, arrows } = diagram(`graph ${direction}; A-->B-->C`);
  expect(arrows).toHaveLength(2);
  expect(named(first)[axis]).toBeLessThan(named("B")[axis] ?? 0);
  expect(named(last)[axis]).toBeGreaterThan(named("B")[axis] ?? 0);
});

test("sequence diagrams order participants, lifelines, messages and notes", () => {
  const { named, arrows, elements, diagramType } = diagram(`sequenceDiagram
actor A as "Customer"
participant B as Service
A->>B: Request
Note over A,B: Shared state
B-->>C: Ask storage
Note left of A: Start here
Note right of C: Durable state
C-->B: Result
B->B: Retry
`);
  expect(diagramType).toBe("sequenceDiagram");
  expect(named("Customer").x).toBeLessThan(named("Service").x ?? 0);
  expect(named("Service").x).toBeLessThan(named("C").x ?? 0);
  expect(named("Start here").x).toBeLessThan(named("Customer").x ?? 0);
  expect(named("Durable state").x).toBeGreaterThan(named("C").x ?? 0);
  expect(named("Shared state").width).toBeGreaterThan(200);
  expect(
    arrows.filter(
      ({ endArrowhead, strokeWidth, strokeStyle }) =>
        endArrowhead === null && strokeWidth === 1 && strokeStyle === "dashed",
    ),
  ).toHaveLength(3);
  const messages = arrows.slice(3);
  expect(messages).toHaveLength(4);
  expect(messages[1]?.strokeStyle).toBe("dashed");
  expect(messages.at(-1)?.points).toHaveLength(4);
  expect(elements.find(({ text }) => text === "Request")?.y).toBeLessThan(
    named("Shared state").y ?? 0,
  );
  expect(diagnoseLayout(elements)).toEqual([]);
});

test("class diagrams create multiline editable classes and relationship markers", () => {
  const { named, arrows, elements, diagramType } = diagram(`classDiagram
class Animal {
  +String name
  +move()
}
class Dog
Dog : +bark()
Animal <|-- Dog : extends
Dog *-- Collar
Dog o-- Owner
Owner ..> Animal : sees
Dog ..|> Trainable
`);
  expect(diagramType).toBe("classDiagram");
  expect(named("Animal\n+String name\n+move()").height).toBeGreaterThan(69);
  expect(named("Dog\n+bark()").type).toBe("rectangle");
  expect(arrows.map(({ startArrowhead }) => startArrowhead)).toEqual([
    "triangle",
    "diamond",
    "diamond_outline",
    null,
    null,
  ]);
  expect(arrows.at(-1)).toMatchObject({ strokeStyle: "dashed", endArrowhead: "triangle" });
  expect(elements.map(({ text }) => text)).toEqual(expect.arrayContaining(["extends", "sees"]));
  expect(diagnoseLayout(elements)).toEqual([]);
});

test("flowchart and class imports ignore styling and click directives", () => {
  const flow = "flowchart LR\nA --> B";
  expect(
    diagram(`${flow}
style A fill:#fff
classDef accent fill:#ddd
linkStyle 0 stroke:#000
class A,B accent
click B callback
`).operations,
  ).toEqual(diagram(flow).operations);
  const classes = "classDiagram\nclass Repo\nRepo : +save(data:Map,n:int)";
  expect(
    diagram(`${classes}
style Repo fill:#fff
classDef accent fill:#ddd
class Repo accent
click Repo callback
`).operations,
  ).toEqual(diagram(classes).operations);
});

test("syntax errors identify the malformed statement in a recognized diagram", () => {
  expect(() => diagram("flowchart TD\nA ??? B")).toThrow(
    'Line 2: Unsupported or malformed flowchart statement "A ??? B"',
  );
  expect(() => diagram("classDiagram\nnamespace Example")).toThrow(
    'Line 2: Unsupported or malformed class statement "namespace Example"',
  );
});
