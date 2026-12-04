import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FINDING_ID, SCOPE_TAGS, claimTreeIds, hardenDir, parseGates, scopeProblems, verdictRecorded, type Focus } from "./focus.ts";
import { formatHit, searchArxiv, searchCrossref } from "./lit.ts";
import { g4Problem } from "./novelty.ts";
import {
	appendFinding,
	appendVerification,
	createTask,
	listTasks,
	loadFindings,
	queryFindings,
	readFindings,
	readVerifications,
	requeueVerification,
	verificationPending,
	type Finding,
	type VerificationCheck,
} from "./ledger.ts";
import { type PythonResult, runPython } from "./sandbox.ts";
import { assertFinding, findingFields, findingInputParams, RATIONALE_MAX, verdictInputParams } from "./schema.ts";
import { formatPaper, getPaper, searchPapers } from "./s2.ts";
import type { TopicPaths } from "./topic.ts";

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }], details: undefined });
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

const MAX_LIST = 50;
const CLAIM_CHARS = 240;
const DONE_SHOWN = 30;
/** A novelty pass must name at least this many papers checked. */
export const NOVELTY_MIN_PAPERS = 5;

/** "[verified, novel, insight]" style tag shown in ledger views. */
const tag = (f: Finding) => `[${[f.status, f.novelty, f.kind].filter(Boolean).join(", ")}]`;

/** Experiment block for full-finding views; empty when the finding has none. */
export const experimentText = (f: Pick<Finding, "experiment">) =>
	f.experiment ? `\nExperiment setup: ${f.experiment.setup}\nExperiment results: ${f.experiment.results}` : "";

/** Assumptions and proof steps for full-finding views; empty unless the finding is a derivation. */
export const proofText = (f: Pick<Finding, "proof">) =>
	f.proof
		? `\nAssumptions:\n${f.proof.assumptions.map((a) => `- ${a.id} (${a.type}): ${a.statement}`).join("\n")}\nProof steps:\n${f.proof.steps}`
		: "";

/** Sandbox cap for a derivation's check script, at ledger_add and in proof_run. */
export const PROOF_CHECK_SEC = 120;

/** One `CHECK <id> <type> <status>  <detail>` line printed by a derivation's check script (detail is not parsed). */
export interface CheckLine {
	id: string;
	type: string;
	status: string;
}

export const checkLines = (stdout: string): CheckLine[] =>
	[...stdout.matchAll(/^CHECK (\S+) (\S+) (\S+)/gm)].map(([, id, type, status]) => ({ id, type, status }));

/** Only symbolic identities and interval certifies are certified; numeric identities and searches are evidence. */
export function checkSummary(lines: CheckLine[]): string {
	const certified = lines.filter((c) => c.status === "PASS" && (c.type === "identity" || c.type === "certify"));
	const evidence = lines.filter((c) => c.status === "PASS-NUMERIC" || (c.status === "PASS" && c.type === "search"));
	const ids = (cs: CheckLine[]) => cs.map((c) => c.id).join(", ") || "none";
	return `Certified: ${ids(certified)}. Evidence only: ${ids(evidence)}.`;
}

/** Why a check script run does not admit its derivation; undefined when it does. */
export function checkProblem(r: PythonResult, steps: string): string | undefined {
	if (r.timedOut) return "timed out";
	if (r.exitCode !== 0) return `exited ${r.exitCode}`;
	const lines = checkLines(r.stdout);
	if (!lines.length) return "printed no CHECK lines";
	const failed = lines.filter((c) => c.status === "FAIL");
	if (failed.length) return `printed FAIL for ${failed.map((c) => c.id).join(", ")} but exited 0`;
	const cited = new Set([...steps.matchAll(/\bby (I[0-9]+)\b/g)].map((m) => m[1]));
	const missing = [...cited].filter((id) => !lines.some((c) => c.id === id));
	if (missing.length) return `has no CHECK line for ${missing.join(", ")}, cited in steps`;
	return undefined;
}

export interface SandboxRun extends PythonResult {
	sec: number;
}

