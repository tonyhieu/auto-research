import { test } from "node:test";
import assert from "node:assert/strict";
import { PAPER, VALID, why } from "./records.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendFinding, appendVerification, createTask, loadFindings, updateTask } from "../src/ledger.ts";
import { ensureTopic, type TopicPaths } from "../src/topic.ts";
import { focusVerdictTool } from "../src/tools.ts";
import { hardenDir, parseGates, resolveFocus } from "../src/focus.ts";
import { parseArxiv, parseCrossref } from "../src/lit.ts";
import { actionOfStart } from "../src/portfolio.ts";
import { hardenOrchestratorSystem } from "../src/prompts.ts";
import { noveltyBy, runNoveltyFanout, type FanoutOptions } from "../src/novelty.ts";
import type { AgentSpec } from "../src/agent.ts";

/** Text of a tool result. */
const out = (r: { content: object[] }) => r.content.map((c) => ("text" in c ? String(c.text) : "")).join("");
const settled = (t: TopicPaths, claim: string) => {
	const f = appendFinding(t.ledger, { ...VALID, author: "a", kind: "insight", claim, status: "unverified" });
	for (const c of ["citation", "adversarial"] as const) appendVerification(t.verifications, { findingId: f.id, check: c, verdict: "pass", rationale: why(""), sources: [], by: "v" });
	return f.id;
};
/** The fan-out's verdict on the target, as runNoveltyFanout's judge records it. */
const novelty = (t: TopicPaths, target: string, key: string, verdict: "pass" | "fail" | "inconclusive" = "pass") =>
	appendVerification(t.verifications, { findingId: target, check: "novelty", verdict, rationale: why("full text"), sources: [], by: noveltyBy(key) });
const gatesText = (ids: string[], g2 = `passed (${ids[1]})`) => `## Gates
- G1 generalize: passed (${ids[0]})
- G2 alternative: ${g2}
- G3 leakage: passed (${ids[2]})
- G4 prior-work: passed (${ids[3]})
- G5 mechanism: passed (${ids[4]})
- G6 artifact: passed (${ids[5]})`;

test("gates: every gate needs passed/failed with a finding, or a scope tag", () => {
	const ids = ["f-00000001", "f-00000002", "f-00000003", "f-00000004", "f-00000005", "f-00000006"];
	assert.deepEqual(parseGates(gatesText(ids)).problems, []);
	assert.equal(parseGates(gatesText(ids)).gates.length, 6);
	const deferred = parseGates(gatesText(ids, "untestable here [needs-human]")).gates.find((g) => g.id === "G2");
	assert.deepEqual([deferred?.status, deferred?.findings], ["deferred", []]);
	const { problems } = parseGates(gatesText(ids, "open").replace(/- G5.*\n/, ""));
	assert.equal(problems.length, 2);
	assert.match(problems[0], /^G2 alternative: needs/);
	assert.match(problems[1], /^G5 mechanism: missing/);
	assert.match(parseGates(gatesText(ids, "passed (no id)")).problems[0], /G2/, "passed needs a finding id");
	assert.equal(parseGates("## Verdict\nholds").problems.length, 6, "no gates section");
});

test("harden focus: keyed apart from a focus run on the same finding", () => {
	const t = ensureTopic("hk", mkdtempSync(join(tmpdir(), "ar-")));
	const f = resolveFocus(t, "f-0123abcd");
	const h = resolveFocus(t, "f-0123abcd", "harden");
	assert.notEqual(h.key, f.key);
	assert.match(h.key, /^fx-/);
	assert.equal(h.mode, "harden");
	assert.equal(resolveFocus(t, "f-0123abcd", "harden").key, h.key, "reruns continue the same key");
	assert.equal(resolveFocus(t, "f-0123abcd").key, f.key);
	assert.match(hardenOrchestratorSystem(t, h), new RegExp(`HARDEN mode[\\s\\S]*G6 artifact[\\s\\S]*harden/${h.key}/repro.py`));
});

