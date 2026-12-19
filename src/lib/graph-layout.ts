import { DependencyGraph, type GraphEntry } from "./graph";

export interface GraphNodeSize { width: number; height: number }

export interface PositionedEntry extends GraphEntry {
  x: number;
  y: number;
  width: number;
  height: number;
  /** 0 detail, 1 supporting, 2 core; always 1 unless sized by importance. */
  tier: ImportanceTier;
  /** Space reserved above the box (field maps: definition chips). y is the box's centre. */
  above: number;
}

export type ImportanceTier = 0 | 1 | 2;

/**
 * Importance of each visible entry: how many visible entries depend on it, directly or not.
 * Direct arrow counts would undersize foundations, since implied dependencies are not drawn.
 * Three steps on a square-root scale relative to the largest count, so a few hubs don't flatten
 * everything else.
 */
export function importanceTiers(graph: DependencyGraph, visible: Set<string>): Map<string, ImportanceTier> {
  const reach = new Map([...visible].filter((slug) => graph.byId.has(slug)).map((slug) => [slug, [...graph.descendants(slug)].filter((id) => visible.has(id)).length]));
  const top = Math.sqrt(Math.max(0, ...reach.values()));
  const tiers = new Map<string, ImportanceTier>();
  for (const [slug, count] of reach) {
    const share = top === 0 ? 0 : Math.sqrt(count) / top;
    tiers.set(slug, share >= 0.6 ? 2 : share >= 0.25 ? 1 : 0);
  }
  return tiers;
}

export interface GraphEdge {
  source: string;
  target: string;
  path: string;
}

export interface GraphLayout {
  nodes: PositionedEntry[];
  edges: GraphEdge[];
  width: number;
  height: number;
  nodeSize: GraphNodeSize;
}

/**
 * Lay prerequisites out from left to right. Long logical chains therefore use
 * horizontal space (with scrolling) instead of pushing the rest of the page
 * several screenfuls down.
 */
export function layoutGraph(graph: DependencyGraph, visible: Set<string>, compact = false, sizeByImportance = false): GraphLayout {
  const layers = graph.layers(visible);
  const nodeSize = compact ? { width: 176, height: 64 } : { width: 200, height: 78 };
  const tierSizes: Record<ImportanceTier, GraphNodeSize> = sizeByImportance
    ? { 0: { width: 168, height: 62 }, 1: nodeSize, 2: { width: 236, height: 94 } }
    : { 0: nodeSize, 1: nodeSize, 2: nodeSize };
  const tiers = sizeByImportance ? importanceTiers(graph, visible) : new Map<string, ImportanceTier>();
  const tierOf = (slug: string): ImportanceTier => tiers.get(slug) ?? 1;
  const layerGap = compact ? 34 : 52;
  const rowGap = compact ? 22 : 34;
  const padding = compact ? 26 : 36;
  const columnWidths = layers.map((layer) => Math.max(...layer.map((slug) => tierSizes[tierOf(slug)].width)));
  const columnHeights = layers.map((layer) => layer.reduce((sum, slug) => sum + tierSizes[tierOf(slug)].height, 0) + Math.max(0, layer.length - 1) * rowGap);
  const width = Math.max(
    compact ? 560 : 680,
    columnWidths.reduce((sum, w) => sum + w, 0) + Math.max(0, layers.length - 1) * layerGap + padding * 2,
  );
  const height = Math.max(compact ? 116 : 140, Math.max(0, ...columnHeights) + padding * 2);
  const nodes: PositionedEntry[] = [];

  let columnX = padding;
  layers.forEach((layer, layerIndex) => {
    let y = (height - columnHeights[layerIndex]) / 2;
    layer.forEach((slug) => {
      const entry = graph.byId.get(slug)!;
      const tier = tierOf(slug);
      const size = tierSizes[tier];
      nodes.push({
        ...entry,
        x: columnX + columnWidths[layerIndex] / 2,
        y: y + size.height / 2,
        width: size.width,
        height: size.height,
        tier,
        above: 0,
      });
      y += size.height + rowGap;
    });
    columnX += columnWidths[layerIndex] + layerGap;
  });

  const edges = edgesBetween(nodes, visible);
  return { nodes, edges, width, height, nodeSize };
}


function edgesBetween(nodes: PositionedEntry[], visible: Set<string>): GraphEdge[] {
  const positions = new Map(nodes.map((node) => [node.slug, node]));
  const edges: GraphEdge[] = [];
  for (const target of nodes) {
    for (const sourceId of target.dependencies) {
      if (!visible.has(sourceId)) continue;
      const source = positions.get(sourceId)!;
      const x1 = source.x + source.width / 2;
      const y1 = source.y;
      const x2 = target.x - target.width / 2;
      const y2 = target.y;
      const bend = Math.max(16, (x2 - x1) / 2);
      const path = Math.abs(y2 - y1) < 1
        ? `M ${x1} ${y1} L ${x2 - 5} ${y2}`
        : `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2 - 5} ${y2}`;
      edges.push({ source: sourceId, target: target.slug, path });
    }
  }

  return edges;
}

export interface FieldMapOptions {
  sizeByImportance?: boolean;
  /** Extra height reserved above a node's box (e.g. for definition chips). */
  above?: (slug: string) => number;
}

/**
 * Field-map layout. Each connected part of the graph is laid out on its own, so unrelated
 * parts never interleave: large parts are stacked, small ones packed in rows underneath.
 * Inside a part, columns are dependency depth and each column is ordered to keep nodes near
 * their neighbours (barycentre sweeps), which removes most edge crossings.
 */