/** One agent's sandbox wall-time budget, shared by python_run, ledger_add's check script, and proof_run. */
export function sandboxBudget({ budgetSec = Infinity, datasets = [] as string[], run = runPython } = {}) {
	let used = 0;
	return {
		budgetSec,
		left: () => budgetSec - used,
		/** Runs with the timeout clamped to what is left; undefined once the budget is used up. */
		async run(code: string, timeoutSec: number): Promise<SandboxRun | undefined> {
			const left = budgetSec - used;
			if (left < 1) return undefined;
			const timeout = Math.max(1, Math.floor(Math.min(timeoutSec, left)));
			used += timeout; // reserve before awaiting so calls that still overlap only see what is left
			const start = Date.now();
			const r = await run(code, timeout, { datasets });
			const sec = (Date.now() - start) / 1000;
			used -= timeout - sec; // refund the unused part of the reservation
			return { ...r, sec };
		},
	};
}
export type SandboxBudget = ReturnType<typeof sandboxBudget>;

/** paper_search; `onSearch` lets a caller count calls (verifiers must actually search before a novelty verdict). */
export function searchTool(onSearch?: () => void) {
	return defineTool({
		...s2Search,
		async execute(id, p, signal, onUpdate, ctx) {
			onSearch?.();
			return s2Search.execute(id, p, signal, onUpdate, ctx);
		},
	});
}

/** arxiv_search and crossref_search for harden runs; `onSearch` counts them toward a verifier's novelty minimum. */
export function litTools(onSearch?: () => void): ToolDefinition[] {
	const params = Type.Object({
		query: Type.String({ description: "Keyword query; include adjacent-field terms, e.g. 'additive noise masking record linkage'" }),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25, default: 10 })),
	});
	const make = (name: string, where: string, search: typeof searchArxiv) =>
		defineTool({
			name,
			label: `${where} search`,
			description: `Search ${where} for papers. Returns ids usable as ledger sources and with paper_details (${name === "arxiv_search" ? "arXiv:<id>" : "DOI:<doi>"}), title, year, venue, and a truncated abstract.`,
			parameters: params,
			async execute(_id, p) {
				onSearch?.();
				const hits = await search(p.query, p.limit ?? 10);
				return text(hits.length ? hits.map(formatHit).join("\n\n") : "No results.");
			},
		});
	return [
		make("arxiv_search", "arXiv", searchArxiv),
		make("crossref_search", "Crossref (journals, proceedings, books; strongest for older and non-CS work)", searchCrossref),
	];
}

export const s2Search = defineTool({
	name: "paper_search",
	label: "Paper search",
	description:
		"Search Semantic Scholar for papers. Returns paperId, title, year, venue, authors, citation count, and a truncated abstract. Use paperIds as sources in the ledger.",
	parameters: Type.Object({
		query: Type.String({ description: "Keyword query, e.g. 'flow matching optimal transport'" }),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30, default: 10 })),
		year: Type.Optional(Type.String({ description: "Year or range, e.g. '2023-' or '2020-2024'" })),
	}),
	async execute(_id, p) {
		const papers = await searchPapers(p.query, p.limit ?? 10, p.year);
		return text(papers.length ? papers.map((x) => formatPaper(x)).join("\n\n") : "No results.");
	},
});

export const s2Paper = defineTool({
	name: "paper_details",
	label: "Paper details",
	description: "Fetch one paper by Semantic Scholar paperId or prefixed id (e.g. 'arXiv:2210.02747', 'DOI:...'), with full abstract.",
	parameters: Type.Object({ id: Type.String() }),
	async execute(_id, p) {
		return text(formatPaper(await getPaper(p.id), 4000));
	},
});

/** Wrap a fetch tool (ledger_get, paper_details) so the ids it is called with are added to `sink`. */
export function trackFetches(tool: ToolDefinition, sink: Set<string>): ToolDefinition {
	return {
		...tool,
		execute: (id, p: { ids?: string[]; id?: string }, ...rest) => {
			for (const x of p.ids ?? [p.id ?? ""]) sink.add(x);
			return tool.execute(id, p as never, ...rest);
		},
	} as ToolDefinition;
}

