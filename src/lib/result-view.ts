import { DependencyGraph, type GraphEntry } from "./graph";

export interface ContextDefinition {
  slug: string;
  title: string;
}

export interface ResultView {
  /** Graph of results only; a dependency through definitions becomes a direct one. */
  graph: DependencyGraph;
  /** Results to draw: those with a result neighbour or at least one definition. */
  visible: Set<string>;
  /** For each result, the definitions it rests on (directly or through other definitions), nearest first. */
  context: Map<string, ContextDefinition[]>;
  /** Visible definitions that no result uses. */
  unusedDefinitions: string[];
  /** Results with neither a result neighbour nor a definition. */
  isolatedResults: string[];
}

const isDefinition = (entry: GraphEntry) => entry.type === "definition";

/**
 * Field maps draw results (principles, theorems, techniques, axioms) as the graph, with
 * definitions as context on the results that use them. If result B rests on definition D,
 * which rests on result A, B depends on A. Dependencies implied by others are dropped.
 */
export function resultView(full: DependencyGraph, scope: Set<string>): ResultView {
  const inScope = (slug: string) => scope.has(slug) && full.byId.has(slug);
  const results = [...scope].filter((slug) => inScope(slug) && !isDefinition(full.byId.get(slug)!));
  const resultSet = new Set(results);
  const context = new Map<string, ContextDefinition[]>();
  const direct = new Map<string, Set<string>>();

  for (const slug of results) {
    const deps = new Set<string>();
    const definitions: string[] = [];
    const seen = new Set<string>();
    // Breadth-first through definitions only, so nearer definitions come first.
    const queue = [...full.byId.get(slug)!.dependencies];
    while (queue.length) {
      const id = queue.shift()!;
      if (seen.has(id) || !inScope(id)) continue;
      seen.add(id);
      if (resultSet.has(id)) {
        deps.add(id);
      } else {
        definitions.push(id);
        queue.push(...full.byId.get(id)!.dependencies);
      }
    }
    direct.set(slug, deps);
    context.set(slug, definitions.map((id) => ({ slug: id, title: full.byId.get(id)!.title })));
  }

  // Drop dependencies implied by another dependency.
  const ancestors = new Map<string, Set<string>>();
  const ancestorsOf = (slug: string): Set<string> => {
    const cached = ancestors.get(slug);
    if (cached) return cached;
    const found = new Set<string>();
    ancestors.set(slug, found);
    for (const dep of direct.get(slug)!) {
      found.add(dep);
      for (const a of ancestorsOf(dep)) found.add(a);
    }
    return found;
  };
  const entries: GraphEntry[] = results.map((slug) => {
    const deps = [...direct.get(slug)!];
    const reduced = deps.filter((dep) => !deps.some((other) => other !== dep && ancestorsOf(other).has(dep)));
    return { ...full.byId.get(slug)!, dependencies: reduced };
  });
  const graph = new DependencyGraph(entries);

  const hasNeighbour = (slug: string) => graph.byId.get(slug)!.dependencies.length > 0 || (graph.dependents.get(slug)?.size ?? 0) > 0;
  const visible = new Set(results.filter((slug) => hasNeighbour(slug) || context.get(slug)!.length > 0));
  const used = new Set([...visible].flatMap((slug) => context.get(slug)!.map((d) => d.slug)));
  const unusedDefinitions = [...scope].filter((slug) => inScope(slug) && isDefinition(full.byId.get(slug)!) && !used.has(slug));
  const isolatedResults = results.filter((slug) => !visible.has(slug));
  return { graph, visible, context, unusedDefinitions, isolatedResults };
}
