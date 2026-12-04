import { test } from "node:test";
import assert from "node:assert/strict";
import { PAPER, PAPERS, VALID, why } from "./records.ts";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendFinding,
	claimNextTask,
	createTask,
	enqueueVerifyTasks,
	listTasks,
	loadFindings,
	readFindings,
	readVerifications,
	type Finding,
	type Verification,
	applyVerifications,
	appendVerification,
	updateTask,
} from "../src/ledger.ts";
import { ensureTopic } from "../src/topic.ts";
import { BASE_CHECKS, focusVerdictTool, ledgerTools, makePythonTool, PROOF_CHECK_SEC, proofRunTool, sandboxBudget, trackFetches, verifyTool } from "../src/tools.ts";
import { resolveFocus, scopeProblems } from "../src/focus.ts";

const F: Finding = { id: "f1", ts: "t0", author: "a", title: "t", claim: "c", evidence: "e", sources: ["p"], status: "unverified", kind: "insight" };
const v = (check: Verification["check"], verdict: Verification["verdict"], ts: string): Verification => ({
	id: `v-${ts}`, ts, findingId: "f1", check, verdict, rationale: "", sources: [], by: "ver",
});
const derive = (...vs: Verification[]) => applyVerifications([F], vs)[0];
/** Plain JSON view of a tool's parameters (drops TypeBox's symbol keys). */
const json = (x: unknown) => JSON.parse(JSON.stringify(x));

test("status: citation+adversarial pass verifies; either failing refutes; novelty is separate", () => {
	assert.equal(derive().status, "unverified");
	assert.equal(derive(v("citation", "pass", "1")).status, "unverified", "one check is not enough");
	const ok = derive(v("citation", "pass", "1"), v("adversarial", "pass", "2"), v("novelty", "pass", "3"));
	assert.deepEqual([ok.status, ok.novelty], ["verified", "novel"]);
	const known = derive(v("citation", "pass", "1"), v("adversarial", "pass", "2"), v("novelty", "fail", "3"));
	assert.deepEqual([known.status, known.novelty], ["verified", "known"], "known is still true");
	assert.equal(derive(v("citation", "pass", "1"), v("adversarial", "fail", "2")).status, "refuted");
	assert.equal(derive(v("citation", "fail", "1"), v("adversarial", "pass", "2")).status, "refuted");
	assert.equal(derive(v("adversarial", "inconclusive", "1"), v("citation", "pass", "2")).status, "unverified");
});

test("latest verdict per check wins regardless of file order", () => {
	assert.equal(derive(v("adversarial", "pass", "3"), v("citation", "pass", "1"), v("adversarial", "fail", "2")).status, "verified");
});

test("verify tasks: one per gap/insight (incl. legacy unkinded), never for literature, never twice", () => {
	const t = ensureTopic("vq", mkdtempSync(join(tmpdir(), "ar-")));
	const base = { ...VALID, author: "a", status: "unverified" as const };
	appendFinding(t.ledger, { ...base, kind: "literature", claim: "lit is the claim under test" });
	const gap = appendFinding(t.ledger, { ...base, kind: "gap", claim: "gap is the claim under test" });
	// Unkinded lines predate kinds and the schema, so they are only ever read.
	appendFileSync(t.ledger, JSON.stringify({ id: "f-0000aaaa", ts: new Date().toISOString(), author: "a", claim: "old", evidence: "e", sources: ["p"], status: "unverified" }) + "\n");
	const legacy = { id: "f-0000aaaa" };
	assert.equal(enqueueVerifyTasks(t), 2);
	assert.equal(enqueueVerifyTasks(t), 0, "idempotent");
	const ids = listTasks(t.tasks).map((x) => x.findingId).sort();
	assert.deepEqual(ids, [gap.id, legacy.id].sort());
});

test("claim order: verify tasks before older research; allow filter restricts", () => {
	const t = ensureTopic("vc", mkdtempSync(join(tmpdir(), "ar-")));
	createTask(t.tasks, "research", "d");
	createTask(t.tasks, "verify", "d", { type: "verify", findingId: "f1" });
	assert.equal(claimNextTask(t.tasks, "x")?.type, "verify");
	assert.equal(claimNextTask(t.tasks, "x", (x) => x.type === "verify"), undefined, "research filtered out");
	assert.equal(claimNextTask(t.tasks, "x")?.title, "research");
});

