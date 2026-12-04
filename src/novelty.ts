// Full-text prior-work check for harden runs: a scout plans reading groups, code downloads the papers, readers
// go through them in parallel, and a judge records the target's novelty verdict. Replaces the abstract-only check.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { AgentResult, AgentSpec } from "./agent.ts";
import { hardenDir, type Focus } from "./focus.ts";
import { appendVerification, readVerifications, type Finding } from "./ledger.ts";
import { RATIONALE_MAX } from "./schema.ts";
import { experimentText, litTools, NOVELTY_MIN_PAPERS, proofText, s2Paper, s2Search } from "./tools.ts";
import type { TopicPaths } from "./topic.ts";

const MAX_GROUPS = 8;
const MAX_PAPERS_PER_GROUP = 4;
/** Readers running at once; each reads several long papers. */
const READERS = 4;
/** Extra papers a reader may pull in full while following citations. */
const READER_FETCHES = 4;
const ARXIV_ID = /^(\d{4}\.\d{4,5}|[a-z-]+\/\d{7})$/;
const text = (s: string) => ({ content: [{ type: "text" as const, text: s }], details: undefined });

/** Cache of extracted full texts shared by every topic (topics/ is untracked; arui skips dirs without a ledger). */
export const fullTextDir = (topic: TopicPaths) => join(topic.dir, "..", ".fulltext");

/** Download an arXiv PDF and extract its text with pypdf (via uv); returns the text path. Throws on failure. */
export function fetchArxivText(id: string, dir: string): string {
	if (!ARXIV_ID.test(id)) throw new Error(`not an arXiv id: ${id}`);
	const safe = id.replace("/", "_");
	const txt = join(dir, `${safe}.txt`);
	if (existsSync(txt)) return txt;
	mkdirSync(dir, { recursive: true });
	const pdf = join(dir, `${safe}.pdf`);
	execFileSync("curl", ["-sfL", "--max-time", "90", "-o", pdf, `https://arxiv.org/pdf/${id}`]);
	const extract = "import pypdf,sys;r=pypdf.PdfReader(sys.argv[1]);open(sys.argv[2],'w').write('\\n'.join((p.extract_text() or '') for p in r.pages))";
	execFileSync("uv", ["run", "--quiet", "--with", "pypdf", "python", "-c", extract, pdf, txt], { stdio: "ignore", timeout: 180_000 });
	return txt;
}

const normId = (s: string) => s.replace(/^arXiv:/i, "").replace(/v\d+$/, "");

/** The verifier name a fan-out records under; its presence means the check has run for this harden key. */
export const noveltyBy = (key: string) => `novelty-${key}`;
export const noveltyVerdict = (topic: Pick<TopicPaths, "verifications">, key: string) =>
	readVerifications(topic.verifications).filter((v) => v.by === noveltyBy(key)).at(-1);

export interface Plan {
	ingredients: string[];
	groups: { name: string; focus: string; papers: string[] }[];
}

export interface FanoutOptions {
	topic: TopicPaths;
	focus: Focus;
	target: Finding;
	/** runAgent, or a test fake; `common` carries cwd-independent agent settings (models, signal, budget hooks). */
	run: (spec: AgentSpec) => Promise<AgentResult>;
	common: Omit<AgentSpec, "name" | "cwd" | "systemPrompt" | "prompt" | "builtinTools" | "tools">;
	log: (line: string) => void;
	/** Full-text getter (download + extract); tests pass a fake. URLs are built only from validated arXiv ids. */
	getText?: (id: string, dir: string) => string;
}

const AUDITOR = `You are a meticulous prior-work auditor. Decide whether published work anticipates a specific research claim.
Read papers in FULL with the read tool (offset/limit, ~800 lines per chunk); abstracts are not enough, so look in theory
sections, appendices, and experiments. Only cite what you actually read. Be adversarial toward the claim: your job is to
find anticipation if it exists, but a generic statement in the same area is related, not partial.
Ratings per ingredient: anticipated (stated or derived, perhaps in other notation), partial (a close special case, or the
idea stated qualitatively without its quantitative form), related (same area, different quantity), absent.`;

const claimBlock = (f: Finding) => `# Claim under test (finding ${f.id})
${f.title ? `Title: ${f.title}\n` : ""}Claim: ${f.claim}
Evidence: ${f.evidence}${experimentText(f)}${proofText(f)}`;