test("harden verdict: needs well-formed gates and a clean repro.py; readiness is derived", async () => {
	const t = ensureTopic("hv", mkdtempSync(join(tmpdir(), "ar-")));
	const target = settled(t, "law L is the claim under test");
	const ids = ["G1", "G2", "G3", "G4", "G5", "G6"].map((g) => settled(t, `${g} result is the claim under test`));
	const h = resolveFocus(t, target, "harden");
	updateTask(t.tasks, { ...createTask(t.tasks, "G1 stress", "d", { focus: h.key }), status: "done" });
	let exit = 1;
	const runs: string[] = [];
	const tool = focusVerdictTool(t, h, async (code) => (runs.push(code), { exitCode: exit, output: `out ${exit}`, stdout: `out ${exit}`, stderr: "", timedOut: false }));
	const call = (p: object) => tool.execute("id", p as never, undefined, undefined, {} as never);
	const holds = { outcome: "holds", summary: why("all gates passed"), sources: [PAPER] };
	const dir = join(t.dir, hardenDir(h.key));

	writeFileSync(h.state, `${gatesText(ids, "open")}\n## Verdict\nholds`);
	await assert.rejects(() => call(holds), /Every gate needs a line[\s\S]*G2 alternative/);
	writeFileSync(h.state, `${gatesText(ids)}\n## Verdict\nholds`);
	await assert.rejects(() => call(holds), /full-text prior-work check has not recorded/);
	novelty(t, target, h.key, "inconclusive");
	await assert.rejects(() => call(holds), /G4 can be passed only if[\s\S]*recorded inconclusive/);
	novelty(t, target, h.key);
	await assert.rejects(() => call(holds), /No artifact at harden\/fx-/);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "repro.py"), "print('numbers')");
	await assert.rejects(() => call(holds), /repro.py exited 1[\s\S]*out 1/);
	assert.equal(readFileSync(join(dir, "repro.out"), "utf8"), "out 1", "output kept for debugging");
	assert.ok(!existsSync(join(dir, "gates.json")), "nothing recorded on failure");
	exit = 0;
	assert.match(out(await call(holds)), /Paper-ready: yes/);
	assert.equal(runs.at(-1), "print('numbers')");
	const rec = JSON.parse(readFileSync(join(dir, "gates.json"), "utf8"));
	assert.deepEqual([rec.outcome, rec.ready, rec.claimId, rec.gates.length], ["holds", true, target, 6]);
	assert.equal(loadFindings(t).find((f) => f.id === target)?.status, "verified", "holds keeps the target");
});

test("harden verdict: a narrowed claim with a deferred gate is recorded but not ready", async () => {
	const t = ensureTopic("hn", mkdtempSync(join(tmpdir(), "ar-")));
	const target = settled(t, "law L is the claim under test");
	const ids = ["G1", "G2", "G3", "G4", "G5", "G6"].map((g) => settled(t, `${g} result is the claim under test`));
	const h = resolveFocus(t, target, "harden");
	updateTask(t.tasks, { ...createTask(t.tasks, "G2 stress", "d", { focus: h.key }), status: "done" });
	mkdirSync(join(t.dir, hardenDir(h.key)), { recursive: true });
	writeFileSync(join(t.dir, hardenDir(h.key), "repro.py"), "print(1)");
	novelty(t, target, h.key);
	writeFileSync(h.state, `${gatesText(ids).replace(/- G5.*/, "- G5 mechanism: no derivation found [needs-human]")}\n## Verdict\nholds with limits`);
	const tool = focusVerdictTool(t, h, async () => ({ exitCode: 0, output: "1", stdout: "1", stderr: "", timedOut: false }));
	const p = { outcome: "holds_with_limits", summary: why("attack B beats it"), narrowedTitle: "Narrowed law", narrowedClaim: "law L holds for attack A is the claim under test", sources: [PAPER], refutedBy: [ids[1]] };
	const r = await tool.execute("id", p as never, undefined, undefined, {} as never);
	assert.match(out(r), /Paper-ready: no \(G5 deferred\)/);
	const rec = JSON.parse(readFileSync(join(t.dir, hardenDir(h.key), "gates.json"), "utf8"));
	const narrowed = loadFindings(t).find((f) => f.claim.startsWith("law L holds for attack A"));
	assert.deepEqual([rec.ready, rec.claimId], [false, narrowed?.id]);
});