test("verify_record: bound to one finding; novelty pass needs enough papers", async () => {
	const t = ensureTopic("vr", mkdtempSync(join(tmpdir(), "ar-")));
	const f = appendFinding(t.ledger, { ...VALID, author: "a", kind: "insight", claim: "c is the claim under test", status: "unverified" });
	let searches = 0;
	const tool = verifyTool(t, f.id, "ver-1", () => searches);
	const call = (p: object) => tool.execute("id", p as never, undefined, undefined, {} as never);
	// Any novelty verdict, even inconclusive, is refused until the verifier has searched.
	await assert.rejects(() => call({ check: "novelty", verdict: "inconclusive", rationale: why("r"), sources: [] }), /at least 3 paper_search calls/);
	await call({ check: "citation", verdict: "inconclusive", rationale: why("other checks unaffected"), sources: [] });
	searches = 3;
	await assert.rejects(() => call({ check: "novelty", verdict: "pass", rationale: why("r"), sources: [PAPERS[0], PAPERS[1], PAPERS[0]] }), /at least 5/);
	await call({ check: "novelty", verdict: "pass", rationale: why("q1 q2 q3"), sources: PAPERS });
	await call({ check: "citation", verdict: "pass", rationale: why("ok"), sources: [PAPER] });
	await call({ check: "adversarial", verdict: "pass", rationale: why("survived"), sources: [] });
	const got = loadFindings(t).find((x) => x.id === f.id);
	assert.deepEqual([got?.status, got?.novelty], ["verified", "novel"]);
});

test("reproduce: absent is neutral, must pass when recorded, and a failed rerun refutes", () => {
	const base = [v("citation", "pass", "1"), v("adversarial", "pass", "2")];
	assert.equal(derive(...base).status, "verified");
	assert.equal(derive(...base, v("reproduce", "inconclusive", "3")).status, "unverified");
	assert.equal(derive(...base, v("reproduce", "fail", "3")).status, "refuted");
	assert.equal(derive(...base, v("reproduce", "pass", "3")).status, "verified");
	// Gaps and literature have nothing to rerun, so a stray reproduce verdict is ignored.
	const gap = applyVerifications([{ ...F, kind: "gap" }], [...base, v("reproduce", "inconclusive", "3")])[0];
	assert.equal(gap.status, "verified");
});

test("derivation: citation, adversarial, and proof must all pass; any failing refutes; reproduce is ignored", () => {
	const D = { ...F, kind: "derivation" as const };
	const st = (...vs: Verification[]) => applyVerifications([D], vs)[0].status;
	const base = [v("citation", "pass", "1"), v("adversarial", "pass", "2")];
	assert.equal(st(...base), "unverified", "no proof verdict yet");
	assert.equal(st(...base, v("proof", "inconclusive", "3")), "unverified");
	assert.equal(st(...base, v("proof", "pass", "3")), "verified");
	assert.equal(st(...base, v("proof", "fail", "3")), "refuted");
	assert.equal(st(v("citation", "pass", "1"), v("adversarial", "fail", "2"), v("proof", "pass", "3")), "refuted");
	assert.equal(st(...base, v("proof", "pass", "3"), v("reproduce", "fail", "4")), "verified", "derivations are not reproducible");
	assert.equal(derive(...base, v("proof", "fail", "3")).status, "verified", "a stray proof verdict on an insight is ignored");
});

test("verify_record: a proof verdict needs the verifier's own python_run", async () => {
	const t = ensureTopic("vpf", mkdtempSync(join(tmpdir(), "ar-")));
	const proof = { assumptions: [{ id: "A1", type: "regime" as const, statement: "n >= 100 and h >= 0.3." }], steps: "1. The gap is nonnegative on the box, by A1.\n2. Done, by step 1." };
	const f = appendFinding(t.ledger, { ...VALID, author: "a", kind: "derivation", claim: "The gap is nonnegative for n >= 100.", proof, status: "unverified" });
	let runs = 0;
	const tool = verifyTool(t, f.id, "ver-1", () => 0, [...BASE_CHECKS, "proof"], () => runs);
	const call = (p: object) => tool.execute("id", p as never, undefined, undefined, {} as never);
	await assert.rejects(() => call({ check: "proof", verdict: "pass", rationale: why("steps look right"), sources: [] }), /own python_run/);
	await assert.rejects(() => call({ check: "proof", verdict: "inconclusive", rationale: why("lemma unverified"), sources: [] }), /own python_run/);
	assert.equal(readVerifications(t.verifications).length, 0);
	runs = 1;
	await call({ check: "proof", verdict: "pass", rationale: why("searched the box edges"), sources: [] });
	assert.equal(readVerifications(t.verifications)[0].check, "proof");
});