/** `proofCheck` runs a derivation's check script at ledger_add; without it (no sandbox) the verifier runs it instead. */
export function ledgerTools(topic: TopicPaths, author: string, taskId?: string, proofCheck?: { sandbox: SandboxBudget; onRun?: (sec: number) => void }) {
	const add = defineTool({
		name: "ledger_add",
		label: "Add finding",
		description:
			"Record one atomic finding in the shared research ledger. Every claim must cite sources (paperIds or finding ids) you actually retrieved. Gaps and insights are independently verified later (citations, refutation attempt, novelty search). kind: literature = what the cited papers show; gap = an absence claim (no paper among those checked does X); insight = your own inference, hypothesis, or prediction; derivation = a mathematical statement (identity, inequality, bound, closed form) under stated assumptions, with `proof` (the full assumptions block and numbered steps, each ending with its justification: by A<k>, by I<k>, by <sourceId> <theorem/eq>, by step <k>, or algebra). Only derivations take `proof`, and a derivation needs `proof.check`: a self-contained Python script that prints one `CHECK <id> <identity|search|certify> <PASS|PASS-NUMERIC|FAIL>  <detail>` line per check and exits non-zero if any fails (`from archeck import identity, search, certify, done` prints them for you). It needs a CHECK I<k> for every step justified by I<k>, a search over the regime box for every inequality in the claim, and a certify for the final inequality when it has at most 4 free parameters on a bounded box. ledger_add runs it in the sandbox (120 s, from your sandbox time) and rejects the call with its output unless it exits 0 with at least one CHECK line. One derivation per lemma, citing earlier lemmas by finding id in steps (by f-xxxxxxxx) and in sources; record empirical validation as a separate insight citing the derivation's id.",
		parameters: findingInputParams,
		async execute(_id, p) {
			const record = { author, taskId, ...p, experiment: p.experiment ?? undefined, proof: p.proof ?? undefined, status: "unverified" as const };
			let note = "";
			if (record.kind === "derivation" && record.proof) {
				if (!record.proof.check) throw new Error("A derivation needs proof.check, a Python check script (see the ledger_add description); nothing recorded.");
				// Validate before spending sandbox time on a record that would be rejected anyway.
				assertFinding({ id: "f-00000000", ts: new Date().toISOString(), ...record });
				const r = proofCheck && (await proofCheck.sandbox.run(record.proof.check, PROOF_CHECK_SEC));
				if (r) {
					proofCheck?.onRun?.(r.sec);
					const problem = checkProblem(r, record.proof.steps);
					if (problem) throw new Error(`proof.check ${problem}; nothing recorded. Fix the script or the steps and call ledger_add again. Output:\n${r.output || "(no output)"}`);
					note = ` Check script passed. ${checkSummary(checkLines(r.stdout))}`;
				} else {
					note = ` Its check script was not run (${proofCheck ? "sandbox time used up" : "no sandbox"}); the verifier will run it.`;
				}
			}
			const f = appendFinding(topic.ledger, record);
			return text(`Recorded ${f.id}.${note}`);
		},
	});
	const list = defineTool({
		name: "ledger_list",
		label: "List findings",
		description:
			"Search findings recorded by all agents. Pass a keyword `query` to rank by relevance (otherwise newest first); filter by status, taskId, or since. Rows show titles; use ledger_get for the claim and evidence. Check this before researching to avoid duplicate work.",
		parameters: Type.Object({
			query: Type.Optional(Type.String({ description: "Keywords, e.g. 'consistency model sampling steps'" })),
			status: Type.Optional(Type.Union([Type.Literal("unverified"), Type.Literal("verified"), Type.Literal("refuted")])),
			taskId: Type.Optional(Type.String()),
			since: Type.Optional(Type.String({ description: "ISO timestamp" })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LIST, default: 20 })),
		}),
		async execute(_id, p) {
			const all = loadFindings(topic);
			if (!all.length) return text("Ledger is empty.");
			const { items, matched } = queryFindings(all, { ...p, limit: Math.min(p.limit ?? 20, MAX_LIST) });
			const head = `Showing ${items.length} of ${matched} matching (${all.length} total).`;
			const lines = items.map(
				// Lines written before the v2 schema have no title until the ledger is migrated.
				(f) => `${f.id} ${tag(f)}${f.taskId ? ` (${f.taskId})` : ""} ${f.title ?? clip(f.claim, CLAIM_CHARS)} (sources: ${f.sources.join(", ")})`,
			);
			return text([head, ...lines].join("\n"));
		},
	});
	const get = defineTool({
		name: "ledger_get",
		label: "Get findings",
		description: "Fetch full findings (title, claim, evidence, experiment, sources, author, task) by id.",
		parameters: Type.Object({ ids: Type.Array(Type.String(), { minItems: 1, maxItems: 20 }) }),
		async execute(_id, p) {
			const want = new Set(p.ids);
			const fs = loadFindings(topic).filter((f) => want.has(f.id));
			const vs = readVerifications(topic.verifications);
			const missing = p.ids.filter((id) => !fs.some((f) => f.id === id));
			const body = fs.map(
				(f) =>
					`${f.id} ${tag(f)} by ${f.author}${f.taskId ? ` for ${f.taskId}` : ""} at ${f.ts}${f.title ? `\nTitle: ${f.title}` : ""}\nClaim: ${f.claim}\nEvidence: ${f.evidence}${experimentText(f)}${proofText(f)}\nSources: ${f.sources.join(", ")}` +
					vs
						.filter((v) => v.findingId === f.id)
						.map((v) => `\nCheck ${v.check}: ${v.verdict} (${v.by}) ${clip(v.rationale, 400)}`)
						.join(""),
			);
			if (missing.length) body.push(`Not found: ${missing.join(", ")}`);
			return text(body.join("\n\n"));
		},
	});
	return { add, list, get };
}

