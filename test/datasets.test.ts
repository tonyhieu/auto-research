import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { validateBrief } from "../src/brief.ts";
import { validateSelect } from "../src/analyst.ts";
import { runController } from "../src/controller.ts";
import { type Dataset, dataSection, hashEntry, hashProblems, loadRegistry, mountArgs, parseDatasetsFlag, registrySummary } from "../src/datasets.ts";
import { type Decider, runPortfolio, type Runner } from "../src/driver.ts";
import { DEFAULT_CONFIG, type SelectDecision } from "../src/portfolio.ts";
import { orchestratorSystem } from "../src/prompts.ts";
import { nextQueuedBrief } from "../src/queue.ts";
import { ensureDatasets } from "../src/sandbox.ts";
import { makePythonTool } from "../src/tools.ts";
import { ensureTopic, setTopicDatasets, slugify, topicDatasets } from "../src/topic.ts";
import type { UsageProbe } from "../src/usage.ts";

const reg = loadRegistry();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const body =
	"## Question\nDoes error-cluster weighting beat class rebalancing on rare-class F1?\n\n## Prior work\nJTT upweights a proxy model's mistakes; CReST rebalances self-training; class-balanced loss reweights by inverse frequency. We ask how these compose and where novelty remains.\n\n## Method\nSimulate a logistic student and generator in the sandbox; compare arms over several generations.";

function fakeRegistry(entries: Record<string, Partial<Dataset>>): string {
	const dir = mkdtempSync(join(tmpdir(), "ar-reg-"));
	for (const [name, d] of Object.entries(entries)) {
		mkdirSync(join(dir, name));
		const full = { name, files: { [`${name}.npz`]: "" }, description: "d.", source: "s", license: "l", citation: "c", ...d };
		writeFileSync(join(dir, name, "dataset.json"), JSON.stringify(full));
	}
	return dir;
}

test("registry: the five datasets load with every field and locked hashes", () => {
	assert.deepEqual([...reg.keys()], ["20ng", "calhousing", "covtype", "fmnist", "magic"]);
	for (const d of reg.values()) {
		for (const f of ["description", "source", "license", "citation"] as const) assert.ok(d[f], `${d.name}.${f}`);
		for (const [p, h] of Object.entries(d.files)) assert.match(h, /^[0-9a-f]{64}$/, `${d.name} ${p} locked`);
		assert.ok(existsSync(join(import.meta.dirname, "..", "datasets", d.name, "prep.py")), `${d.name} has prep.py`);
	}
	assert.deepEqual(Object.keys(reg.get("20ng")!.files), ["20ng.npz", "sklearn/"]);
});

test("registry: rejects a shared output name, a missing field, or a name/dir mismatch", () => {
	assert.throws(() => loadRegistry(fakeRegistry({ a: { files: { "x.npz": "" } }, b: { files: { "x.npz": "" } } })), /output x.npz is in both a and b/);
	assert.throws(() => loadRegistry(fakeRegistry({ a: { files: { "sk/": "" } }, b: { files: { sk: "" } } })), /output sk is in both/);
	assert.throws(() => loadRegistry(fakeRegistry({ a: { license: "" } })), /a\/dataset.json: missing license/);
	assert.throws(() => loadRegistry(fakeRegistry({ a: { name: "b" } })), /does not match its directory/);
	assert.deepEqual([...loadRegistry(join(tmpdir(), "no-such-registry")).keys()], []);
});

test("-d parsing: none clears, unknown names fail, duplicates collapse; setTopicDatasets replaces", () => {
	assert.deepEqual(parseDatasetsFlag("none", reg), []);
	assert.deepEqual(parseDatasetsFlag(" covtype, magic ,covtype", reg), ["covtype", "magic"]);
	assert.throws(() => parseDatasetsFlag("covtype,imagenet", reg), /unknown dataset\(s\) imagenet; known: 20ng, calhousing/);
	assert.throws(() => parseDatasetsFlag(" , ", reg), /-d needs dataset names/);

	const t = ensureTopic("ds topic", mkdtempSync(join(tmpdir(), "ar-ds-")));
	assert.deepEqual(topicDatasets(t), [], "missing field means none");
	setTopicDatasets(t, ["20ng", "covtype"]);
	setTopicDatasets(t, ["magic"]);
	const meta = JSON.parse(readFileSync(t.meta, "utf8"));
	assert.deepEqual(meta.datasets, ["magic"], "replaced, not merged");
	assert.equal(meta.title, "ds topic", "other fields kept");
});