export function layoutFieldMap(graph: DependencyGraph, visible: Set<string>, options: FieldMapOptions = {}): GraphLayout {
  const nodeSize = { width: 200, height: 78 };
  const tierSizes: Record<ImportanceTier, GraphNodeSize> = options.sizeByImportance
    ? { 0: { width: 168, height: 62 }, 1: nodeSize, 2: { width: 236, height: 94 } }
    : { 0: nodeSize, 1: nodeSize, 2: nodeSize };
  const tiers = options.sizeByImportance ? importanceTiers(graph, visible) : new Map<string, ImportanceTier>();
  const tierOf = (slug: string): ImportanceTier => tiers.get(slug) ?? 1;
  const aboveOf = (slug: string) => options.above?.(slug) ?? 0;
  const layerGap = 56, rowGap = 26, padding = 36, partGap = 64;

  const parts = components(graph, visible).sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
  const blocks = parts.map((part) => {
    const layers = orderLayers(graph, graph.layers(new Set(part)));
    const columnWidths = layers.map((layer) => Math.max(...layer.map((slug) => tierSizes[tierOf(slug)].width)));
    const slotHeight = (slug: string) => tierSizes[tierOf(slug)].height + aboveOf(slug);
    const columnHeights = layers.map((layer) => layer.reduce((sum, slug) => sum + slotHeight(slug), 0) + Math.max(0, layer.length - 1) * rowGap);
    const width = columnWidths.reduce((sum, w) => sum + w, 0) + Math.max(0, layers.length - 1) * layerGap;
    const height = Math.max(...columnHeights);
    return { layers, columnWidths, columnHeights, width, height, slotHeight };
  });

  // Shelf packing into rows about twice as wide as the total is tall (the map box is wide).
  // A block goes on the current row if it fits; the widest block sets the minimum row width.
  const area = blocks.reduce((sum, block) => sum + (block.width + partGap) * (block.height + partGap), 0);
  const rowWidth = Math.max(0, ...blocks.map((block) => block.width), Math.sqrt(area * 2.2));
  const nodes: PositionedEntry[] = [];
  let rowX = 0, rowY = 0, rowHeight = 0;
  for (const block of blocks) {
    if (rowX > 0 && rowX + block.width > rowWidth) {
      rowY += rowHeight + partGap;
      rowX = 0;
      rowHeight = 0;
    }
    let columnX = padding + rowX;
    block.layers.forEach((layer, index) => {
      let y = padding + rowY + (block.height - block.columnHeights[index]) / 2;
      for (const slug of layer) {
        const tier = tierOf(slug);
        const size = tierSizes[tier];
        const above = aboveOf(slug);
        nodes.push({
          ...graph.byId.get(slug)!,
          x: columnX + block.columnWidths[index] / 2,
          y: y + above + size.height / 2,
          width: size.width,
          height: size.height,
          tier,
          above,
        });
        y += block.slotHeight(slug) + rowGap;
      }
      columnX += block.columnWidths[index] + layerGap;
    });
    rowX += block.width + partGap;
    rowHeight = Math.max(rowHeight, block.height);
  }

  return {
    nodes,
    edges: edgesBetween(nodes, visible),
    width: Math.max(680, rowWidth + padding * 2),
    height: Math.max(140, rowY + rowHeight + padding * 2),
    nodeSize,
  };
}

/** Weakly connected parts of the visible graph, each as a list of slugs. */
export function components(graph: DependencyGraph, visible: Set<string>): string[][] {
  const seen = new Set<string>();
  const parts: string[][] = [];
  for (const start of [...visible].sort()) {
    if (seen.has(start) || !graph.byId.has(start)) continue;
    const part: string[] = [];
    const stack = [start];
    seen.add(start);
    while (stack.length) {
      const slug = stack.pop()!;
      part.push(slug);
      const neighbours = [...graph.byId.get(slug)!.dependencies, ...(graph.dependents.get(slug) ?? [])];
      for (const next of neighbours) {
        if (visible.has(next) && !seen.has(next)) {
          seen.add(next);
          stack.push(next);
        }
      }
    }
    parts.push(part.sort());
  }
  return parts;
}

/**
 * Orders each column by the average position of a node's neighbours in other columns,
 * sweeping forwards (prerequisites) and backwards (dependents) a few times.
 */
export function orderLayers(graph: DependencyGraph, layers: string[][]): string[][] {
  const order = layers.map((layer) => [...layer]);
  const position = new Map<string, number>();
  const measure = () => order.forEach((layer) => layer.forEach((slug, index) => position.set(slug, (index + 0.5) / layer.length)));
  const sortBy = (layer: string[], neighbours: (slug: string) => string[]) => {
    const key = new Map(layer.map((slug) => {
      const placed = neighbours(slug).filter((id) => position.has(id));
      const mean = placed.length ? placed.reduce((sum, id) => sum + position.get(id)!, 0) / placed.length : position.get(slug)!;
      return [slug, mean];
    }));
    layer.sort((a, b) => key.get(a)! - key.get(b)!);
    layer.forEach((slug, index) => position.set(slug, (index + 0.5) / layer.length));
  };
  measure();
  for (let sweep = 0; sweep < 6; sweep++) {
    for (let i = 1; i < order.length; i++) sortBy(order[i], (slug) => graph.byId.get(slug)!.dependencies);
    for (let i = order.length - 2; i >= 0; i--) sortBy(order[i], (slug) => [...(graph.dependents.get(slug) ?? [])]);
  }
  return order;
}

/** Characters per title line that fit a node of this width at the map's font size. */
export function titleLineLength(width: number): number {
  return Math.max(12, Math.floor((width - 28) / 6.9));
}

export function wrapTitle(title: string, maxLength = 25): string[] {
  const words = title.split(/\s+/);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (current && candidate.length > maxLength) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  if (lines.length <= 3) return lines;
  return [lines[0], lines[1], `${lines.slice(2).join(" ").slice(0, maxLength - 1)}…`];
}