const PROOF = {
	assumptions: [{ id: "A1", type: "regime" as const, statement: "n >= 100 and h >= 0.3." }],
	steps: "1. The gap expands to a square, by I1.\n2. The gap is nonnegative on the box, by A1.\n3. Done, by step 2.",
	check: "from archeck import *\nidentity('I1', '(x+1)**2', 'x**2+2*x+1', ['x'])\ndone()",
};
/** A fake sandbox that prints `stdout` and exits `exitCode`, recording each script and timeout it gets. */
const fakeRun = (stdout: string, exitCode = 0, seen: [string, number][] = []) => async (code: string, sec = 60) => {
	seen.push([code, sec]);
	return { exitCode, output: stdout, stdout, stderr: "", timedOut: false };
};
const derivationInput = (proof: object) => ({ kind: "derivation", title: "A derived bound", claim: "The gap is nonnegative for n at least 100.", evidence: VALID.evidence, sources: [PAPER], proof });

test("ledger_add runs a derivation's check script and rejects it unless it passes", async () => {
	const t = ensureTopic("vpc", mkdtempSync(join(tmpdir(), "ar-")));
	const add = (stdout: string, exitCode = 0, proof: object = PROOF) =>
		ledgerTools(t, "sub-1", undefined, { sandbox: sandboxBudget({ run: fakeRun(stdout, exitCode) }) }).add.execute("id", derivationInput(proof) as never, undefined, undefined, {} as never);
	const ok = "CHECK I1 identity PASS  (x+1)**2\nCHECK C1 search PASS  min_gap=0.2\nSUMMARY checks=2 failed=none";
	await assert.rejects(() => add("CHECK I1 identity FAIL  differs", 1), /proof.check exited 1; nothing recorded[\s\S]*CHECK I1 identity FAIL/);
	await assert.rejects(() => add("all good"), /printed no CHECK lines/);
	await assert.rejects(() => add("CHECK I1 identity FAIL  differs"), /printed FAIL for I1 but exited 0/);
	await assert.rejects(() => add("CHECK C1 search PASS  min_gap=0.2"), /no CHECK line for I1, cited in steps/);
	assert.equal(readFindings(t.ledger).length, 0);
	const r = await add(ok);
	assert.match(JSON.stringify(r), /Check script passed. Certified: I1. Evidence only: C1./);
	assert.deepEqual(readFindings(t.ledger)[0].proof, PROOF);
});

test("ledger_add: the check script shares the agent's sandbox budget and runs only on a valid record", async () => {
	const t = ensureTopic("vpb", mkdtempSync(join(tmpdir(), "ar-")));
	const seen: [string, number][] = [];
	const sandbox = sandboxBudget({ budgetSec: 100, run: fakeRun("CHECK I1 identity PASS  x", 0, seen) });
	const secs: number[] = [];
	const { add } = ledgerTools(t, "sub-1", undefined, { sandbox, onRun: (s) => secs.push(s) });
	const call = (p: object) => add.execute("id", p as never, undefined, undefined, {} as never);
	await assert.rejects(() => call({ ...derivationInput(PROOF), evidence: "short" }), /invalid finding: \/evidence/);
	assert.equal(seen.length, 0, "an invalid record never reaches the sandbox");
	await call(derivationInput(PROOF));
	assert.deepEqual(seen, [[PROOF.check, 100]], "capped at what is left of the budget");
	assert.equal(secs.length, 1);
	assert.ok(PROOF_CHECK_SEC > 100);
	// python_run on the same budget sees the same remaining time.
	assert.match(JSON.stringify(await makePythonTool({ sandbox }).execute("id", { code: "x" } as never, undefined, undefined, {} as never)), /time left 100s/);
	assert.equal(seen[1][1], 60);
	// Once the budget is used up, the script is stored unrun for the verifier.
	const spent = sandboxBudget({ budgetSec: 0 });
	const r = await ledgerTools(t, "sub-1", undefined, { sandbox: spent }).add.execute("id", derivationInput(PROOF) as never, undefined, undefined, {} as never);
	assert.match(JSON.stringify(r), /not run \(sandbox time used up\)/);
});

