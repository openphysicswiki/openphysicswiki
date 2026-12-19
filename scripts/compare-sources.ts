#!/usr/bin/env tsx
/**
 * Compares two source maps of the same framework: which results they share, which only one has,
 * and whether they agree on the order of the shared ones.
 *
 * Alignment: for each general result of B, the model is shown A's full list and asked which entry
 * (if any) is the same result, or one that B's result is a special case / generalisation of.
 * Voted N times; a match needs a majority. Many-to-one is allowed (several B results can match one
 * A result). The A list comes first in the prompt and is identical for every call, so the server's
 * prompt cache only processes the B result each time.
 *
 * Order: for each pair of shared concepts, A and B either agree on which comes first (one is a
 * prerequisite, possibly indirect, of the other), contradict each other, or only one orders them.
 *
 * Usage:
 *   npx tsx scripts/compare-sources.ts --a <mapA.json> --b <mapB.json> --out <comparison.json>
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";
import { complete, expandHome, fill, majority, parallelVotes, type LLMOptions, type MapNode, type SourceMap } from "./map-source";

const ALIGN_PROMPT = `You are aligning two physics textbooks' lists of results, to find which results they share.

Results of book A (slug | type | title | summary):
{{A}}

One result of book B:
title: {{TITLE}}
type: {{TYPE}}
summary: {{SUMMARY}}

Which result of book A is this? Answer with relation:
- "same": an entry of A states the same result (same concept, possibly different notation, wording, coordinates or level of generality in the proof). Two definitions of the same quantity are "same" even if they look different on the surface (e.g. "action = time integral of the Lagrangian" in both).
- "special-case-of": B's result is a special case of an entry of A (A's is more general).
- "generalizes": B's result generalises an entry of A (B's is more general).
- "none": no entry of A states this result or a special case/generalisation of it. A merely related entry is "none".

Think first: write your reasoning in "reason" before answering.

Answer with JSON only, fields in this order:
{"reason": "two or three sentences", "relation": "same", "match": "a-slug or empty string"}
`;

interface Alignment {
  b: string;
  a: string | null;
  relation: "same" | "special-case-of" | "generalizes" | "none";
  votes: number;
  answered: number;
  reason: string;
}

function generalNodes(map: SourceMap): MapNode[] {
  return map.nodes.filter((n) => n.kind === "general");
}

/** ancestors(x) within one map: everything x (transitively) depends on. */
function ancestorSets(map: SourceMap): Map<string, Set<string>> {
  const ids = new Set(generalNodes(map).map((n) => n.id));
  const parents = new Map<string, string[]>([...ids].map((id) => [id, []]));
  for (const e of map.edges) if (ids.has(e.from) && ids.has(e.to)) parents.get(e.to)!.push(e.from);
  const memo = new Map<string, Set<string>>();
  const visit = (id: string): Set<string> => {
    if (memo.has(id)) return memo.get(id)!;
    const out = new Set<string>();
    memo.set(id, out); // maps are acyclic; this also guards against surprises
    for (const p of parents.get(id) ?? []) {
      out.add(p);
      for (const q of visit(p)) out.add(q);
    }
    return out;
  };
  for (const id of ids) visit(id);
  return memo;
}

