import test from "node:test";
import assert from "node:assert/strict";
import { DependencyGraph, findDependencyCycle, type GraphEntry } from "../src/lib/graph";
import { importanceTiers, layoutGraph } from "../src/lib/graph-layout";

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