test("mountArgs: one read-only -v per files entry, directories included, at the same /data path", () => {
	assert.deepEqual(mountArgs([], reg, "/repo/data"), []);
	assert.deepEqual(mountArgs(["20ng", "magic"], reg, "/repo/data"), [
		"-v", "/repo/data/20ng/20ng.npz:/data/20ng.npz:ro",
		"-v", "/repo/data/20ng/sklearn:/data/sklearn:ro",
		"-v", "/repo/data/magic/magic.npz:/data/magic.npz:ro",
	]);
	assert.throws(() => mountArgs(["nope"], reg), /unknown dataset/);
});

test("hashing: files by bytes, directories file by file in sorted order; unlisted files are problems", () => {
	const dir = mkdtempSync(join(tmpdir(), "ar-hash-"));
	mkdirSync(join(dir, "sk", "sub"), { recursive: true });
	writeFileSync(join(dir, "a.npz"), "A");
	writeFileSync(join(dir, "sk", "z"), "Z");
	writeFileSync(join(dir, "sk", "sub", "b"), "B");
	assert.equal(hashEntry(dir, "a.npz"), sha("A"));
	assert.equal(hashEntry(dir, "sk/"), sha(`${sha("B")}  sub/b\n${sha("Z")}  z\n`));
	const files = { "a.npz": sha("A"), "sk/": hashEntry(dir, "sk/") };
	assert.deepEqual(hashProblems(dir, files), []);
	writeFileSync(join(dir, "stray"), "x");
	assert.deepEqual(hashProblems(dir, { ...files, "a.npz": sha("other"), "c.npz": "" }), [
		`a.npz: sha256 ${sha("A")}, expected ${sha("other")}`,
		"c.npz: missing",
		"stray: not listed in files",
	]);
});

test("ensureDatasets builds only missing datasets and returns the build error", () => {
	const built: string[] = [];
	const r = new Map([...reg].map(([n, d]) => [n, { ...d, files: { [`never-built-${n}`]: "" } }]));
	assert.equal(ensureDatasets(["magic", "covtype"], r, (d) => (built.push(d.name), "")), undefined);
	assert.deepEqual(built, ["magic", "covtype"]);
	const err = ensureDatasets(["magic"], r, () => {
		throw new Error("checksum mismatch");
	});
	assert.equal(err, "dataset magic failed to build: checksum mismatch");
	assert.equal(ensureDatasets(["nope"], r), "unknown dataset nope");
});

