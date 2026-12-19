#!/usr/bin/env tsx
/**
 * Maps the structure of one source: which results it contains, how they depend on each other,
 * and where they appear. It never stores the source's text, derivations or wording; each node
 * has only a title, a type, a one-line summary written by the model, and a location.
 *
 * Source maps are written to a private, local directory (next to the config), never to this
 * repository. Alignment to wiki concepts is a separate, later step.
 *
 * Per chunk, the local model is used heavily, with votes to damp run-to-run variation:
 *   1. extraction, sampled N times and merged;
 *   2. deduplication of the merged candidates (one focused call);
 *   3. verification of each candidate, voted N times: does the excerpt establish it, and is it a
 *      general result or an example for a specific system? Examples are kept but marked;
 *   4. linking of each general result, voted N times; a link needs a majority.
 *
 * Usage:
 *   npx tsx scripts/map-source.ts --config <source>.config.json
 *   ... --sections 2.1,2.2     only these sections
 *   ... --limit 1              process one remaining chunk, then stop
 *   ... --redo 2.2             remove the most recent chunk and process it again
 *   ... --plan                 show the chunks without calling the model
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";
import { ENTRY_TYPES } from "../src/lib/entry-schema";
import { getFramework } from "../src/data/frameworks";
import {
  buildAliases,
  llmHeaders,
  normalizeType,
  parseLLMResponse,
  resolveDependencies,
  slugify,
  slugVariants,
} from "./ingest-textbook";

const DEFAULT_LLM_URL = process.env.LLM_URL || "http://127.0.0.1:8080/v1";
const DEFAULT_MODEL = process.env.LLM_MODEL || "qwen3-coder-next";
const CHUNK_WORDS = 1800;

// --- Types ---

export interface SectionConfig {
  label: string;
  title: string;
  framework: string;
  /** 1-based PDF page range, inclusive. Overlap with neighbours is fine: headings trim it. */
  pages: [number, number];
  startHeading?: string;
  endHeading?: string;
}

export interface SourceConfig {
  id: string;
  title: string;
  author: string;
  year: number;
  file: string;
  field: string;
  /** Optional regex (multiline, case-sensitive): each section's text is cut at its first match, e.g. an exercises block. */
  cutAt?: string;
  sections: SectionConfig[];
}

export interface MapNode {
  id: string;
  title: string;
  type: string;
  /** "general" results take part in the dependency graph; "example"s (specific systems) are kept for review only. */
  kind: "general" | "example";
  summary: string;
  framework: string;
  location: { section: string; chunk: string; pages: [number, number]; label?: string };
  /** Prerequisites from outside the mapped sections (e.g. a Newtonian result used by a Lagrangian chapter), by name. */
  external?: string[];
  /** Vote counts out of `samples`: how many extraction samples found it, and how many verifiers agreed. */
  support: { samples: number; extracted: number; established: number; general: number };
}

export interface MapEdge {
  from: string; // prerequisite
  to: string; // dependent
  votes: number;
  reason: string;
}

export interface SourceMap {
  source: Omit<SourceConfig, "sections" | "file">;
  generator: { script: string; model: string; samples: number; updated: string };
  completedChunks: string[];
  nodes: MapNode[];
  edges: MapEdge[];
  notes: Array<{ chunk: string; message: string }>;
}

export interface Chunk {
  id: string; // e.g. "2.5#2"
  section: SectionConfig;
  text: string;
}

export interface LLMOptions {
  model: string;
  llmUrl: string;
  samples: number;
}

// --- Text ---