/** Record verdicts for one finding; bound to that finding so a verifier cannot touch others. */
/** paper_search calls a verifier must make in its session before recording any novelty verdict. */
export const NOVELTY_MIN_SEARCHES = 3;

export const BASE_CHECKS: VerificationCheck[] = ["citation", "adversarial", "novelty"];

export function verifyTool(
	topic: TopicPaths,
	findingId: string,
	by: string,
	searches: () => number,
	checks: VerificationCheck[] = BASE_CHECKS,
	/** python_run calls this session; any reproduce verdict must rest on the verifier's own attempt. */
	runs: () => number = () => 0,
	/** Ids fetched with ledger_get or paper_details this session; when given, a citation verdict needs one of the finding's sources. */
	fetched?: () => ReadonlySet<string>,
	/** Computational finding with a sandbox: an adversarial verdict must rest on the verifier's own python_run. */
	adversarialNeedsRun = false,
	/** Exit codes of this session's proof_run calls (null: timed out or no script); given only when proof_run is offered. */
	proofRuns?: () => readonly (number | null)[],
): ToolDefinition {
	return defineTool({
		name: "verify_record",
		label: "Record verdict",
		description: `Record one check's verdict for finding ${findingId}. Call once per check (${checks.join(", ")}). Any novelty verdict requires at least ${NOVELTY_MIN_SEARCHES} paper_search calls in this session first. For novelty, pass means no checked paper anticipates the claim; list every paper you checked in sources (at least ${NOVELTY_MIN_PAPERS}) and the queries you ran in the rationale.`,
		parameters: verdictInputParams(checks),
		async execute(_id, input) {
			const p = { ...input, sources: input.sources ?? [] };
			if (p.check === "novelty" && searches() < NOVELTY_MIN_SEARCHES) {
				throw new Error(
					`A novelty verdict (including inconclusive) needs at least ${NOVELTY_MIN_SEARCHES} paper_search calls for prior work; you have made ${searches()}. Run paraphrased queries and related-terms searches first.`,
				);
			}
			if (p.check === "novelty" && p.verdict === "pass" && new Set(p.sources).size < NOVELTY_MIN_PAPERS) {
				throw new Error(
					`A novelty pass needs at least ${NOVELTY_MIN_PAPERS} distinct papers checked; you listed ${new Set(p.sources).size}. Search more (paraphrased queries, related terms) or record inconclusive.`,
				);
			}
			if (p.check === "reproduce" && runs() < 1) {
				throw new Error(
					"A reproduce verdict (including inconclusive) needs your own python_run attempt in this session; another finding's rerun does not count. Rerun what the evidence specifies (fewer seeds or a smaller n is fine if you say so); record inconclusive only if your attempt shows the setup cannot be rebuilt.",
				);
			}
			if (p.check === "proof" && runs() < 1) {
				throw new Error(
					"A proof verdict (including inconclusive) needs your own python_run counterexample search in this session, at the edges of the stated domain (boundaries of each regime assumption and limits such as h->0, r->inf, large d).",
				);
			}
			if (p.check === "proof" && proofRuns && !proofRuns().length) {
				throw new Error("A proof verdict (including inconclusive) needs a proof_run call first: it reruns the author's check script verbatim.");
			}
			if (p.check === "proof" && p.verdict === "pass" && proofRuns && !proofRuns().includes(0)) {
				throw new Error("A proof pass needs a proof_run that exits 0. If the stored script fails, times out, or is missing, record fail or inconclusive.");
			}
			if (p.check === "adversarial" && adversarialNeedsRun && runs() < 1) {
				throw new Error(
					"An adversarial verdict (including inconclusive) on a computational finding needs your own python_run refutation attempt in this session: rerun the weakest number, a counterexample, or a stress case (a reduced setup is fine if you say so).",
				);
			}
			if (p.check === "citation" && fetched) {
				const sources = readFindings(topic.ledger).find((f) => f.id === findingId)?.sources ?? [];
				const got = fetched();
				if (sources.length && !sources.some((s) => got.has(s))) {
					throw new Error(
						`A citation verdict (including inconclusive) needs you to open the cited sources first: ledger_get for finding ids, paper_details for paperIds. None of ${sources.join(", ")} was fetched this session.`,
					);
				}
			}
			const v = appendVerification(topic.verifications, { findingId, by, ...p });
			return text(`Recorded ${v.check}=${v.verdict} for ${findingId} (${v.id}).`);
		},
	});
}