test("lit: arXiv and Crossref responses parse to S2-resolvable ids", () => {
	const xml = `<feed><entry><id>http://arxiv.org/abs/2505.01524v2</id><published>2025-05-02T00:00:00Z</published>
<title>The DCR Delusion:
  Measuring Risk</title><summary>Synthetic data &amp; privacy.</summary></entry></feed>`;
	assert.deepEqual(parseArxiv(xml), [{ id: "arXiv:2505.01524", title: "The DCR Delusion: Measuring Risk", year: 2025, venue: "arXiv", abstract: "Synthetic data & privacy." }]);
	const cr = { message: { items: [{ DOI: "10.1007/3-540-47804-3_8", title: ["Microdata Protection through Noise Addition"], issued: { "date-parts": [[2002]] }, "container-title": ["LNCS"], abstract: "<jats:p>Noise.</jats:p>" }] } };
	assert.deepEqual(parseCrossref(cr), [{ id: "DOI:10.1007/3-540-47804-3_8", title: "Microdata Protection through Noise Addition", year: 2002, venue: "LNCS", abstract: "Noise." }]);
});

test("driver reconcile: a harden run counts as focus on its finding, not breadth", () => {
	const s = { event: "start" as const, runId: "r-1", ts: "t", mode: "harden" as const, target: "f-0123abcd", windows: 2 };
	assert.deepEqual(actionOfStart(s), { kind: "focus", findingId: "f-0123abcd", windows: 2 });
});

test("novelty fan-out: scout plans, readers read full texts, judge records the target's novelty verdict", async () => {
	const t = ensureTopic("nf", mkdtempSync(join(tmpdir(), "ar-")));
	const target = settled(t, "law L is the claim under test");
	const h = resolveFocus(t, target, "harden");
	const specs: AgentSpec[] = [];
	const call = (spec: AgentSpec, name: string, p: object) => spec.tools.find((x) => x.name === name)!.execute("id", p as never, undefined, undefined, {} as never);
	const run: FanoutOptions["run"] = async (spec) => {
		specs.push(spec);
		if (spec.name === "novelty-scout") {
			await assert.rejects(() => call(spec, "novelty_plan", { ingredients: ["x"], groups: [{ name: "abc", focus: "f", papers: ["not-an-id"] }] }), /Not arXiv ids/);
			await call(spec, "novelty_plan", { ingredients: ["copy factor", "ratio"], groups: [{ name: "group-a", focus: "copies", papers: ["arXiv:2004.05675v2", "2302.12580"] }, { name: "sdc", focus: "offline lit", papers: [] }] });
		} else if (spec.name === "novelty-judge") {
			await assert.rejects(() => call(spec, "novelty_record", { verdict: "pass", rationale: why("only two papers"), sources: ["arXiv:2004.05675"] }), /at least 5/);
			await call(spec, "novelty_record", { verdict: "pass", rationale: why("partials only"), sources: ["a", "b", "c", "d", "e"].map((c) => `arXiv:2004.0567${c.charCodeAt(0) - 97}`) });
			await assert.rejects(() => call(spec, "novelty_record", { verdict: "fail", rationale: why("again"), sources: [] }), /already recorded/);
		}
		return { text: "", tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, toolCalls: 0 };
	};
	const fetched: string[] = [];
	const getText = (id: string) => {
		fetched.push(id);
		if (id === "2302.12580") throw new Error("404");
		return `/cache/${id}.txt`;
	};
	const n = await runNoveltyFanout({ topic: t, focus: h, target: loadFindings(t).find((f) => f.id === target)!, run, common: {} as FanoutOptions["common"], log: () => {}, getText });
	assert.equal(n, 4, "scout, two readers, judge");
	assert.deepEqual(fetched, ["2004.05675", "2302.12580"], "version suffix stripped; each paper fetched once");
	const reader = specs.find((s) => s.name === "novelty-group-a")!;
	assert.match(reader.prompt, /arXiv:2004\.05675: \/cache\/2004\.05675\.txt[\s\S]*arXiv:2302\.12580: \(download failed/);
	assert.match(reader.prompt, /I1: copy factor[\s\S]*I2: ratio/);
	assert.equal(reader.cwd, join(t.dir, hardenDir(h.key), "novelty", "group-a"));
	assert.ok(specs.some((s) => s.name === "novelty-sdc"));
	const v = loadFindings(t).find((f) => f.id === target);
	assert.equal(v?.novelty, "novel", "the full-text verdict is the target's latest novelty check");
});