export function expandHome(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function pdfPages(file: string, first: number, last: number): string {
  return execFileSync("pdftotext", ["-f", String(first), "-l", String(last), file, "-"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

/** Matches a heading even if the PDF's text has different quote characters or spacing. */
function headingPattern(heading: string): RegExp {
  const escaped = heading
    .split(/\s+/)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’‘]/g, "['’‘]"))
    .join("\\s+");
  return new RegExp(`^\\s*${escaped}\\s*$`, "m");
}

function sectionText(file: string, section: SectionConfig, warn: (message: string) => void): string {
  let text = pdfPages(file, section.pages[0], section.pages[1]);
  if (section.startHeading) {
    const match = headingPattern(section.startHeading).exec(text);
    if (match) text = text.slice(match.index);
    else warn(`start heading "${section.startHeading}" not found; using the whole page range`);
  }
  if (section.endHeading) {
    // Search after the first line, so a section can't end at its own heading.
    const offset = text.indexOf("\n") + 1;
    const match = headingPattern(section.endHeading).exec(text.slice(offset));
    if (match) text = text.slice(0, offset + match.index);
    else if (section.pages[1] > section.pages[0]) warn(`end heading "${section.endHeading}" not found; using the whole page range`);
  }
  return text
    .replace(/\f/g, "\n")
    .replace(/(\w)-\n(\w)/g, "$1$2")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Splits at paragraph breaks into chunks of about CHUNK_WORDS words. */
function splitText(text: string): string[] {
  const paragraphs = text.split(/\n\s*\n/);
  const chunks: string[] = [];
  let current: string[] = [];
  let words = 0;
  for (const paragraph of paragraphs) {
    const count = paragraph.split(/\s+/).filter(Boolean).length;
    if (words > 0 && words + count > CHUNK_WORDS) {
      chunks.push(current.join("\n\n"));
      current = [];
      words = 0;
    }
    current.push(paragraph);
    words += count;
  }
  if (current.length) chunks.push(current.join("\n\n"));
  return chunks;
}

export function buildChunks(config: SourceConfig, wanted?: Set<string>): Chunk[] {
  const file = expandHome(config.file);
  if (!existsSync(file)) throw new Error(`Source file not found: ${file}`);
  const chunks: Chunk[] = [];
  for (const section of config.sections) {
    if (wanted && !wanted.has(section.label)) continue;
    let text = sectionText(file, section, (message) => console.warn(`⚠ ${section.label}: ${message}`));
    if (config.cutAt) {
      const cut = new RegExp(config.cutAt, "m").exec(text);
      if (cut && cut.index > 0) text = text.slice(0, cut.index).trim();
    }
    const parts = splitText(text);
    parts.forEach((part, i) => chunks.push({ id: parts.length > 1 ? `${section.label}#${i + 1}` : section.label, section, text: part }));
  }
  return chunks;
}

// --- Prompts ---

const EXTRACT_PROMPT = `You are mapping the logical structure of a physics textbook. You record WHICH results it contains and in what order; you do not reproduce its text.

An "atomic result" is a single, self-contained concept or statement that could stand alone: a definition, axiom, principle, theorem, or technique.

Rules:
- Only extract results that this excerpt itself defines, states, or derives. A concept merely used here (defined earlier or elsewhere) is not a result of this excerpt.
- A quantity the excerpt explicitly defines (e.g. a named integral or function that later results are stated in terms of) is a definition in its own right, even if it is introduced in passing on the way to a bigger result.
- Include general results that the excerpt draws out of a worked example (e.g. a named force or law it identifies), but not the example itself.
- Results the book already established are listed below under "Already mapped". Do not extract them again.
- type is exactly one of: definition, axiom, principle, theorem, technique. Map the book's own labels: Proposition, Corollary, Lemma → theorem; Problem, Method → technique.
- title: the standard name of the result, if it has one.
- slug: lowercase, hyphen-separated, named after the concept (e.g. "generalized-coordinates", "noethers-theorem"). No prefixes like "definition-of-".
- summary: ONE sentence in your own words stating the result. Never copy the book's sentences.
- label: the book's own label for the result if it has one (e.g. "Theorem 2", an equation number), else "".
- List the results in the order the excerpt presents them.

Already mapped from earlier sections of this book (slug | type | title):
{{EARLIER}}

Excerpt (section {{SECTION}}):
---
{{EXCERPT}}
---

Output valid JSON only, no other text and no markdown code fences:
{"results": [{"title": "...", "slug": "...", "type": "theorem", "summary": "...", "label": ""}]}

Write mathematics as LaTeX in $...$; inside JSON strings every backslash must be doubled ("$\\\\dot q$").
Use an empty "results" array only when the excerpt contains no results at all.
`;

const DEDUPE_PROMPT = `Below are candidate results extracted from one excerpt of a physics textbook, by several independent passes. Some candidates may be the same result under different names or wordings.

Group candidates that state the SAME result. Two candidates are the same only if they would be one entry in a reference work: same concept, same statement (e.g. "action" and "action functional" defined by the same integral). A result and its special case, or a definition and a theorem about it, are different. Two results that appear in the same equation (e.g. two different terms of one formula) are different. A candidate that combines two others (e.g. "X and Y") is different from each of them, and must not be used to merge them with each other.

Candidates (slug | type | title | book label | summary):
{{CANDIDATES}}

Think first: write your reasoning in "reason" before the groups.

Answer with JSON only, listing only groups of two or more slugs:
{"reason": "which candidates coincide and why", "groups": [["slug-a", "slug-b"]]}
`;

const VERIFY_PROMPT = `You are checking one candidate entry for a map of a physics textbook's logical structure.

Excerpt (section {{SECTION}}):
---
{{EXCERPT}}
---

Results the book established in earlier sections (slug | title):
{{EARLIER}}

Candidate:
title: {{TITLE}}
type: {{TYPE}}
summary: {{SUMMARY}}

Answer four questions:
1. established: does THIS excerpt itself define, state, or derive the candidate? A brief but explicit definition counts. A general result the excerpt draws out of a worked example (e.g. a named force or law it identifies along the way) counts. false only if the excerpt merely uses or mentions it without defining or deriving it, or if it is one of the earlier results above.
2. specific_system: if the candidate's OWN STATEMENT is about or restricted to one particular physical system or setup (e.g. "bead on a rotating hoop", "spherical pendulum", "free particle in a rotating frame", "2D harmonic oscillator in hyperbolic coordinates"), name it. If the statement holds for a whole class of systems (any system, any equilibrium, any rotating frame, any holonomic constraint, any central potential), answer "", even when the excerpt illustrates it with a particular system. Judge the candidate's statement, not the excerpt it comes from.
3. kind: "general" if it holds for a whole class of systems (a definition, law, principle, theorem or method that a reference work would have an entry for); "example" if it concerns one specific system, potential, choice of coordinates, or worked problem. A definition or Lagrangian that the excerpt introduces only to set up a worked example (e.g. a particular coordinate system for one problem, or the Lagrangian of one specific system) is an "example", even if it looks general. Use the excerpt's headings: anything introduced under a heading that marks an example (e.g. "2.2.1 Example: …", "Worked example", "Problem") is an "example", unless it is a named general result the excerpt draws out of it (e.g. a named force or law).
4. type: the best of definition, axiom, principle, theorem, technique.

Think first: write your reasoning in "reason" BEFORE giving the answers, and make the answers agree with it.

Answer with JSON only, with the fields in this order:
{"reason": "two or three sentences", "established": true, "specific_system": "", "kind": "general", "type": "theorem"}
`;

const LINK_PROMPT = `You are recording the dependency structure of a physics textbook.

For the result below, list its DIRECT prerequisites: the results it uses that the book established BEFORE it. These are the results a reader must understand first.

Rules:
- Choose only from the candidates, and copy each slug exactly. Candidates are the results this book established earlier.
- Direction matters: list what this result is BUILT FROM, never what is later built on it.
- Direct prerequisites only: skip anything already implied by another prerequisite you chose.
- If it uses none of the candidates, return an empty list.
- Separately, under "external", name any prerequisite THIS result itself uses that is NOT among the candidates (for example Newton's second law, if this result's own statement or derivation uses it). Judge this result alone, not the excerpt as a whole: most results have no external prerequisites. Use the standard name. Do not list general mathematics (calculus, linear algebra).

Excerpt the result comes from (section {{SECTION}}):
---
{{EXCERPT}}
---

Candidates (slug | type | title | summary):
{{CANDIDATES}}

Result:
slug: {{SLUG}}
type: {{TYPE}}
title: {{TITLE}}
summary: {{SUMMARY}}

Think first: in each dependency, write the "reason" before the "slug".

Answer with JSON only:
{"dependencies": [{"reason": "what in the result uses it", "slug": "candidate-slug"}], "external": ["Name of outside prerequisite"]}
`;

// --- LLM ---

/** True for errors where the server could not be reached at all (tunnel down, server stopped), as opposed to a bad answer. */
function isConnectionError(error: unknown): boolean {
  const text = `${error instanceof Error ? error.message : error} ${(error as any)?.cause?.code ?? ""}`;
  return /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ETIMEDOUT|fetch failed|socket hang up|UND_ERR|503|TimeoutError|aborted due to timeout/i.test(text);
}

export async function complete(prompt: string, llm: LLMOptions, maxTokens: number, temperature: number): Promise<any> {
  // Reasoning models spend part of the budget on hidden thinking; scale all budgets for them.
  maxTokens = Math.round(maxTokens * Number(process.env.LLM_MAX_TOKENS_SCALE ?? 1));
  let lastError: unknown;
  let badAnswers = 0;
  // Bad answers (unparseable, truncated) get 3 tries. An unreachable server is waited for, with
  // backoff, for up to ~10 minutes, so a dropped tunnel or a restart doesn't fail the run.
  for (let attempt = 1; badAnswers < 3; attempt++) {
    try {
      const response = await fetch(`${llm.llmUrl}/chat/completions`, {
        method: "POST",
        headers: llmHeaders(),
        // A hung connection (e.g. a tunnel whose far end is gone) must fail, not wait forever.
        signal: AbortSignal.timeout(Number(process.env.LLM_REQUEST_TIMEOUT_MS ?? 15 * 60_000)),
        body: JSON.stringify({
          model: llm.model,
          messages: [{ role: "user", content: prompt }],
          stream: false,
          temperature,
          max_tokens: maxTokens,
          response_format: { type: "json_object" },
          cache_prompt: true,
        }),
      });
      if (!response.ok) throw new Error(`LLM API error: ${response.status} ${response.statusText}`);
      const data = await response.json();
      const choice = data.choices?.[0];
      if (choice?.finish_reason === "length") throw new Error("response truncated (max_tokens)");
      return parseLLMResponse(choice?.message?.content ?? "");
    } catch (error) {
      lastError = error;
      if (isConnectionError(error) && attempt <= 20) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(60_000, 2_000 * 2 ** Math.min(attempt, 5))));
        continue;
      }
      badAnswers++;
    }
  }
  throw lastError;
}