test("proof_run reruns the stored script verbatim; verify_record needs a proof_run call and a pass needs exit 0", async () => {
	const t = ensureTopic("vpr", mkdtempSync(join(tmpdir(), "ar-")));
	const f = appendFinding(t.ledger, { ...VALID, author: "a", kind: "derivation", claim: "The gap is nonnegative for n >= 100.", proof: PROOF, status: "unverified" });
	const codes: (number | null)[] = [];
	const seen: [string, number][] = [];
	let exitCode = 1;
	const sandbox = sandboxBudget({ run: async (code, sec) => fakeRun(exitCode ? "CHECK I1 identity FAIL  x" : "CHECK I1 identity PASS  x", exitCode, seen)(code, sec) });
	const run = proofRunTool(t, f.id, sandbox, (c) => codes.push(c));
	assert.deepEqual(json(run.parameters).properties, {}, "no arguments");
	const tool = verifyTool(t, f.id, "ver-1", () => 0, [...BASE_CHECKS, "proof"], () => 1, undefined, false, () => codes);
	const call = (p: object) => tool.execute("id", p as never, undefined, undefined, {} as never);
	const rec = (verdict: string) => call({ check: "proof", verdict, rationale: why("audited"), sources: [] });
	await assert.rejects(() => rec("inconclusive"), /needs a proof_run call/);
	assert.match(JSON.stringify(await run.execute("id", {} as never, undefined, undefined, {} as never)), /exit 1[\s\S]*Certified: none/);
	assert.deepEqual(seen, [[PROOF.check, PROOF_CHECK_SEC]], "the stored script, verbatim");
	await assert.rejects(() => rec("pass"), /proof pass needs a proof_run that exits 0/);
	exitCode = 0;
	await run.execute("id", {} as never, undefined, undefined, {} as never);
	await rec("pass");
	assert.deepEqual(codes, [1, 0]);
	assert.equal(readVerifications(t.verifications).length, 1);

	// A derivation recorded before check scripts were required can only be inconclusive or fail.
	const old = appendFinding(t.ledger, { ...VALID, author: "a", kind: "derivation", claim: "An older lemma about n >= 100.", proof: { assumptions: PROOF.assumptions, steps: PROOF.steps }, status: "unverified" });
	const oldCodes: (number | null)[] = [];
	assert.match(JSON.stringify(await proofRunTool(t, old.id, sandbox, (c) => oldCodes.push(c)).execute("id", {} as never, undefined, undefined, {} as never)), /no check script/);
	const oldTool = verifyTool(t, old.id, "ver-2", () => 0, [...BASE_CHECKS, "proof"], () => 1, undefined, false, () => oldCodes);
	await assert.rejects(() => oldTool.execute("id", { check: "proof", verdict: "pass", rationale: why("x"), sources: [] } as never, undefined, undefined, {} as never), /exits 0/);
	await oldTool.execute("id", { check: "proof", verdict: "inconclusive", rationale: why("no script"), sources: [] } as never, undefined, undefined, {} as never);
});

test("proof_run: a timed-out or refused run cannot back a pass but leaves inconclusive recordable", async () => {
	const t = ensureTopic("vpt", mkdtempSync(join(tmpdir(), "ar-")));
	const f = appendFinding(t.ledger, { ...VALID, author: "a", kind: "derivation", claim: "The gap is nonnegative for n >= 100.", proof: PROOF, status: "unverified" });
	const codes: (number | null)[] = [];
	const slow = sandboxBudget({ run: async () => ({ exitCode: null, output: "", stdout: "", stderr: "", timedOut: true }) });
	assert.match(JSON.stringify(await proofRunTool(t, f.id, slow, (c) => codes.push(c)).execute("id", {} as never, undefined, undefined, {} as never)), /timed out/);
	const spent = sandboxBudget({ budgetSec: 0 });
	assert.match(JSON.stringify(await proofRunTool(t, f.id, spent, (c) => codes.push(c)).execute("id", {} as never, undefined, undefined, {} as never)), /refused/);
	assert.deepEqual(codes, [null, null]);
	const tool = verifyTool(t, f.id, "ver-1", () => 0, [...BASE_CHECKS, "proof"], () => 1, undefined, false, () => codes);
	const rec = (verdict: string) => tool.execute("id", { check: "proof", verdict, rationale: why("x"), sources: [] } as never, undefined, undefined, {} as never);
	await assert.rejects(() => rec("pass"), /exits 0/);
	await rec("inconclusive");
});