async function main() {
  const argv = yargs(hideBin(process.argv))
    .option("a", { type: "string", demandOption: true })
    .option("b", { type: "string", demandOption: true })
    .option("out", { type: "string", demandOption: true })
    .option("samples", { type: "number", default: 5 })
    .option("model", { type: "string", default: process.env.LLM_MODEL || "qwen3-coder-next" })
    .option("llm-url", { type: "string", default: process.env.LLM_URL || "http://127.0.0.1:8080/v1" })
    .option("concurrency", { type: "number", default: 2, describe: "B results aligned at once (each runs `samples` votes in parallel)" })
    .parseSync();
  const llm: LLMOptions = { model: argv.model, llmUrl: argv.llmUrl, samples: argv.samples };
  const A: SourceMap = JSON.parse(readFileSync(expandHome(argv.a), "utf8"));
  const B: SourceMap = JSON.parse(readFileSync(expandHome(argv.b), "utf8"));
  const aNodes = generalNodes(A);
  const bNodes = generalNodes(B);
  const aIds = new Set(aNodes.map((n) => n.id));
  const listing = aNodes.map((n) => `- ${n.id} | ${n.type} | ${n.title} | ${n.summary}`).join("\n");

  // Resume: keep alignments already computed for B results.
  const outPath = expandHome(argv.out);
  const previous: Alignment[] = existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")).alignments ?? [] : [];
  const done = new Map(previous.map((x) => [x.b, x]));
  const alignments: Alignment[] = bNodes.filter((n) => done.has(n.id)).map((n) => done.get(n.id)!);
  const todo = bNodes.filter((n) => !done.has(n.id));
  console.log(`A: ${A.source.title} (${aNodes.length} general) | B: ${B.source.title} (${bNodes.length} general) | ${todo.length} to align`);

  const started = Date.now();
  let finished = 0;
  let failed = 0;
  const alignOne = async (b: MapNode) => {
    const prompt = fill(ALIGN_PROMPT, { A: listing, TITLE: b.title, TYPE: b.type, SUMMARY: b.summary });
    const responses = await parallelVotes(llm.samples, (v) => complete(prompt, llm, 2048, v === 0 ? 0.1 : 0.6));
    const tally = new Map<string, { votes: number; reason: string }>();
    let answered = 0;
    for (const r of responses) {
      if (!r.ok) continue;
      answered++;
      const relation = ["same", "special-case-of", "generalizes"].includes(r.value?.relation) ? r.value.relation : "none";
      const match = relation === "none" ? "" : String(r.value?.match ?? "");
      const key = relation !== "none" && aIds.has(match) ? `${relation}|${match}` : "none|";
      const entry = tally.get(key) ?? { votes: 0, reason: String(r.value?.reason ?? "") };
      entry.votes++;
      tally.set(key, entry);
    }
    finished++;
    // Too few answers (server down, bad JSON): don't record it, so a rerun retries it.
    if (answered < majority(llm.samples)) {
      failed++;
      console.warn(`  ⚠ ${b.id}: only ${answered}/${llm.samples} answers; not recorded, rerun to retry`);
      return;
    }
    const [bestKey, best] = [...tally.entries()].sort((x, y) => y[1].votes - x[1].votes)[0];
    const [relation, a] = bestKey.split("|");
    const accepted = best.votes >= majority(answered);
    alignments.push({
      b: b.id,
      a: accepted && relation !== "none" ? a : null,
      relation: accepted ? (relation as Alignment["relation"]) : "none",
      votes: best.votes,
      answered,
      reason: best.reason,
    });
    if (finished % 10 === 0 || finished === todo.length) {
      const rate = (Date.now() - started) / 1000 / finished;
      console.log(`  aligned ${finished}/${todo.length} (~${Math.round((rate * (todo.length - finished)) / 60)} min left)`);
      writeFileSync(outPath, JSON.stringify({ alignments }, null, 2) + "\n");
    }
  };
  for (let i = 0; i < todo.length; i += argv.concurrency) {
    await Promise.all(todo.slice(i, i + argv.concurrency).map(alignOne));
  }
  if (failed) {
    writeFileSync(outPath, JSON.stringify({ alignments }, null, 2) + "\n");
    console.error(`✗ ${failed} B results got too few answers. Partial alignments saved; rerun to retry them before reporting.`);
    process.exitCode = 1;
    return;
  }

  // --- Report ---
  const same = alignments.filter((x) => x.relation === "same");
  const partial = alignments.filter((x) => x.relation === "special-case-of" || x.relation === "generalizes");
  const bOnly = alignments.filter((x) => x.relation === "none");
  const matchedA = new Set(alignments.filter((x) => x.a).map((x) => x.a!));
  const aOnly = aNodes.filter((n) => !matchedA.has(n.id));
  const manyToOne = [...matchedA].map((a) => ({ a, bs: same.filter((x) => x.a === a).map((x) => x.b) })).filter((x) => x.bs.length > 1);

  // Order agreement over concepts shared as "same" (one representative B node per A node).
  const ancA = ancestorSets(A);
  const ancB = ancestorSets(B);
  // Representative: the B node introduced first (map order is text order), not whichever came last.
  const bIndex = new Map(B.nodes.map((n, i) => [n.id, i]));
  const firstB = new Map<string, string>();
  for (const x of same) {
    const current = firstB.get(x.a!);
    if (current === undefined || bIndex.get(x.b)! < bIndex.get(current)!) firstB.set(x.a!, x.b);
  }
  const pairs = [...firstB.entries()]; // [a, b]
  let agree = 0, contradict = 0, onlyA = 0, onlyB = 0, neither = 0;
  const contradictions: string[] = [];
  for (let i = 0; i < pairs.length; i++) {
    for (let j = i + 1; j < pairs.length; j++) {
      const [a1, b1] = pairs[i];
      const [a2, b2] = pairs[j];
      const orderA = ancA.get(a2)?.has(a1) ? 1 : ancA.get(a1)?.has(a2) ? -1 : 0; // 1: 1 before 2
      const orderB = ancB.get(b2)?.has(b1) ? 1 : ancB.get(b1)?.has(b2) ? -1 : 0;
      if (orderA && orderB) {
        if (orderA === orderB) agree++;
        else { contradict++; contradictions.push(`${a1} vs ${a2}: A says ${orderA === 1 ? a1 : a2} first, B (${b1} / ${b2}) says the reverse`); }
      } else if (orderA) onlyA++;
      else if (orderB) onlyB++;
      else neither++;
    }
  }

  const report = {
    a: A.source, b: B.source,
    counts: { aGeneral: aNodes.length, bGeneral: bNodes.length, same: same.length, sharedConcepts: pairs.length, partial: partial.length, bOnly: bOnly.length, aOnly: aOnly.length },
    order: { pairs: (pairs.length * (pairs.length - 1)) / 2, agree, contradict, onlyA, onlyB, neither, contradictions },
    manyToOne,
    alignments,
    aOnly: aOnly.map((n) => n.id),
  };
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");

  console.log(`\nShared concepts ("same"): ${pairs.length} (from ${same.length} B results) | special case / generalisation: ${partial.length}`);
  console.log(`Only in B: ${bOnly.length} | only in A: ${aOnly.length}`);
  console.log(`Many-to-one (several B results → one A result): ${manyToOne.length}${manyToOne.length ? ": " + manyToOne.slice(0, 8).map((x) => `${x.a} ← ${x.bs.join(", ")}`).join("; ") : ""}`);
  console.log(`Order over ${report.order.pairs} pairs of shared concepts: agree ${agree}, contradict ${contradict}, only A orders ${onlyA}, only B orders ${onlyB}, neither ${neither}`);
  for (const c of contradictions.slice(0, 15)) console.log(`  ✗ ${c}`);
  console.log(`\n→ ${outPath} | ${Math.round((Date.now() - started) / 60000)} min`);
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