const formatNodes = (nodes: Array<Pick<MapNode, "id" | "type" | "title" | "summary">>, withSummary: boolean) =>
  nodes.length === 0
    ? "(none yet)"
    : nodes.map((n) => `- ${n.id} | ${n.type} | ${n.title}${withSummary ? ` | ${n.summary}` : ""}`).join("\n");

export const majority = (samples: number) => Math.floor(samples / 2) + 1;

/**
 * Runs the n votes of one step concurrently (llama-server has several slots), and returns them in
 * vote order, so the processing that follows is unchanged and deterministic in order.
 */
export async function parallelVotes<T>(n: number, run: (vote: number) => Promise<T>): Promise<Array<{ ok: true; value: T } | { ok: false; error: unknown }>> {
  return Promise.all(
    Array.from({ length: n }, (_, vote) =>
      run(vote).then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      ),
    ),
  );
}
export const fill = (template: string, values: Record<string, string>) =>
  Object.entries(values).reduce((text, [key, value]) => text.replace(`{{${key}}}`, () => value), template);

// --- One chunk ---

/** Character ranges of the chunk that sit under an example heading, up to the next numbered heading. */
export function exampleRanges(text: string): Array<[number, number]> {
  const headings = [...text.matchAll(/^[ \t]*(?:\d+(?:\.\d+)+[ \t]+)?(?:Worked[ \t]+)?(Example|Problem|Exercise)s?\b[^\n]*$/gim)];
  const nextHeading = /^[ \t]*\d+(?:\.\d+)+[ \t]+[A-Z][^\n]*$/gm;
  return headings.map((h) => {
    const start = h.index ?? 0;
    nextHeading.lastIndex = start + h[0].length;
    let end = text.length;
    for (let m = nextHeading.exec(text); m; m = nextHeading.exec(text)) {
      if (!/\b(Example|Problem|Exercise)/i.test(m[0])) { end = m.index; break; } // a sibling example heading continues the run
    }
    return [start, end] as [number, number];
  });
}

