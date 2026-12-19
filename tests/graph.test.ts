import test from "node:test";
import assert from "node:assert/strict";
import { DependencyGraph, findDependencyCycle, type GraphEntry } from "../src/lib/graph";
import { components, importanceTiers, layoutFieldMap, layoutGraph, orderLayers } from "../src/lib/graph-layout";
import { resultView } from "../src/lib/result-view";

function entry(slug: string, dependencies: string[] = []): GraphEntry {
  return { slug, title: slug, type: "theorem", field: "classical-mechanics", foundational: false, dependencies };
}

test("ancestors and descendants are computed transitively", () => {
  const graph = new DependencyGraph([entry("a"), entry("b", ["a"]), entry("c", ["b"]), entry("d")]);
  assert.deepEqual([...graph.ancestors("c")].sort(), ["a", "b"]);
  assert.deepEqual([...graph.descendants("a")].sort(), ["b", "c"]);
  assert.deepEqual([...graph.neighborhood("b")].sort(), ["a", "b", "c"]);
  assert.equal(graph.ancestors("d").size, 0);
});

test("cycles are rejected with a readable path", () => {
  const entries = [entry("a", ["c"]), entry("b", ["a"]), entry("c", ["b"])];
  assert.deepEqual(findDependencyCycle(entries), ["a", "c", "b", "a"]);
  assert.throws(() => new DependencyGraph(entries), /Dependency cycle/);
});

test("missing references are rejected", () => {
  assert.throws(() => new DependencyGraph([entry("a", ["missing"])]), /missing entry/);
});

test("layering works for scoped graphs and empty builds", () => {
  const graph = new DependencyGraph([entry("a"), entry("b", ["a"]), entry("c", ["b"]), entry("other")]);
  assert.deepEqual(graph.layers(new Set(["a", "b", "c"])), [["a"], ["b"], ["c"]]);
  assert.deepEqual(graph.layers(new Set()), []);
  assert.deepEqual(new DependencyGraph([]).layers(), []);
});

test("importance counts indirect dependents, not arrows", () => {
  // root → hub → five leaves: root has one arrow but everything rests on it.
  const leaves = ["l1", "l2", "l3", "l4", "l5"].map((slug) => entry(slug, ["hub"]));
  const graph = new DependencyGraph([entry("root"), entry("hub", ["root"]), ...leaves, entry("alone")]);
  const tiers = importanceTiers(graph, new Set(graph.byId.keys()));
  assert.equal(tiers.get("root"), 2);
  assert.equal(tiers.get("hub"), 2);
  assert.equal(tiers.get("l1"), 0);
  assert.equal(tiers.get("alone"), 0);
  // Only visible dependents count.
  assert.equal(importanceTiers(graph, new Set(["root", "hub"])).get("hub"), 0);
});

test("sized layout keeps nodes in their column and apart", () => {
  const leaves = ["l1", "l2", "l3", "l4", "l5"].map((slug) => entry(slug, ["hub"]));
  const graph = new DependencyGraph([entry("root"), entry("hub", ["root"]), ...leaves]);
  const visible = new Set(graph.byId.keys());
  const plain = layoutGraph(graph, visible);
  assert.ok(plain.nodes.every((node) => node.width === plain.nodeSize.width && node.tier === 1));
  const sized = layoutGraph(graph, visible, false, true);
  const root = sized.nodes.find((node) => node.slug === "root")!;
  const leaf = sized.nodes.find((node) => node.slug === "l1")!;
  assert.ok(root.width > leaf.width && root.height > leaf.height);
  const column = sized.nodes.filter((node) => node.x === leaf.x).sort((a, b) => a.y - b.y);
  assert.equal(column.length, 5);
  for (let i = 1; i < column.length; i++) {
    assert.ok(column[i].y - column[i].height / 2 >= column[i - 1].y + column[i - 1].height / 2, "rows overlap");
  }
  assert.ok(sized.nodes.every((node) => node.x + node.width / 2 <= sized.width && node.y + node.height / 2 <= sized.height));
});

function typed(slug: string, type: string, dependencies: string[] = []): GraphEntry {
  return { slug, title: slug, type, field: "classical-mechanics", foundational: false, dependencies };
}

test("result view joins results through definitions and keeps definitions as context", () => {
  // law → def1 → thm; def0 → def1; thm2 needs thm and law (law is implied through thm).
  const graph = new DependencyGraph([
    typed("law", "axiom"), typed("def0", "definition"), typed("def1", "definition", ["def0", "law"]),
    typed("thm", "theorem", ["def1"]), typed("thm2", "theorem", ["thm", "law"]),
    typed("lonely", "theorem"), typed("unused", "definition", ["thm2"]),
  ]);
  const view = resultView(graph, new Set(graph.byId.keys()));
  assert.deepEqual(view.graph.byId.get("thm")!.dependencies, ["law"]);
  assert.deepEqual(view.graph.byId.get("thm2")!.dependencies, ["thm"]);
  assert.deepEqual(view.context.get("thm")!.map((d) => d.slug), ["def1", "def0"]);
  assert.deepEqual(view.isolatedResults, ["lonely"]);
  assert.deepEqual(view.unusedDefinitions, ["unused"]);
  assert.ok(!view.visible.has("lonely") && view.visible.has("law"));
});

test("field layout keeps separate parts apart and orders columns by neighbours", () => {
  // Part 1: a → (x, y); b → y only. Part 2: p → q.
  const graph = new DependencyGraph([entry("a"), entry("b"), entry("x", ["a"]), entry("y", ["a", "b"]), entry("p"), entry("q", ["p"])]);
  const visible = new Set(graph.byId.keys());
  assert.deepEqual(components(graph, visible).map((part) => part.length).sort(), [2, 4]);
  const layout = layoutFieldMap(graph, visible);
  const box = (slugs: string[]) => {
    const ns = layout.nodes.filter((n) => slugs.includes(n.slug));
    return { top: Math.min(...ns.map((n) => n.y - n.height / 2)), bottom: Math.max(...ns.map((n) => n.y + n.height / 2)), left: Math.min(...ns.map((n) => n.x - n.width / 2)), right: Math.max(...ns.map((n) => n.x + n.width / 2)) };
  };
  const one = box(["a", "b", "x", "y"]), two = box(["p", "q"]);
  const apart = one.right <= two.left || two.right <= one.left || one.bottom <= two.top || two.bottom <= one.top;
  assert.ok(apart, "parts overlap");
  // x depends only on a, so it sits nearer a than y does (which also depends on b).
  const order = orderLayers(graph, graph.layers(new Set(["a", "b", "x", "y"])));
  assert.equal(order[1].indexOf("x") < order[1].indexOf("y"), order[0].indexOf("a") < order[0].indexOf("b"));
});