test("prompt section: none, one, or several datasets; it closes with the no-new-data rule", () => {
	assert.match(dataSection([], reg), /^# Sandbox data\nNo datasets are mounted; use simulation only\./);
	const one = dataSection(["covtype"], reg);
	assert.ok(one.includes(reg.get("covtype")!.description) && !one.includes("20ng.npz"));
	assert.match(one, /overrides it/);
	assert.match(one, /Only these files exist under \/data; there is no way to add data from inside a run\.$/);
	const several = dataSection(["covtype", "magic", "fmnist"], reg);
	for (const n of ["covtype", "magic", "fmnist"]) assert.ok(several.includes(reg.get(n)!.description));

	const t = ensureTopic("prompt ds", mkdtempSync(join(tmpdir(), "ar-ds-")));
	writeFileSync(t.brief, "Use /data/20ng.npz and /data/covtype.npz.\n");
	setTopicDatasets(t, ["magic"]);
	const sys = orchestratorSystem(t);
	assert.ok(sys.indexOf("# Sandbox data") > sys.indexOf("</brief>"), "right after the brief");
	assert.ok(sys.includes("/data/magic.npz") && !sys.includes("`/data/covtype.npz` holds"));
});

test("analyst prompt list: one line per registry entry with the first sentence", () => {
	const lines = registrySummary(reg).split("\n");
	assert.equal(lines.length, 5);
	assert.match(lines[2], /^- covtype: `\/data\/covtype.npz` holds UCI Covertype .*`class_names`\.$/);
});

test("queue: a Datasets: line is parsed and stripped; none or no line means none", () => {
	const dir = mkdtempSync(join(tmpdir(), "ar-queue-"));
	writeFileSync(join(dir, "a.md"), `# Lead\n\nDatasets: covtype,  magic\n\n${body}`);
	const q = nextQueuedBrief(dir)!;
	assert.deepEqual(q.datasets, ["covtype", "magic"]);
	assert.ok(!q.brief.includes("Datasets:") && q.brief.includes("## Method"));
	writeFileSync(join(dir, "a.md"), `# Lead\nDatasets: none\n${body}`);
	assert.deepEqual(nextQueuedBrief(dir)!.datasets, []);
	writeFileSync(join(dir, "a.md"), `# Lead\n${body}`);
	assert.deepEqual(nextQueuedBrief(dir)!.datasets, []);
});

test("analyst datasets: validated against the registry and carried on the decision", () => {
	const v = validateBrief("Noise-robust rebalancing", body, [], ["covtype", "covtype"]);
	assert.ok(v.ok && v.datasets.length === 1 && v.datasets[0] === "covtype");
	assert.ok(validateBrief("Noise-robust rebalancing", body, []).ok, "missing means none");
	const bad = validateBrief("Noise-robust rebalancing", body, [], ["imagenet"]);
	assert.ok(!bad.ok && /unknown dataset\(s\) imagenet/.test(bad.error));
	assert.equal(validateBrief("Noise-robust rebalancing", body, [], "covtype").ok, false);
	const nt = validateSelect({ decision: { kind: "new-topic", title: "Error-cluster weighting", area: "default", brief: body, datasets: ["magic"] } }, { existing: [], cfg: DEFAULT_CONFIG });
	assert.ok(nt.ok && (nt.decision as Extract<SelectDecision, { kind: "new-topic" }>).datasets?.[0] === "magic");
});

test("runPortfolio: seedTopic writes the datasets; a queued brief with an unknown name is rejected", async () => {
	const root = mkdtempSync(join(tmpdir(), "ar-portfolio-"));
	const topicsRoot = mkdtempSync(join(tmpdir(), "ar-topics-"));
	const queueDir = mkdtempSync(join(tmpdir(), "ar-queue-"));
	writeFileSync(join(queueDir, "a.md"), `# Bad Data Topic\nDatasets: imagenet\n${body}`);
	writeFileSync(join(queueDir, "b.md"), `# Queued Data Topic\nDatasets: covtype\n${body}`);
	const decisions: { decision: SelectDecision; rationale: string }[] = [
		{ decision: { kind: "new-topic", title: "Analyst Data Topic", area: "default", brief: body, datasets: ["magic", "fmnist"] }, rationale: "new" },
		{ decision: { kind: "stop", reason: "done" }, rationale: "stop" },
	];
	let i = 0;
	const decide: Decider = async () => ({ action: { kind: "breadth", windows: 1 }, rationale: "n/a" });
	const runner: Runner = {
		research: async (args) => {
			const t = ensureTopic(args[1], topicsRoot);
			writeFileSync(t.runs, JSON.stringify({ event: "end", runId: "r", ts: new Date().toISOString(), exitCode: 0, reason: "complete", findings: 0 }) + "\n");
			return 0;
		},
		preprint: async () => 0,
	};
	await runPortfolio({ root, runner, topicsRoot, queueDir, cfg: { ...DEFAULT_CONFIG, maxCycles: 6 }, select: async () => decisions[i++], decide, sleep: async () => {}, log: () => {} });
	assert.ok(existsSync(join(queueDir, "rejected", "a.md")));
	assert.match(readFileSync(join(queueDir, "rejected", "a.md.reason.txt"), "utf8"), /unknown dataset\(s\) imagenet/);
	assert.deepEqual(topicDatasets(ensureTopic("Queued Data Topic", topicsRoot)), ["covtype"]);
	assert.deepEqual(topicDatasets(ensureTopic("Analyst Data Topic", topicsRoot)), ["magic", "fmnist"]);
	assert.ok(!existsSync(join(topicsRoot, slugify("Bad Data Topic"))));
});

test("controller: builds opted-in datasets at start, stops on a build error, and mounts them in python_run", async () => {
	const topic = ensureTopic("ctl ds", mkdtempSync(join(tmpdir(), "ar-ctl-")));
	setTopicDatasets(topic, ["covtype"]);
	const logs: string[] = [];
	const asked: string[][] = [];
	const res = await runController({
		topic,
		models: {} as ModelRuntime,
		usage: { read: async () => undefined, lastError: "x" } as unknown as UsageProbe,
		windows: 1,
		concurrency: 1,
		log: (l) => logs.push(l),
		run: async () => assert.fail("no agent should run"),
		sandboxCheck: () => undefined,
		datasetsCheck: (names) => (asked.push(names), "dataset covtype failed to build: boom"),
	});
	assert.deepEqual(asked, [["covtype"]]);
	assert.equal(res.agentsRun, 0);
	assert.ok(logs.some((l) => l === "error: dataset covtype failed to build: boom"));

	const seen: unknown[] = [];
	const tool = makePythonTool({ datasets: ["covtype"], run: async (_c, _t, o) => (seen.push(o), { exitCode: 0, output: "ok", stdout: "ok", stderr: "", timedOut: false }) });
	await tool.execute("id", { code: "print(1)" } as never, undefined, undefined, {} as never);
	assert.deepEqual(seen, [{ datasets: ["covtype"] }]);
});