export interface PythonToolOptions {
	/** Per-call timeout cap. */
	maxSec?: number;
	/** Total sandbox wall time for this tool instance (one agent); calls are clamped to what is left. */
	budgetSec?: number;
	/** Called after each run with its wall time; lets a caller count runs (reproduce verdicts need one). */
	onRun?: (sec: number) => void;
	/** The topic's datasets, mounted under /data for every call. */
	datasets?: string[];
	run?: typeof runPython;
	/** Budget shared with the agent's other sandbox tools; replaces budgetSec, datasets, and run. */
	sandbox?: SandboxBudget;
}

/** python_run with a per-call cap and a per-agent wall-time budget. Create one instance per agent. */
export function makePythonTool({ maxSec = 300, budgetSec = Infinity, onRun, datasets = [], run = runPython, sandbox = sandboxBudget({ budgetSec, datasets, run }) }: PythonToolOptions = {}) {
	const budgetNote = Number.isFinite(sandbox.budgetSec) ? ` Total sandbox time per agent is ${Math.round(sandbox.budgetSec / 60)} min; each result reports what is left.` : "";
	return defineTool({
		name: "python_run",
		label: "Run Python",
		description: `Run a Python 3.12 script in an offline sandbox (numpy, scipy, sympy, scikit-learn; no network; 2 GB RAM; files only under /work or /tmp, discarded after). Use for quick numeric checks, symbolic derivations, and toy experiments. timeout_sec is capped at ${maxSec}.${budgetNote} Print what you need; output is capped at 8000 chars.`,
		parameters: Type.Object({
			code: Type.String(),
			timeout_sec: Type.Optional(Type.Integer({ minimum: 1, maximum: maxSec, default: 60 })),
		}),
		// One container per agent at a time; sandboxBudget's reservation keeps the budget correct regardless.
		executionMode: "sequential",
		async execute(_id, p) {
			const r = await sandbox.run(p.code, Math.min(p.timeout_sec ?? 60, maxSec));
			if (!r) return text("[refused] Sandbox time budget for this agent is used up. Record what you have and finish; note any experiment left unrun.");
			onRun?.(r.sec);
			return text(`[${runStatus(r, sandbox)}]\n${r.output || "(no output)"}`);
		},
	});
}

const runStatus = (r: SandboxRun, sandbox: SandboxBudget) =>
	`${r.timedOut ? "timed out" : `exit ${r.exitCode}`}${Number.isFinite(sandbox.budgetSec) ? `; sandbox time left ${Math.max(0, Math.round(sandbox.left()))}s` : ""}`;

/** proof_run: reruns finding `findingId`'s stored check script verbatim; `onRun` gets each call's exit code. */
export function proofRunTool(topic: TopicPaths, findingId: string, sandbox: SandboxBudget, onRun?: (exitCode: number | null, sec: number) => void) {
	return defineTool({
		name: "proof_run",
		label: "Run proof check",
		description: `Run finding ${findingId}'s stored check script (proof.check) verbatim in the sandbox (${PROOF_CHECK_SEC}s cap, from your sandbox time) and return its output. Takes no arguments; you cannot edit the script. A proof pass needs a run that exits 0.`,
		parameters: Type.Object({}),
		executionMode: "sequential",
		async execute() {
			const script = readFindings(topic.ledger).find((f) => f.id === findingId)?.proof?.check;
			if (!script) {
				onRun?.(null, 0);
				return text(`Finding ${findingId} has no check script, so its proof cannot pass; record proof as inconclusive or fail.`);
			}
			const r = await sandbox.run(script, PROOF_CHECK_SEC);
			if (!r) {
				// Counted as a run that did not pass, so inconclusive and fail stay recordable.
				onRun?.(null, 0);
				return text("[refused] Sandbox time budget for this agent is used up, so the proof cannot pass; record proof as inconclusive or fail.");
			}
			onRun?.(r.timedOut ? null : r.exitCode, r.sec);
			return text(`[${runStatus(r, sandbox)}]\n${r.output || "(no output)"}\n${checkSummary(checkLines(r.stdout))}`);
		},
	});
}