test("focus: same target reuses its key and state; verify tasks scoped to the focus run's findings", () => {
	const t = ensureTopic("fx", mkdtempSync(join(tmpdir(), "ar-")));
	const a = resolveFocus(t, "hypothesis A");
	assert.equal(resolveFocus(t, "hypothesis A").key, a.key);
	assert.notEqual(resolveFocus(t, "hypothesis B").key, a.key);
	assert.equal(a.findingId, undefined);
	assert.equal(resolveFocus(t, "f-0123abcd").findingId, "f-0123abcd");
	const base = { ...VALID, author: "a", kind: "insight" as const, status: "unverified" as const };
	const ft = createTask(t.tasks, "C1 replicate", "d", { focus: a.key });
	const mine = appendFinding(t.ledger, { ...base, claim: "mine is the claim under test", taskId: ft.id });
	appendFinding(t.ledger, { ...base, claim: "breadth is the claim under test" });
	assert.equal(enqueueVerifyTasks(t, a.key), 1);
	const vt = listTasks(t.tasks).find((x) => x.type === "verify");
	assert.deepEqual([vt?.findingId, vt?.focus], [mine.id, a.key]);
	assert.equal(enqueueVerifyTasks(t), 1, "breadth still covers its own backlog");
});

test("verify_record: a reproduce pass or fail needs the verifier's own python_run attempt", async () => {
	const t = ensureTopic("vrp", mkdtempSync(join(tmpdir(), "ar-")));
	const f = appendFinding(t.ledger, { ...VALID, author: "a", kind: "insight", claim: "c is the claim under test", status: "unverified" });
	let runs = 0;
	const tool = verifyTool(t, f.id, "ver-1", () => 0, ["citation", "adversarial", "novelty", "reproduce"], () => runs);
	const call = (p: object) => tool.execute("id", p as never, undefined, undefined, {} as never);
	await assert.rejects(() => call({ check: "reproduce", verdict: "pass", rationale: why("relied on f-x"), sources: [] }), /own python_run/);
	await assert.rejects(() => call({ check: "reproduce", verdict: "inconclusive", rationale: why("did not try"), sources: [] }), /own python_run/);
	runs = 1;
	await call({ check: "reproduce", verdict: "inconclusive", rationale: why("tried; setup missing n"), sources: [] });
	await call({ check: "reproduce", verdict: "pass", rationale: why("reran"), sources: [] });
});

test("focus_verdict: refutes the target, records the narrowed claim with a verify task, once per focus", async () => {
	const t = ensureTopic("fv", mkdtempSync(join(tmpdir(), "ar-")));
	const base = { ...VALID, author: "a", kind: "insight" as const, status: "unverified" as const };
	const target = appendFinding(t.ledger, { ...base, claim: "big claim is the claim under test" });
	const focus = resolveFocus(t, target.id);
	writeFileSync(focus.state, "## Claim tree\nC1 reproduced\n## Verdict\nholds with limits");
	const tool = focusVerdictTool(t, focus);
	const call = (p: object) => tool.execute("id", p as never, undefined, undefined, {} as never);
	await assert.rejects(() => call({ outcome: "holds", summary: why("s"), sources: [PAPER] }), /No research task has finished/);
	updateTask(t.tasks, { ...createTask(t.tasks, "C1 test", "d", { focus: focus.key }), status: "done" });
	await assert.rejects(() => call({ outcome: "holds_with_limits", summary: why("s"), sources: [PAPER] }), /narrowedClaim/);
	await assert.rejects(() => call({ outcome: "holds_with_limits", summary: why("s"), narrowedTitle: "Narrowed test claim", narrowedClaim: "n is the claim under test", sources: [PAPER] }), /needs refutedBy/);
	const pending = appendFinding(t.ledger, { ...base, claim: "unsettled is the claim under test" });
	await assert.rejects(
		() => call({ outcome: "fails", summary: why("s"), sources: [PAPER], refutedBy: [pending.id, target.id] }),
		new RegExp(`not settled or unknown: ${pending.id}\\.`),
	);
	const refuter = appendFinding(t.ledger, { ...base, kind: "gap", claim: "C3 refuted is the claim under test" });
	for (const c of ["citation", "adversarial"] as const) appendVerification(t.verifications, { findingId: refuter.id, check: c, verdict: "pass", rationale: why(""), sources: [], by: "v" });
	await call({ outcome: "holds_with_limits", summary: why("C3 refuted"), narrowedTitle: "Narrowed test claim", narrowedClaim: "small claim is the claim under test", sources: [PAPER], refutedBy: [refuter.id] });
	await assert.rejects(() => call({ outcome: "holds", summary: why("s"), sources: [PAPER] }), /already recorded/);
	const fs = loadFindings(t);
	assert.equal(fs.find((f) => f.id === target.id)?.status, "refuted");
	const narrowed = fs.find((f) => f.claim === "small claim is the claim under test")!;
	assert.equal(narrowed.author, `focus-${focus.key}`);
	const vt = listTasks(t.tasks).find((x) => x.findingId === narrowed.id);
	assert.deepEqual([vt?.type, vt?.focus], ["verify", focus.key]);
	assert.equal(readVerifications(t.verifications).filter((v) => v.by === `focus-${focus.key}`).length, 1);
	// The recorded verdict is read from the ledger, so a fresh tool (a later run) refuses too.
	await assert.rejects(() => focusVerdictTool(t, focus).execute("id", { outcome: "holds", summary: why("s"), sources: [PAPER] } as never, undefined, undefined, {} as never), /already recorded/);
	// A free-text hypothesis becomes a finding so the verdict has somewhere to go.
	assert.equal(narrowed.kind, "insight", "inherits the target's kind");
	const ft = resolveFocus(t, "free-text hypothesis A");
	writeFileSync(ft.state, "## Verdict\nfails");
	updateTask(t.tasks, { ...createTask(t.tasks, "x", "d", { focus: ft.key }), status: "done" });
	await focusVerdictTool(t, ft).execute("id", { targetTitle: "Free-text hypothesis", outcome: "fails", summary: why("no"), sources: [PAPER], refutedBy: [refuter.id] } as never, undefined, undefined, {} as never);
	assert.equal(loadFindings(t).find((f) => f.claim === "free-text hypothesis A")?.status, "refuted");
});