/** Runs the fan-out and records the novelty verdict on the target; returns how many agents ran. */
export async function runNoveltyFanout(o: FanoutOptions): Promise<number> {
	const { topic, focus, target, run, common, log } = o;
	const getText = o.getText ?? fetchArxivText;
	const out = join(topic.dir, hardenDir(focus.key), "novelty");
	const cache = fullTextDir(topic);
	mkdirSync(out, { recursive: true });
	let agents = 0;
	const agent = (spec: Omit<AgentSpec, keyof FanoutOptions["common"]>) => (agents++, run({ ...common, ...spec }));

	// 1. Scout: split the claim into ingredients and plan reading groups of arXiv papers.
	let plan: Plan | undefined;
	const planTool = defineTool({
		name: "novelty_plan",
		label: "Record reading plan",
		description: `Record the ingredients and up to ${MAX_GROUPS} reading groups (each up to ${MAX_PAPERS_PER_GROUP} arXiv ids; a group may have none if its literature is not on arXiv). Call once.`,
		parameters: Type.Object({
			ingredients: Type.Array(Type.String(), { minItems: 1, maxItems: 8, description: "Separable parts of the claim that could each be anticipated (I1, I2, ...)" }),
			groups: Type.Array(
				Type.Object({
					name: Type.String({ pattern: "^[a-z0-9-]{3,40}$" }),
					focus: Type.String({ description: "What to look for in these papers, and which ingredients they threaten" }),
					papers: Type.Array(Type.String(), { maxItems: MAX_PAPERS_PER_GROUP, description: "arXiv ids, e.g. 2004.05675" }),
				}),
				{ minItems: 1, maxItems: MAX_GROUPS },
			),
		}),
		async execute(_id, p) {
			const bad = p.groups.flatMap((g) => g.papers.map(normId)).filter((id) => !ARXIV_ID.test(id));
			if (bad.length) throw new Error(`Not arXiv ids: ${bad.join(", ")}. Use bare ids like 2004.05675; put non-arXiv literature in a group with no papers.`);
			plan = { ingredients: p.ingredients, groups: p.groups.map((g) => ({ ...g, papers: g.papers.map(normId) })) };
			return text(`Plan recorded: ${p.groups.length} groups.`);
		},
	});
	await agent({
		name: "novelty-scout",
		cwd: out,
		systemPrompt: `${AUDITOR}\n\nYou are the SCOUT. You do not judge; you find what must be read.`,
		prompt: `${claimBlock(target)}

1. Split the claim into its separable ingredients (I1, I2, ...): pieces that prior work could anticipate on its own.
2. Search widely (arxiv_search, crossref_search, paper_search; paraphrases, adjacent fields, older terminology, theory
   that would make the claim a corollary). Aim for the 15-30 papers most likely to anticipate any ingredient.
3. Call novelty_plan once with the ingredients and reading groups of related papers (arXiv ids). Add a group with no
   papers for important literature that is not on arXiv, and describe in its focus what to find.`,
		builtinTools: [],
		tools: [s2Search, s2Paper, ...litTools(), planTool],
	});
	if (!plan) {
		log(`[novelty] scout recorded no plan; novelty check not run`);
		return agents;
	}
	const ingredients = plan.ingredients.map((x, i) => `- I${i + 1}: ${x}`).join("\n");

	// 2. Download every planned paper once; readers are told which ones failed.
	const texts = new Map<string, string>();
	for (const id of new Set(plan.groups.flatMap((g) => g.papers))) {
		try {
			texts.set(id, getText(id, cache));
		} catch (e) {
			log(`[novelty] could not fetch arXiv:${id}: ${String(e).slice(0, 160)}`);
		}
	}
	log(`[novelty] plan: ${plan.groups.length} groups, ${texts.size} full texts`);

	// 3. Readers, READERS at a time, each writing <group>/report.md.
	const queue = [...plan.groups];
	const readOne = async (g: Plan["groups"][number]) => {
		const cwd = join(out, g.name);
		mkdirSync(cwd, { recursive: true });
		let fetched = 0;
		const fullText = defineTool({
			name: "arxiv_fulltext",
			label: "arXiv full text",
			description: `Download an arXiv paper and extract its full text; returns a path to read. At most ${READER_FETCHES} calls.`,
			parameters: Type.Object({ id: Type.String({ description: "arXiv id, e.g. 2004.05675" }) }),
			async execute(_id, p) {
				if (++fetched > READER_FETCHES) throw new Error(`Full-text budget used up (${READER_FETCHES}).`);
				return text(`Extracted to ${getText(normId(p.id), cache)}`);
			},
		});
		const files = g.papers.map((id) => `- arXiv:${id}: ${texts.get(id) ?? "(download failed; use arxiv_fulltext or judge from what you can retrieve)"}`).join("\n");
		await agent({
			name: `novelty-${g.name}`,
			cwd,
			systemPrompt: AUDITOR,
			prompt: `${claimBlock(target)}

# Ingredients
${ingredients}

# Your group: ${g.name}
${g.focus}

Full texts to read in full:
${files || "- (none; find sources with the search tools and arxiv_fulltext)"}

Follow close leads through their citations with the search tools and arxiv_fulltext. Then write report.md here:
## Verdict (one line: anticipated / partially anticipated / not anticipated)
## Per paper (id, title, year; each ingredient's rating, with a verbatim quote and page/section for partial or anticipated)
## Leads followed
## Closest prior work (top 3, how each differs)`,
			builtinTools: ["read", "write", "ls"],
			tools: [s2Search, s2Paper, ...litTools(), fullText],
		});
	};
	const worker = async (): Promise<void> => {
		for (let g = queue.shift(); g; g = queue.shift()) await readOne(g);
	};
	const workers: Promise<void>[] = [];
	for (let i = 0; i < Math.min(READERS, queue.length); i++) workers.push(worker());
	await Promise.all(workers);

	// 4. Judge: synthesize the reports into summary.md and the target's novelty verdict.
	const read = [...texts.keys()].map((id) => `arXiv:${id}`);
	let recorded = false;
	const recordTool = defineTool({
		name: "novelty_record",
		label: "Record novelty verdict",
		description: `Record the novelty verdict for ${target.id}. pass: no paper anticipates the claim as a whole (partials allowed; name them). fail: some paper anticipates it (cite it). inconclusive: the reading could not settle it. A pass needs at least ${NOVELTY_MIN_PAPERS} papers in sources. Call once, after writing summary.md.`,
		parameters: Type.Object({
			verdict: Type.Union([Type.Literal("pass"), Type.Literal("fail"), Type.Literal("inconclusive")]),
			rationale: Type.String({ minLength: 40, maxLength: RATIONALE_MAX - 120, description: "Markdown: per-ingredient ratings and the closest papers" }),
			sources: Type.Array(Type.String({ pattern: "^(arXiv:\\S+|DOI:\\S+|[0-9a-f]{40})$" }), { maxItems: 40 }),
		}),
		async execute(_id, p) {
			if (recorded) throw new Error("The novelty verdict was already recorded.");
			if (p.verdict === "pass" && new Set(p.sources).size < NOVELTY_MIN_PAPERS) throw new Error(`A pass needs at least ${NOVELTY_MIN_PAPERS} papers in sources.`);
			const rationale = `Full-text prior-work check (${plan!.groups.length} reading groups, ${texts.size} papers read in full; reports in ${hardenDir(focus.key)}/novelty/). ${p.rationale}`;
			appendVerification(topic.verifications, { findingId: target.id, check: "novelty", verdict: p.verdict, rationale, sources: p.sources, by: noveltyBy(focus.key) });
			recorded = true;
			return text(`Recorded novelty=${p.verdict} for ${target.id}.`);
		},
	});
	await agent({
		name: "novelty-judge",
		cwd: out,
		systemPrompt: `${AUDITOR}\n\nYou are the JUDGE. Readers have each read a group of papers in full; you combine their reports.`,
		prompt: `${claimBlock(target)}

# Ingredients
${ingredients}

Read every */report.md under ${out} (ls, then read). Spot-check the quote behind any partial or anticipated rating
against the full text (paths below) before relying on it. Then:
1. Write summary.md here: ## Verdict, ## Per ingredient (rating, the papers behind it, with quotes), ## Closest prior work
   (top 5, how each differs), ## Must-cite, ## Gaps (literature that could not be read in full).
2. Call novelty_record. The claim as a whole fails only if one paper (or an explicit combination a paper states)
   anticipates it; partial ingredient matches belong in the rationale, not in a fail.

Full texts available: ${[...texts].map(([id, p]) => `arXiv:${id} ${p}`).join("; ") || "none"}
Papers read in full (usable as sources): ${read.join(", ") || "none"}`,
		builtinTools: ["read", "write", "ls"],
		tools: [s2Paper, recordTool],
	});
	log(`[novelty] ${recorded ? `recorded ${noveltyVerdict(topic, focus.key)?.verdict}` : "judge recorded no verdict"} for ${target.id}; summary ${join(hardenDir(focus.key), "novelty", "summary.md")}`);
	return agents;
}

/** Tool-facing check: the fan-out verdict for this harden key, or why a G4 pass is not allowed. */
export function g4Problem(topic: Pick<TopicPaths, "verifications">, key: string, g4Status: string | undefined): string | undefined {
	const v = noveltyVerdict(topic, key);
	if (!v) return "The full-text prior-work check has not recorded a verdict for this harden run; G4 cannot be settled. End the run; rerunning harden retries it.";
	if (g4Status === "passed" && v.verdict !== "pass") return `G4 can be passed only if the full-text prior-work check passed; it recorded ${v.verdict}. Mark G4 failed (or tag it) and cite the target.`;
	return undefined;
}

/** Summary path for prompts. */
export const noveltySummary = (key: string) => join(hardenDir(key), "novelty", "summary.md");
export const readIfExists = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