/**
 * True if the candidate's book label is an equation/theorem number that appears in the text only
 * inside example sections. Candidates without a numbered label (or not found) return undefined.
 */
export function labelOnlyInExamples(text: string, label: string | undefined, ranges: Array<[number, number]>): boolean | undefined {
  const number = label?.match(/\d+(?:\.\d+)+/)?.[0];
  if (!number || ranges.length === 0) return undefined;
  const pattern = new RegExp(`\\(${number.replace(/\./g, "\\.")}\\)`, "g");
  const hits = [...text.matchAll(pattern)].map((m) => m.index ?? 0);
  if (hits.length === 0) return undefined;
  return hits.every((at) => ranges.some(([s, e]) => at >= s && at < e));
}

interface Candidate {
  id: string;
  title: string;
  type: string;
  summary: string;
  label?: string;
  extracted: number;
  firstSeen: number; // listing position in the first sample that found it, for text order
}

/**
 * Runs the whole pipeline for one chunk against `map` (earlier chunks), and appends the results.
 * Pure with respect to everything except `map` and the LLM, so evaluation can run it on a scratch map.
 */
export async function processChunk(chunk: Chunk, map: SourceMap, llm: LLMOptions): Promise<{ nodes: MapNode[]; failures: number }> {
  const note = (message: string) => map.notes.push({ chunk: chunk.id, message });
  const section = `${chunk.id} ${chunk.section.title}`;
  const known = new Set(map.nodes.map((n) => n.id));
  const knownAliases = buildAliases(map.nodes.map((n) => ({ slug: n.id, title: n.title })));
  let failures = 0;

  // 1. Extraction, sampled. The first sample is near-deterministic; the rest add diversity.
  const extractPrompt = fill(EXTRACT_PROMPT, {
    EARLIER: formatNodes(map.nodes.filter((n) => n.kind === "general"), false),
    SECTION: section,
    EXCERPT: chunk.text,
  });
  const candidates: Candidate[] = [];
  const samples = await parallelVotes(llm.samples, (sample) => complete(extractPrompt, llm, 6000, sample === 0 ? 0.2 : 0.7));
  for (let sample = 0; sample < llm.samples; sample++) {
    const response = samples[sample];
    if (!response.ok) {
      failures++;
      note(`extraction sample ${sample + 1} failed: ${response.error instanceof Error ? response.error.message : response.error}`);
      continue;
    }
    const parsed = response.value;
    const results: any[] = Array.isArray(parsed?.results) ? parsed.results : [];
    const seenThisSample = new Set<string>();
    results.forEach((result, position) => {
      const raw = slugify(String(result.slug || result.title || ""));
      if (!raw) return;
      const earlier = known.has(raw) ? raw : slugVariants(raw).map((v) => (known.has(v) ? v : knownAliases.get(v))).find(Boolean);
      if (earlier) return; // already mapped in an earlier chunk
      const aliases = buildAliases(candidates.map((c) => ({ slug: c.id, title: c.title })));
      const match = candidates.find((c) => c.id === raw) ?? candidates.find((c) => c.id === (slugVariants(raw).map((v) => aliases.get(v)).find(Boolean) ?? aliases.get(slugify(String(result.title ?? "")))));
      if (match) {
        if (!seenThisSample.has(match.id)) match.extracted++;
        if (!match.label && result.label) match.label = String(result.label); // any sample's label will do
        seenThisSample.add(match.id);
        return;
      }
      const type = normalizeType(result.type);
      candidates.push({
        id: raw,
        title: String(result.title ?? raw),
        type: typeof type === "string" && (ENTRY_TYPES as readonly string[]).includes(type) ? type : "definition",
        summary: String(result.summary ?? ""),
        label: result.label ? String(result.label) : undefined,
        extracted: 1,
        firstSeen: sample * 1000 + position,
      });
      seenThisSample.add(raw);
    });
  }
  // Every extraction sample failing means the server is unreachable or broken, not that the chunk
  // is empty. Throw, so the chunk is not marked complete and a rerun retries it.
  if (samples.every((s) => !s.ok)) {
    const first = samples[0];
    throw new Error(`all ${llm.samples} extraction calls failed (${!first.ok && first.error instanceof Error ? first.error.message : "unknown error"})`);
  }
  if (candidates.length === 0) return { nodes: [], failures };

  // 2. Deduplication across samples: merge groups into the candidate seen most (then earliest).
  if (candidates.length > 1) {
    try {
      const listing = candidates.map((c) => `- ${c.id} | ${c.type} | ${c.title} | ${c.label ?? ""} | ${c.summary}`).join("\n");
      const parsed = await complete(fill(DEDUPE_PROMPT, { CANDIDATES: listing }), llm, 3072, 0.1);
      for (const group of Array.isArray(parsed?.groups) ? parsed.groups : []) {
        const members = (Array.isArray(group) ? group : []).map(String).map((id) => candidates.find((c) => c.id === id)).filter(Boolean) as Candidate[];
        if (members.length < 2) continue;
        members.sort((a, b) => b.extracted - a.extracted || a.firstSeen - b.firstSeen);
        const [keep, ...rest] = members;
        keep.extracted = Math.min(llm.samples, keep.extracted + rest.reduce((n, c) => n + c.extracted, 0));
        keep.firstSeen = Math.min(keep.firstSeen, ...rest.map((c) => c.firstSeen));
        keep.label ??= rest.find((c) => c.label)?.label;
        for (const c of rest) candidates.splice(candidates.indexOf(c), 1);
        note(`merged ${rest.map((c) => c.id).join(", ")} into ${keep.id}`);
      }
    } catch (error) {
      failures++;
      note(`deduplication failed: ${error instanceof Error ? error.message : error}`);
    }
  }
  candidates.sort((a, b) => (a.firstSeen % 1000) - (b.firstSeen % 1000) || a.firstSeen - b.firstSeen);

  // 3. Verification, voted: established here? general or example? which type?
  const earlierList = map.nodes.filter((n) => n.kind === "general").map((n) => `- ${n.id} | ${n.title}`).join("\n") || "(none yet)";
  const examples = exampleRanges(chunk.text);
  const fresh: MapNode[] = [];
  for (const candidate of candidates) {
    const votes = { established: 0, general: 0, specific: 0, answered: 0, types: new Map<string, number>(), reasons: [] as string[], systems: [] as string[] };
    const responses = await parallelVotes(llm.samples, (v) =>
      complete(
        fill(VERIFY_PROMPT, { SECTION: section, EXCERPT: chunk.text, EARLIER: earlierList, TITLE: candidate.title, TYPE: candidate.type, SUMMARY: candidate.summary }),
        llm,
        2048,
        v === 0 ? 0.1 : 0.6,
      ),
    );
    for (const response of responses) {
      if (!response.ok) {
        failures++;
        continue;
      }
      const parsed = response.value;
      {
        votes.answered++;
        if (parsed?.established === true) votes.established++;
        if (parsed?.kind === "general") votes.general++;
        const system = typeof parsed?.specific_system === "string" ? parsed.specific_system.trim() : "";
        if (system && !/^(none|n\/a|general|any|all)\b/i.test(system)) {
          votes.specific++;
          votes.systems.push(system);
        }
        const type = normalizeType(parsed?.type);
        if (typeof type === "string" && (ENTRY_TYPES as readonly string[]).includes(type)) votes.types.set(type, (votes.types.get(type) ?? 0) + 1);
        if (parsed?.reason) votes.reasons.push(String(parsed.reason));
      }
    }
    const need = majority(votes.answered || llm.samples);
    if (votes.established < need) {
      note(`rejected "${candidate.title}" (${candidate.id}): established ${votes.established}/${votes.answered}. ${votes.reasons[0] ?? ""}`);
      continue;
    }
    const type = [...votes.types.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? candidate.type;
    // Book structure breaks ties: a result numbered only inside an example section is an example,
    // unless the verifiers are (nearly) unanimous that it is general, which is how named results the
    // book draws out of an example (e.g. the Coriolis force) survive.
    const inExample = labelOnlyInExamples(chunk.text, candidate.label, examples);
    const nearlyUnanimous = votes.general >= Math.max(need, (votes.answered || llm.samples) - 1);
    // The model's own summary opening with "In the … example" (the result is a fact about that
    // example, not a named result drawn out of it) is decisive.
    const selfDescribedExample = /^\s*(in|for) (the|this)\b[^.,;:]{0,40}\bexample\b/i.test(candidate.summary);
    // Naming the specific system is an easier question than "general or example?", so a majority
    // naming one is decisive.
    const aboutOneSystem = votes.specific >= need;
    const overrule = selfDescribedExample || aboutOneSystem || (inExample === true && !nearlyUnanimous);
    if (aboutOneSystem && votes.general >= need) note(`${candidate.id}: ${votes.specific}/${votes.answered} verifiers name a specific system ("${votes.systems[0]}"); marked example despite ${votes.general}/${votes.answered} general votes`);
    else if (selfDescribedExample && votes.general >= need) note(`${candidate.id}: its summary places it in an example; marked example despite ${votes.general}/${votes.answered} general votes`);
    else if (overrule && votes.general >= need) note(`${candidate.id}: label ${candidate.label} appears only inside an example section; marked example despite ${votes.general}/${votes.answered} general votes`);
    if (inExample && nearlyUnanimous && !selfDescribedExample && !aboutOneSystem) note(`${candidate.id}: label ${candidate.label} is inside an example section, kept general (${votes.general}/${votes.answered} general votes)`);
    fresh.push({
      id: candidate.id,
      title: candidate.title,
      type,
      kind: overrule ? "example" : votes.general >= need ? "general" : "example",
      summary: candidate.summary,
      framework: chunk.section.framework,
      location: { section: chunk.section.label, chunk: chunk.id, pages: chunk.section.pages, ...(candidate.label ? { label: candidate.label } : {}) },
      support: { samples: llm.samples, extracted: candidate.extracted, established: votes.established, general: votes.general },
    });
  }

  // 3b. Second deduplication, voted, over the verified general results only (a shorter list than the
  // raw candidates, where duplicates are easier to see). A pair is merged only if a majority of votes
  // group it; the kept node is the earlier one in text order, and it inherits the other's label.
  // Results from the previous chunk and the same section are included as references, because a
  // statement that straddles a chunk boundary is otherwise extracted twice. A new result grouped with
  // a reference is dropped (the reference is never changed).
  const verified = fresh.filter((n) => n.kind === "general");
  const previousChunk = map.completedChunks.at(-1);
  const references = map.nodes.filter(
    (n) => n.kind === "general" && n.framework === chunk.section.framework && (n.location.chunk === previousChunk || n.location.section === chunk.section.label),
  );
  if (verified.length > 1 || (verified.length > 0 && references.length > 0)) {
    const pairVotes = new Map<string, number>();
    let answered = 0;
    const pool = [...references, ...verified];
    const isReference = (id: string) => references.some((n) => n.id === id);
    const listing = pool.map((n) => `- ${n.id} | ${n.type} | ${n.title} | ${n.location.label ?? ""} | ${n.summary}`).join("\n");
    const responses = await parallelVotes(llm.samples, (v) => complete(fill(DEDUPE_PROMPT, { CANDIDATES: listing }), llm, 3072, v === 0 ? 0.1 : 0.6));
    for (const response of responses) {
      if (!response.ok) {
        failures++;
        continue;
      }
      const parsed = response.value;
      {
        answered++;
        const seen = new Set<string>();
        for (const group of Array.isArray(parsed?.groups) ? parsed.groups : []) {
          const ids = (Array.isArray(group) ? group : []).map(String).filter((id) => pool.some((n) => n.id === id));
          for (let i = 0; i < ids.length; i++) {
            for (let j = i + 1; j < ids.length; j++) {
              if (isReference(ids[i]) && isReference(ids[j])) continue; // earlier results are settled
              const key = [ids[i], ids[j]].sort().join("|");
              if (seen.has(key)) continue;
              seen.add(key);
              pairVotes.set(key, (pairVotes.get(key) ?? 0) + 1);
            }
          }
        }
      }
    }
    const need = majority(answered || llm.samples);
    const order = (id: string) => (isReference(id) ? -1 : fresh.findIndex((n) => n.id === id));
    for (const [key, votes] of [...pairVotes.entries()].sort((a, b) => b[1] - a[1])) {
      const [a, b] = key.split("|");
      if (votes < need) {
        note(`not merged ${a} / ${b}: ${votes}/${answered} votes`);
        continue;
      }
      const keepId = order(a) <= order(b) ? a : b;
      const dropId = keepId === a ? b : a;
      const keep = isReference(keepId) ? references.find((n) => n.id === keepId) : fresh.find((n) => n.id === keepId);
      const drop = fresh.find((n) => n.id === dropId);
      if (!keep || !drop) continue; // already merged away
      if (!isReference(keepId)) {
        keep.location.label ??= drop.location.label;
        keep.support.extracted = Math.min(llm.samples, keep.support.extracted + drop.support.extracted);
      }
      fresh.splice(fresh.indexOf(drop), 1);
      note(isReference(keepId) ? `dropped ${dropId}: already mapped as ${keepId} (${votes}/${answered} votes)` : `merged ${dropId} into ${keepId} (${votes}/${answered} votes, second pass)`);
    }
  }

  // 4. Linking, voted, for general results only. Candidates: general nodes of the same framework from
  // earlier chunks, plus the other general nodes of this chunk. A link needs a majority of votes.
  // Links that agree with text order go in first; a backward link is added only if it doesn't close a cycle.
  const general = fresh.filter((n) => n.kind === "general");
  const position = new Map<string, number>([
    ...map.nodes.map((n, i): [string, number] => [n.id, i - map.nodes.length]),
    ...general.map((n, i): [string, number] => [n.id, i]),
  ]);
  const proposals: MapEdge[] = [];
  for (const node of general) {
    const pool = [...map.nodes.filter((n) => n.kind === "general"), ...general.filter((n) => n.id !== node.id)].filter((n) => n.framework === node.framework);
    if (pool.length === 0) continue;
    const allowed = new Set(pool.map((n) => n.id));
    const poolAliases = buildAliases(pool.map((n) => ({ slug: n.id, title: n.title })));
    const prompt = fill(LINK_PROMPT, {
      SECTION: section,
      EXCERPT: chunk.text,
      CANDIDATES: formatNodes(pool, true),
      SLUG: node.id,
      TYPE: node.type,
      TITLE: node.title,
      SUMMARY: node.summary,
    });
    const edgeVotes = new Map<string, { votes: number; reason: string }>();
    const externalVotes = new Map<string, { votes: number; name: string }>();
    let answered = 0;
    const responses = await parallelVotes(llm.samples, (v) => complete(prompt, llm, 2048, v === 0 ? 0.1 : 0.6));
    for (const response of responses) {
      if (!response.ok) {
        failures++;
        continue;
      }
      const parsed = response.value;
      {
        answered++;
        const seen = new Set<string>();
        for (const d of Array.isArray(parsed?.dependencies) ? parsed.dependencies : []) {
          const slug = typeof d === "string" ? d : String(d?.slug ?? "");
          const target = resolveDependencies([slug], node.id, allowed, poolAliases).resolved[0];
          if (!target || seen.has(target)) continue;
          seen.add(target);
          const entry = edgeVotes.get(target) ?? { votes: 0, reason: "" };
          entry.votes++;
          if (!entry.reason && typeof d === "object") entry.reason = String(d?.reason ?? "");
          edgeVotes.set(target, entry);
        }
        for (const name of Array.isArray(parsed?.external) ? parsed.external : []) {
          const text = String(name).trim();
          const key = slugify(text);
          if (!key || resolveDependencies([key], node.id, allowed, poolAliases).resolved.length) continue; // mapped, so not external
          const entry = externalVotes.get(key) ?? { votes: 0, name: text };
          entry.votes++;
          externalVotes.set(key, entry);
        }
      }
    }
    const need = majority(answered || llm.samples);
    for (const [from, { votes, reason }] of edgeVotes) {
      if (votes >= need) proposals.push({ from, to: node.id, votes, reason });
      else note(`${node.id}: link from ${from} had ${votes}/${answered} votes; not added`);
    }
    const external = [...externalVotes.values()].filter((e) => e.votes >= need).map((e) => e.name);
    if (external.length) node.external = external;
  }

  const reaches = (from: string, to: string): boolean => {
    const stack = [from];
    const seen = new Set<string>();
    while (stack.length) {
      const current = stack.pop()!;
      if (current === to) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      for (const edge of map.edges) if (edge.to === current) stack.push(edge.from);
    }
    return false;
  };
  const isForward = (p: MapEdge) => position.get(p.from)! < position.get(p.to)!;
  for (const p of [...proposals.filter(isForward), ...proposals.filter((q) => !isForward(q))]) {
    if (map.edges.some((e) => e.from === p.from && e.to === p.to)) continue;
    if (reaches(p.from, p.to)) {
      note(`${p.to}: refused ${p.from} → ${p.to} (would form a cycle${isForward(p) ? "" : "; against text order"})`);
      continue;
    }
    map.edges.push(p);
  }

  map.nodes.push(...fresh);
  return { nodes: fresh, failures };
}

// --- Main ---

function save(path: string, map: SourceMap) {
  map.generator.updated = new Date().toISOString();
  const temp = `${path}.tmp`;
  writeFileSync(temp, JSON.stringify(map, null, 2) + "\n");
  renameSync(temp, path); // atomic, so an interrupted run never leaves a half-written map
}

export function emptyMap(config: SourceConfig, llm: LLMOptions): SourceMap {
  const { sections: _sections, file: _file, ...source } = config;
  return { source, generator: { script: "scripts/map-source.ts", model: llm.model, samples: llm.samples, updated: "" }, completedChunks: [], nodes: [], edges: [], notes: [] };
}

async function main() {
  const argv = yargs(hideBin(process.argv))
    .option("config", { type: "string", demandOption: true, describe: "Source config (.config.json)" })
    .option("sections", { type: "string", describe: "Comma-separated section labels to map (default: all)" })
    .option("plan", { type: "boolean", default: false, describe: "Show the chunks and exit" })
    .option("limit", { type: "number", describe: "Process at most this many remaining chunks, then stop (rerun to continue)" })
    .option("redo", { type: "string", describe: "Remove the most recent chunk (its nodes, their edges, its notes) and process it again" })
    .option("samples", { type: "number", default: 3, describe: "Votes per step (extraction samples, verifiers, linkers)" })
    .option("model", { type: "string", default: DEFAULT_MODEL })
    .option("llm-url", { type: "string", default: DEFAULT_LLM_URL })
    .parseSync();

  const llm: LLMOptions = { model: argv.model, llmUrl: argv.llmUrl, samples: argv.samples };
  const configPath = resolve(expandHome(argv.config));
  const config: SourceConfig = JSON.parse(readFileSync(configPath, "utf8"));
  for (const section of config.sections) {
    if (!getFramework(section.framework)) throw new Error(`Section ${section.label}: unknown framework "${section.framework}"`);
  }
  const outPath = join(dirname(configPath), `${config.id}.json`);
  const chunks = buildChunks(config, argv.sections ? new Set(argv.sections.split(",").map((s) => s.trim())) : undefined);

  if (argv.plan) {
    for (const chunk of chunks) {
      const words = chunk.text.split(/\s+/).length;
      const firstLine = chunk.text.split("\n").find((line) => line.trim()) ?? "";
      console.log(`${chunk.id.padEnd(8)} ${String(words).padStart(5)} words  [${chunk.section.framework}]  ${firstLine.slice(0, 70)}`);
    }
    console.log(`\n${chunks.length} chunks, ${chunks.reduce((n, c) => n + c.text.split(/\s+/).length, 0)} words`);
    return;
  }

  const map: SourceMap = existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : emptyMap(config, llm);
  if (map.generator.samples !== undefined && map.generator.samples !== llm.samples) {
    console.warn(`⚠ map was built with --samples ${map.generator.samples}; continuing with ${llm.samples}`);
  }

  if (argv.redo) {
    if (map.completedChunks.at(-1) !== argv.redo) {
      throw new Error(`--redo ${argv.redo}: only the most recent chunk (${map.completedChunks.at(-1) ?? "none"}) can be redone.`);
    }
    const removed = new Set(map.nodes.filter((n) => n.location.chunk === argv.redo).map((n) => n.id));
    map.nodes = map.nodes.filter((n) => !removed.has(n.id));
    map.edges = map.edges.filter((e) => !removed.has(e.from) && !removed.has(e.to));
    map.notes = map.notes.filter((n) => n.chunk !== argv.redo);
    map.completedChunks.pop();
    save(outPath, map);
    console.log(`Removed chunk ${argv.redo}: ${removed.size} nodes and their edges. Processing it again.`);
  }

  const remaining = chunks.filter((chunk) => !map.completedChunks.includes(chunk.id));
  const todo = argv.limit !== undefined ? remaining.slice(0, argv.limit) : remaining;
  console.log(`${config.title}: ${chunks.length} chunks, ${chunks.length - remaining.length} already done, ${map.nodes.length} nodes so far.\n`);
  const started = Date.now();

  for (const [index, chunk] of todo.entries()) {
    const chunkStart = Date.now();
    let result: { nodes: MapNode[]; failures: number };
    try {
      result = await processChunk(chunk, map, llm);
    } catch (error) {
      console.error(`✗ ${chunk.id}: ${error instanceof Error ? error.message : error}. Stopping; rerun to resume from this chunk.`);
      process.exitCode = 1;
      return;
    }
    const { nodes, failures } = result;
    // Many failed calls mean the chunk's votes are unreliable: stop rather than accept it.
    const calls = llm.samples * (1 + nodes.length * 2 + 2);
    if (failures > calls / 4) {
      console.error(`✗ ${chunk.id}: ${failures} of ~${calls} calls failed; not marking it complete. Stopping; rerun to retry it.`);
      process.exitCode = 1;
      return;
    }
    map.completedChunks.push(chunk.id);
    save(outPath, map);

    const secs = Math.round((Date.now() - chunkStart) / 1000);
    const eta = Math.round((((Date.now() - started) / 1000 / (index + 1)) * (todo.length - index - 1)) / 60);
    const general = nodes.filter((n) => n.kind === "general").map((n) => n.id);
    const examples = nodes.filter((n) => n.kind === "example").map((n) => n.id);
    console.log(
      `✓ ${chunk.id.padEnd(8)} +${general.length} results (${general.join(", ") || "none"})` +
        `${examples.length ? `, ${examples.length} examples (${examples.join(", ")})` : ""} in ${secs}s` +
        `${failures ? `, ${failures} failed calls` : ""}  [${index + 1}/${todo.length}, ~${eta} min left]`,
    );
  }

  console.log(`\nDone: ${map.nodes.length} nodes, ${map.edges.length} edges → ${outPath}`);
}

if (process.argv[1]?.endsWith("map-source.ts")) {
  main().catch((error) => {
    console.error("Fatal error:", error);
    process.exit(1);
  });
}