test("focus_verdict: a refuted free-text target is not queued for breadth verification; a holding one is", async () => {
	const t = ensureTopic("fvb", mkdtempSync(join(tmpdir(), "ar-")));
	const refuter = appendFinding(t.ledger, { ...VALID, author: "a", kind: "gap", claim: "r is the claim under test", status: "unverified" });
	for (const c of ["citation", "adversarial"] as const) appendVerification(t.verifications, { findingId: refuter.id, check: c, verdict: "pass", rationale: why(""), sources: [], by: "v" });
	updateTask(t.tasks, { ...createTask(t.tasks, "Verify r", "d", { type: "verify", findingId: refuter.id }), status: "done" });
	const focus = resolveFocus(t, "free-text hypothesis A");
	writeFileSync(focus.state, "## Verdict\nfails");
	updateTask(t.tasks, { ...createTask(t.tasks, "x", "d", { focus: focus.key }), status: "done" });
	await focusVerdictTool(t, focus).execute("id", { targetTitle: "Free-text hypothesis", outcome: "fails", summary: why("no"), sources: [PAPER], refutedBy: [refuter.id] } as never, undefined, undefined, {} as never);
	assert.equal(enqueueVerifyTasks(t), 0);
	const target = loadFindings(t).find((f) => f.claim === "free-text hypothesis A");
	assert.deepEqual([target?.role, target?.status], ["focus-target", "refuted"]);
	// A holds verdict is only an adversarial pass, so breadth still runs the remaining checks.
	const held = resolveFocus(t, "held-text hypothesis B");
	writeFileSync(held.state, "## Verdict\nholds");
	updateTask(t.tasks, { ...createTask(t.tasks, "y", "d", { focus: held.key }), status: "done" });
	await focusVerdictTool(t, held).execute("id", { targetTitle: "Free-text hypothesis", outcome: "holds", summary: why("yes"), sources: [PAPER] } as never, undefined, undefined, {} as never);
	assert.equal(enqueueVerifyTasks(t), 1);
	const ht = loadFindings(t).find((f) => f.claim === "held-text hypothesis B");
	assert.deepEqual([ht?.role, ht?.status], ["focus-target", "unverified"]);
	assert.equal(listTasks(t.tasks).find((x) => x.findingId === ht?.id)?.type, "verify");
});

