import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readVerifications } from "./ledger.ts";
import type { TopicPaths } from "./topic.ts";

/** A depth run testing one hypothesis: a finding id or free text. */
export interface Focus {
	key: string;
	target: string;
	/** Set when the target is a ledger finding id. */
	findingId?: string;
	started: string;
	/** harden: prepare a verified finding for a paper, judged by GATES instead of a free claim tree. */
	mode?: "harden";
	/** Orchestrator state (claim tree) for this focus, separate from the breadth state. */
	state: string;
}

/** Harden-run gates, in order; each must be passed, failed, or scope-tagged before the verdict. */
export const GATES = ["generalize", "alternative", "leakage", "prior-work", "mechanism", "artifact"] as const;
export type GateStatus = "passed" | "failed" | "deferred";
export interface Gate {
	id: string;
	name: string;
	status: GateStatus;
	findings: string[];
}

/** Topic-relative directory for a harden run's artifact (repro.py, repro.out, gates.json). */
export const hardenDir = (key: string) => join("harden", key);

export const FINDING_ID = /^f-[0-9a-f]{8}$/;

/** The only accepted reasons to leave a question untested: things no agent tool can do. */
export const SCOPE_TAGS = ["needs-full-text", "needs-gpu", "needs-real-llm", "needs-external-data", "needs-human"];
const TAG = new RegExp(`\\[(${SCOPE_TAGS.join("|")})\\]`);

const section = (state: string, name: string) => state.split(/^## /m).find((s) => s.startsWith(name)) ?? "";

/**
 * Lines that leave work untested without an allowed reason: claim-tree entries marked out of scope, and
 * open-question bullets, that lack a SCOPE_TAGS tag. Anything else is testable and must be tested.
 */
export function scopeProblems(state: string): string[] {
	const lines = (s: string) => s.split("\n").slice(1).map((l) => l.trim());
	const tree = lines(section(state, "Claim tree")).filter((l) => /out of scope/i.test(l));
	const open = lines(section(state, "Open questions")).filter((l) => l.startsWith("-"));
	return [...tree, ...open].filter((l) => !TAG.test(l));
}

/**
 * Parse the ## Gates section: one `- G<n> <name>: passed|failed (f-...)` or scope-tagged line per gate.
 * Returns the parsed gates and one problem line per gate that is missing or malformed.
 */
export function parseGates(state: string): { gates: Gate[]; problems: string[] } {
	const lines = section(state, "Gates").split("\n").slice(1).map((l) => l.trim());
	const gates: Gate[] = [];
	const problems: string[] = [];
	for (const [i, name] of GATES.entries()) {
		const id = `G${i + 1}`;
		const line = lines.find((l) => new RegExp(`^-\\s*${id}\\b`).test(l));
		const findings = line?.match(/f-[0-9a-f]{8}/g) ?? [];
		const status = line && (/:\s*(passed|failed)\b/i.exec(line)?.[1]?.toLowerCase() as GateStatus | undefined);
		if (!line) problems.push(`${id} ${name}: missing`);
		else if (status && findings.length) gates.push({ id, name, status, findings });
		else if (!status && TAG.test(line)) gates.push({ id, name, status: "deferred", findings });
		else problems.push(`${id} ${name}: needs "passed (f-...)", "failed (f-...)", or a scope tag: ${line}`);
	}
	return { gates, problems };
}

/** Finding ids cited in the claim tree (the whole state if it has no claim tree). */
export function claimTreeIds(state: string): string[] {
	const tree = section(state, "Claim tree") || state;
	return [...new Set(tree.match(/f-[0-9a-f]{8}/g) ?? [])];
}

/** Whether focus_verdict has recorded this focus's verdict, in this or any earlier run. */
export function verdictRecorded(topic: Pick<TopicPaths, "verifications">, focus: Pick<Focus, "key">): boolean {
	return readVerifications(topic.verifications).some((v) => v.by === `focus-${focus.key}`);
}

/** Reuse the focus with the same mode and target (so a later run continues its claim tree), else start a new one. */
export function resolveFocus(topic: TopicPaths, target: string, mode?: Focus["mode"]): Focus {
	const file = join(topic.state, "focus.json");
	let all: Omit<Focus, "state">[] = [];
	if (existsSync(file)) {
		// Fail loudly: resetting a corrupt file would orphan existing claim trees.
		try {
			all = JSON.parse(readFileSync(file, "utf8"));
		} catch (e) {
			throw new Error(`cannot parse ${file}: ${(e as Error).message}`);
		}
	}
	let f = all.find((x) => x.target === target && x.mode === mode);
	if (!f) {
		f = {
			// Harden keys share the fx- prefix: the ledger schema pins it; `mode` tells them apart.
			key: `fx-${randomUUID().slice(0, 8)}`,
			target,
			...(FINDING_ID.test(target) ? { findingId: target } : {}),
			started: new Date().toISOString(),
			...(mode ? { mode } : {}),
		};
		all.push(f);
		writeFileSync(file, JSON.stringify(all, null, 2));
	}
	const state = join(topic.state, `focus-${f.key}.md`);
	if (!existsSync(state)) writeFileSync(state, `# Focus state: ${target}\n\n(no epochs run yet)\n`);
	return { ...f, state };
}