/** Sandbox cap for the harden verdict's rerun of repro.py. */
export const REPRO_SEC = 900;

/** Room for the "Focus fx-... verdict: <outcome>. " prefix within the rationale limit. */
const SUMMARY_MAX = RATIONALE_MAX - 100;

/** A FindingInput property schema with a tool-specific description, so focus_verdict shares the ledger limits. */
const field = <T>(name: string, description: string) => Type.Unsafe<T>({ ...findingFields[name], description });

/**
 * Write a focus run's outcome back to the ledger: a verdict on the target (a free-text hypothesis becomes a
 * finding first), plus an optional narrowed claim queued for verification. Once per focus, and only after
 * the focus has finished at least one research task; any outcome but holds must cite settled refuting findings.
 */
export function focusVerdictTool(topic: TopicPaths, focus: Focus, run: typeof runPython = runPython, datasets: string[] = []): ToolDefinition {
	const by = `focus-${focus.key}`;
	const harden = focus.mode === "harden";
	const dir = join(topic.dir, hardenDir(focus.key));
	return defineTool({
		name: "focus_verdict",
		label: "Record focus verdict",
		description:
			"Record the final verdict on the hypothesis in the ledger, in the same epoch you write ## Verdict. holds: the claim stands as written (caveats already stated in the claim do not make it holds_with_limits). holds_with_limits: part of it is refuted; give the surviving narrowedClaim. fails: the main effect does not hold (narrowedClaim optional). For holds_with_limits and fails, list in refutedBy the settled (verified or refuted) findings that show which part is wrong. The target finding is marked refuted unless the outcome is holds; the narrowed claim becomes a new finding and is independently verified. A free-text hypothesis needs targetTitle; a narrowedClaim needs narrowedTitle.",
		parameters: Type.Object({
			outcome: Type.Union([Type.Literal("holds"), Type.Literal("holds_with_limits"), Type.Literal("fails")]),
			// The summary goes into the verdict's rationale (after a short prefix) and a free-text target's evidence.
			summary: Type.String({ minLength: 40, maxLength: SUMMARY_MAX, description: "Markdown. Which sub-claims held and which were refuted, with finding ids" }),
			targetTitle: Type.Optional(field<string>("title", "Short headline for the hypothesis; required when it is free text rather than a ledger finding")),
			narrowedTitle: Type.Optional(field<string>("title", "Short headline for the narrowed claim; required with narrowedClaim")),
			narrowedClaim: Type.Optional(field<string>("claim", "The claim that survives, stated so it can be checked on its own (one line)")),
			evidence: Type.Optional(field<string>("evidence", "Markdown. For the narrowed claim: setup and numbers, citing the finding ids it rests on")),
			sources: field<string[]>("sources", "paperIds and finding ids the verdict rests on"),
			refutedBy: Type.Optional(
				Type.Array(Type.String({ pattern: FINDING_ID.source }), { description: "Settled finding ids showing which part is wrong (required unless holds)" }),
			),
		}),
		async execute(_id, p) {
			if (verdictRecorded(topic, focus)) throw new Error("The focus verdict was already recorded.");
			// Validate the saved state, not the agent's intentions: it must already hold the verdict.
			const state = readFileSync(focus.state, "utf8");
			if (!/^## Verdict/m.test(state)) throw new Error("Save your final state with ## Verdict (state_write) before calling focus_verdict.");
			const untagged = scopeProblems(state);
			if (untagged.length) {
				throw new Error(
					`These items are left untested without an allowed reason; tag each with one of ${SCOPE_TAGS.map((t) => `[${t}]`).join(" ")} if the tools truly cannot test it, otherwise create tasks for them:\n${untagged.map((l) => `  ${l}`).join("\n")}`,
				);
			}
			const { gates, problems: gateProblems } = parseGates(state);
			if (harden && gateProblems.length) {
				throw new Error(`Every gate needs a line in ## Gates (judged against the claim being recorded):\n${gateProblems.map((l) => `  ${l}`).join("\n")}`);
			}
			// G4 rests on the full-text prior-work check, not on the orchestrator's reading.
			const g4 = harden ? g4Problem(topic, focus.key, gates.find((g) => g.id === "G4")?.status) : undefined;
			if (g4) throw new Error(g4);
			const tasks = listTasks(topic.tasks);
			if (!tasks.some((t) => t.focus === focus.key && t.type !== "verify" && t.status === "done")) {
				throw new Error(
					"No research task has finished in this focus yet. Test the open sub-claims first; deferred questions that paper_search or python_run can answer are in scope.",
				);
			}
			if (p.outcome === "holds_with_limits" && !p.narrowedClaim) throw new Error("holds_with_limits needs the narrowedClaim that survives.");
			const loaded = new Map(loadFindings(topic).map((f) => [f.id, f]));
			if (p.outcome !== "holds") {
				const ids = (p.refutedBy ?? []).filter((id) => id !== focus.findingId);
				const bad = ids.filter((id) => !loaded.has(id) || loaded.get(id)!.status === "unverified");
				if (!ids.length || bad.length) {
					throw new Error(
						`${p.outcome} needs refutedBy: settled (verified or refuted) findings, other than the target, showing which part is wrong${bad.length ? `; not settled or unknown: ${bad.join(", ")}` : ""}. If nothing in the claim is refuted, the outcome is holds.`,
					);
				}
			}
			// A verdict may not rest on findings that are unverified but can still be checked.
			const cited = [...new Set([...claimTreeIds(state), ...p.sources, ...(p.refutedBy ?? []), ...(`${p.summary} ${p.evidence ?? ""}`.match(/f-[0-9a-f]{8}/g) ?? [])])];
			const pending = verificationPending(topic, cited.filter((id) => id !== focus.findingId), focus.key);
			if (pending.length) {
				const queued = requeueVerification(topic, { addresses: pending, focus: focus.key });
				throw new Error(
					`The verdict cites unverified findings: ${pending.join(", ")}${queued.length ? ` (re-verification queued for ${queued.join(", ")})` : " (verification already queued)"}. Remove ## Verdict from your state and end this epoch; write the verdict again once they are settled.`,
				);
			}
			if (p.narrowedClaim && !p.narrowedTitle) throw new Error("narrowedClaim needs a narrowedTitle.");
			const existing = focus.findingId ?? readFindings(topic.ledger).find((f) => f.author === by && f.claim === focus.target)?.id;
			if (!existing && !p.targetTitle) throw new Error("The hypothesis is free text, so it becomes a finding: pass targetTitle.");
			// Last check before any write: the artifact must rerun cleanly in the sandbox.
			if (harden) {
				const script = join(dir, "repro.py");
				if (!existsSync(script)) throw new Error(`No artifact at ${join(hardenDir(focus.key), "repro.py")}. Create an artifact task that writes it.`);
				const r = await run(readFileSync(script, "utf8"), REPRO_SEC, { datasets });
				writeFileSync(join(dir, "repro.out"), r.output);
				if (r.timedOut || r.exitCode !== 0) {
					throw new Error(`repro.py ${r.timedOut ? `timed out after ${REPRO_SEC}s` : `exited ${r.exitCode}`}; fix it with an artifact task. Output tail:\n${r.output.slice(-1500)}`);
				}
			}
			// All checks are done; write the target, the narrowed claim, then the verdict that links them.
			const target =
				existing ??
				appendFinding(topic.ledger, {
					author: by,
					kind: "insight",
					role: "focus-target",
					title: p.targetTitle!,
					claim: focus.target,
					evidence: p.summary,
					sources: p.sources,
					status: "unverified",
				}).id;
			const narrowed = p.narrowedClaim
				? appendFinding(topic.ledger, {
						author: by,
						// A narrowed gap is still a gap: no computation to rerun. A narrowed derivation has no proof of its own, so it is an insight.
						kind: loaded.get(target)?.kind === "derivation" ? "insight" : (loaded.get(target)?.kind ?? "insight"),
						title: p.narrowedTitle!,
						claim: p.narrowedClaim,
						evidence: p.evidence ?? p.summary,
						sources: p.sources,
						status: "unverified",
					})
				: undefined;
			appendVerification(topic.verifications, {
				findingId: target,
				check: "adversarial",
				verdict: p.outcome === "holds" ? "pass" : "fail",
				rationale: `Focus ${focus.key} verdict: ${p.outcome}. ${p.summary}`,
				sources: p.sources,
				by,
				focus: { key: focus.key, outcome: p.outcome, ...(narrowed ? { narrowedFindingId: narrowed.id } : {}) },
			});
			// Readiness is derived, not chosen: the claim survives and every gate passed.
			const ready = harden && p.outcome !== "fails" && gates.every((g) => g.status === "passed");
			if (harden) {
				const record = { outcome: p.outcome, ready, claimId: narrowed?.id ?? target, gates };
				writeFileSync(join(dir, "gates.json"), JSON.stringify(record, null, 2) + "\n");
			}
			const blockers = gates.filter((g) => g.status !== "passed").map((g) => `${g.id} ${g.status}`).join(", ") || "claim fails";
			let readyNote = "";
			if (harden) readyNote = ready ? " Paper-ready: yes." : ` Paper-ready: no (${blockers}).`;
			if (!narrowed) return text(`Recorded ${p.outcome} on ${target}.${readyNote}`);
			createTask(topic.tasks, `Verify ${narrowed.id}`, narrowed.claim, { type: "verify", findingId: narrowed.id, focus: focus.key });
			return text(`Recorded ${p.outcome} on ${target}. Narrowed claim recorded as ${narrowed.id}; verification queued.${readyNote}`);
		},
	});
}

/** Orchestrator memory between epochs; the cap keeps every epoch's prompt small. */
export const STATE_CAP = 6000;

export function stateTool(topic: TopicPaths, path = topic.orchestratorState): ToolDefinition {
	return defineTool({
		name: "state_write",
		label: "Write orchestrator state",
		description: `Replace the orchestrator state file (your only memory next epoch). Max ${STATE_CAP} characters; longer content is rejected, so condense.`,
		parameters: Type.Object({ content: Type.String() }),
		async execute(_id, p) {
			if (p.content.length > STATE_CAP) {
				throw new Error(`State is ${p.content.length} chars; limit is ${STATE_CAP}. Condense (drop stale detail, merge items) and retry.`);
			}
			writeFileSync(path, p.content);
			return text(`Saved state (${p.content.length}/${STATE_CAP} chars).`);
		},
	});
}

/** With `focus`, created tasks are tagged with it and task_list shows only that focus run's tasks. */
export function taskTools(topic: TopicPaths, focus?: string) {
	const create = defineTool({
		name: "task_create",
		label: "Create task",
		description:
			"Create a research task for a subagent. Make it narrow and self-contained: one sub-area or question. If the task follows up on verifier objections, list those finding ids in `addresses`; they are re-verified when the task finishes.",
		parameters: Type.Object({
			title: Type.String(),
			description: Type.String({ description: "What to investigate, what output is expected, and any leads" }),
			addresses: Type.Optional(Type.Array(Type.String(), { description: "Finding ids whose objections this task resolves" })),
		}),
		async execute(_id, p) {
			const known = new Set(readFindings(topic.ledger).map((f) => f.id));
			const unknown = (p.addresses ?? []).filter((id) => !known.has(id));
			if (unknown.length) throw new Error(`Unknown finding id(s): ${unknown.join(", ")}`);
			const addresses = p.addresses?.length ? p.addresses : undefined;
			return text(`Created ${createTask(topic.tasks, p.title, p.description, { addresses, focus }).id}.`);
		},
	});
	const list = defineTool({
		name: "task_list",
		label: "List tasks",
		description: `List open and claimed tasks, plus the ${DONE_SHOWN} most recent done tasks (titles only). Pass all=true for every done task.`,
		parameters: Type.Object({ all: Type.Optional(Type.Boolean()) }),
		async execute(_id, p) {
			const ts = listTasks(topic.tasks).filter((t) => t.focus === focus);
			if (!ts.length) return text("No tasks.");
			const active = ts.filter((t) => t.status !== "done");
			const done = ts.filter((t) => t.status === "done");
			const shownDone = p.all ? done : done.slice(-DONE_SHOWN);
			const line = (t: (typeof ts)[number]) => `${t.id} [${t.status}] ${t.title}`;
			return text(
				[
					`${active.length} open/claimed, ${done.length} done${shownDone.length < done.length ? ` (showing last ${shownDone.length})` : ""}.`,
					...active.map(line),
					...shownDone.map(line),
				].join("\n"),
			);
		},
	});
	return { create, list };
}