test("focus_verdict: a narrowed gap stays a gap; a narrowed derivation has no proof, so it is an insight", async () => {
	const proof = { assumptions: [{ id: "A1", type: "model" as const, statement: "Points follow a local Poisson process." }], steps: "1. The gap is nonnegative on the box, by A1.\n2. Done, by step 1." };
	for (const [kind, want] of [["gap", "gap"], ["derivation", "insight"]] as const) {
		const t = ensureTopic(`fg-${kind}`, mkdtempSync(join(tmpdir(), "ar-")));
		const base = { ...VALID, author: "a", status: "unverified" as const };
		const gap = appendFinding(t.ledger, { ...base, kind, claim: "no paper does X or Y", ...(kind === "derivation" ? { proof } : {}) });
		const refuter = appendFinding(t.ledger, { ...base, kind: "literature", claim: "paper P does X is the claim under test" });
		for (const c of ["citation", "adversarial"] as const) appendVerification(t.verifications, { findingId: refuter.id, check: c, verdict: "pass", rationale: why(""), sources: [], by: "v" });
		const focus = resolveFocus(t, gap.id);
		writeFileSync(focus.state, "## Verdict\nholds with limits");
		updateTask(t.tasks, { ...createTask(t.tasks, "prior work", "d", { focus: focus.key }), status: "done" });
		await focusVerdictTool(t, focus).execute(
			"id",
			{ outcome: "holds_with_limits", summary: why("X is done by P"), narrowedTitle: "Narrowed test claim", narrowedClaim: "no paper does Y is the claim under test", sources: [PAPER], refutedBy: [refuter.id] } as never,
			undefined,
			undefined,
			{} as never,
		);
		assert.equal(loadFindings(t).find((f) => f.claim === "no paper does Y is the claim under test")?.kind, want, kind);
	}
});

test("scope: untested items need an allowed reason tag", () => {
	const state = `## Claim tree
- C1 mechanism: reproduced (f-1)
- C2 kernel normalization: out of scope [needs-full-text]
- C3 drift under accumulate: out of scope (future work)
## Verdict
holds
## Open questions
- Run at LLM scale [needs-real-llm]
- Accumulate drift law (left for later)
## Epoch log
- E1: out of scope note in the log is ignored`;
	assert.deepEqual(scopeProblems(state), ["- C3 drift under accumulate: out of scope (future work)", "- Accumulate drift law (left for later)"]);
	assert.deepEqual(scopeProblems("## Claim tree\n- C1 reproduced\n## Verdict\nholds"), []);
});

test("focus_verdict: refuses without a saved verdict, or with untagged untested items", async () => {
	const t = ensureTopic("fs", mkdtempSync(join(tmpdir(), "ar-")));
	const focus = resolveFocus(t, "free-text hypothesis A");
	updateTask(t.tasks, { ...createTask(t.tasks, "x", "d", { focus: focus.key }), status: "done" });
	const call = () =>
		focusVerdictTool(t, focus).execute("id", { targetTitle: "Free-text hypothesis", outcome: "holds", summary: why("s"), sources: [PAPER] } as never, undefined, undefined, {} as never);
	await assert.rejects(call, /before calling focus_verdict/);
	writeFileSync(focus.state, "## Claim tree\n- C1 out of scope (future work)\n## Verdict\nholds");
	await assert.rejects(call, /left untested without an allowed reason[\s\S]*C1 out of scope \(future work\)/);
	writeFileSync(focus.state, "## Claim tree\n- C1 out of scope [needs-gpu]\n## Verdict\nholds");
	await call();
});

test("python_run: per-agent sandbox budget clamps timeouts and refuses once used up", async () => {
	const timeouts: number[] = [];
	let clock = 0;
	const realNow = Date.now;
	Date.now = () => clock;
	try {
		const run = async (_code: string, sec = 60) => {
			timeouts.push(sec);
			clock += sec * 1000; // each run uses its full timeout
			return { exitCode: 0, output: "ok", stdout: "ok", stderr: "", timedOut: false };
		};
		const runs: number[] = [];
		const tool = makePythonTool({ maxSec: 900, budgetSec: 1000, onRun: (s) => runs.push(s), run });
		const call = async (p: object) => (await tool.execute("id", p as never, undefined, undefined, {} as never)).content[0];
		assert.match(JSON.stringify(await call({ code: "x", timeout_sec: 900 })), /time left 100s/);
		await call({ code: "x", timeout_sec: 900 });
		assert.deepEqual(timeouts, [900, 100], "second call clamped to the remaining budget");
		assert.match(JSON.stringify(await call({ code: "x" })), /refused/);
		assert.deepEqual(runs, [900, 100], "refused calls are not counted as runs");
	} finally {
		Date.now = realNow;
	}
});

test("python_run: concurrent calls reserve budget before awaiting", async () => {
	const timeouts: number[] = [];
	const run = async (_code: string, sec = 60) => {
		timeouts.push(sec);
		await new Promise((r) => setImmediate(r));
		return { exitCode: 0, output: "ok", stdout: "ok", stderr: "", timedOut: false };
	};
	const tool = makePythonTool({ maxSec: 900, budgetSec: 100, run });
	assert.equal(tool.executionMode, "sequential");
	const call = () => tool.execute("id", { code: "x", timeout_sec: 80 } as never, undefined, undefined, {} as never);
	await Promise.all([call(), call()]);
	assert.equal(timeouts[0], 80);
	assert.ok(timeouts[1] <= 20, `second call got ${timeouts[1]}s`);
	assert.ok(timeouts[0] + timeouts[1] <= 100);
});

test("focus_verdict: refuses while a cited finding is unverified but checkable, and queues its re-verification", async () => {
	const t = ensureTopic("fu", mkdtempSync(join(tmpdir(), "ar-")));
	const focus = resolveFocus(t, "free-text hypothesis A");
	updateTask(t.tasks, { ...createTask(t.tasks, "x", "d", { focus: focus.key }), status: "done" });
	const f = appendFinding(t.ledger, { ...VALID, author: "a", kind: "insight", claim: "c is the claim under test", status: "unverified" });
	writeFileSync(focus.state, `## Claim tree\n- C1 holds (${f.id})\n## Verdict\nholds`);
	const call = () =>
		focusVerdictTool(t, focus).execute("id", { targetTitle: "Free-text hypothesis", outcome: "holds", summary: why("s"), sources: [PAPER] } as never, undefined, undefined, {} as never);
	await assert.rejects(call, new RegExp(`cites unverified findings: ${f.id} \\(re-verification queued`));
	assert.ok(listTasks(t.tasks).some((x) => x.type === "verify" && x.findingId === f.id && x.focus === focus.key));
	for (const check of ["citation", "adversarial"] as const) appendVerification(t.verifications, { findingId: f.id, check, verdict: "pass", rationale: why("r"), sources: [], by: "ver" });
	await call();
});

test("verify_record: a citation verdict needs one of the finding's sources fetched", async () => {
	const t = ensureTopic("vcf", mkdtempSync(join(tmpdir(), "ar-")));
	const f = appendFinding(t.ledger, { ...VALID, author: "a", kind: "insight", claim: "c is the claim under test", sources: ["f-0123abcd", PAPER], status: "unverified" });
	const fetched = new Set<string>();
	const get = trackFetches(ledgerTools(t, "ver-1").get, fetched);
	const tool = verifyTool(t, f.id, "ver-1", () => 0, BASE_CHECKS, () => 0, () => fetched);
	const call = (p: object) => tool.execute("id", p as never, undefined, undefined, {} as never);
	await assert.rejects(() => call({ check: "citation", verdict: "inconclusive", rationale: why("did not fetch"), sources: [] }), /open the cited sources/);
	await get.execute("id", { ids: ["f-0123abcd"] } as never, undefined, undefined, {} as never);
	await call({ check: "citation", verdict: "pass", rationale: why("checked"), sources: [] });
});

test("verify_record: an adversarial verdict on a computational finding needs the verifier's own python_run", async () => {
	const t = ensureTopic("vadv", mkdtempSync(join(tmpdir(), "ar-")));
	const f = appendFinding(t.ledger, { ...VALID, author: "a", kind: "insight", claim: "c is the claim under test", status: "unverified" });
	let runs = 0;
	const tool = verifyTool(t, f.id, "ver-1", () => 0, BASE_CHECKS, () => runs, undefined, true);
	const call = (p: object) => tool.execute("id", p as never, undefined, undefined, {} as never);
	await assert.rejects(() => call({ check: "adversarial", verdict: "inconclusive", rationale: why("ran nothing"), sources: [] }), /own python_run refutation/);
	runs = 1;
	await call({ check: "adversarial", verdict: "pass", rationale: why("stress case held"), sources: [] });
	// Without the flag (gap/literature findings, or no sandbox) a search-only verdict is allowed.
	const off = verifyTool(t, f.id, "ver-2", () => 0, BASE_CHECKS, () => 0);
	await off.execute("id", { check: "adversarial", verdict: "pass", rationale: why("r"), sources: [] } as never, undefined, undefined, {} as never);
});
