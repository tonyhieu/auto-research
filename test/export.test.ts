import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VALID } from "./records.ts";
import { loadRegistry } from "../src/datasets.ts";
import {
	baseImage,
	type ExportDocker,
	exportBundle,
	findHardenTopic,
	type GatesRecord,
	licenseText,
	readme,
	reproDatasets,
	rewritePaths,
	stableLines,
	stripIds,
	tarGz,
} from "../src/export.ts";
import { GATES, hardenDir } from "../src/focus.ts";
import { appendFinding } from "../src/ledger.ts";
import { ensureTopic, REPO_ROOT, setTopicDatasets } from "../src/topic.ts";

const reg = loadRegistry();
const gates = (status: "passed" | "failed" = "passed") => GATES.map((name, i) => ({ id: `G${i + 1}`, name, status, findings: [`f-0000000${i + 1}`] }));

test("datasets: found from /data literals; unknown paths and datasets not opted into fail", () => {
	const code = `import numpy as np\nD = np.load("/data/covtype.npz")\nfrom sklearn.datasets import fetch_20newsgroups\nfetch_20newsgroups(data_home='/data/sklearn')\n`;
	assert.deepEqual(reproDatasets(code, reg, ["covtype", "20ng", "magic"]), ["20ng", "covtype"]);
	assert.deepEqual(reproDatasets(`"""reads /data/magic.npz"""\nx = 1`, reg, []), []);
	assert.throws(() => reproDatasets(`np.load("/data/imagenet.npz")`, reg, ["covtype"]), /\/data\/imagenet.npz, which no registry dataset produces/);
	assert.throws(() => reproDatasets(code, reg, ["covtype"]), /from 20ng, which the topic has not opted into/);
});

test("rewrite: quoted /data/ prefixes become data/; any other /data in code fails", () => {
	const code = `"""Reads /data/covtype.npz."""\n# also /data here\nD = np.load("/data/covtype.npz")\nE = np.load('/data/magic.npz')\n`;
	assert.equal(rewritePaths(code), code.replace(`"/data/covtype`, `"data/covtype`).replace(`'/data/magic`, `'data/magic`));
	assert.throws(() => rewritePaths(`root = Path("/data")\n`), /still reads \/data[\s\S]*Path\("\/data"\)/);
	assert.throws(() => rewritePaths(`p = f"{root}/data/x.npz"\n`), /still reads \/data/);
});

test("expected output: volatile lines are dropped; a line-count change or >10% changed lines fail", () => {
	const body = Array.from({ length: 20 }, (_, i) => `row ${i}`);
	const a = ["time 1.3s", ...body, "total 1.3s"].join("\n") + "\n";
	const b = ["time 1.4s", ...body, "total 1.5s"].join("\n") + "\n";
	assert.deepEqual(stableLines(a, b), { stable: body, volatile: [1, 22] });
	assert.throws(() => stableLines(a, b + "extra\n"), /printed 22 then 23 lines/);
	const c = ["time 1.4s", "x", "y", ...body.slice(2), "total 1.5s"].join("\n");
	assert.throws(() => stableLines(a, c), /4 of 22 lines differ/);
	// Two runs can print the same coarse timing; timing lines are volatile anyway.
	const same = "seed-level rows: 660; data+attack time 1.3s\nauc 0.91\nfit took 12 ms\ntotal runtime 1.3s\n";
	assert.deepEqual(stableLines(same, same), { stable: ["auc 0.91"], volatile: [1, 3, 4] });
	// A non-timing line that differs is dropped too, within the 10% limit.
	assert.deepEqual(stableLines(a.replace("row 5", "row 5 pid 11"), a.replace("row 5", "row 5 pid 12")).volatile, [1, 7]);
});

test("topic lookup: one harden entry with the key; zero or two matches fail", () => {
	const root = mkdtempSync(join(tmpdir(), "ar-exp-"));
	const focus = (slug: string, entries: object[]) => {
		mkdirSync(join(root, slug, "state"), { recursive: true });
		writeFileSync(join(root, slug, "state", "focus.json"), JSON.stringify(entries));
	};
	focus("a", [{ key: "fx-11111111", target: "f-00000001", mode: "harden" }]);
	focus("b", [{ key: "fx-22222222", target: "x" }]);
	assert.equal(findHardenTopic("fx-11111111", root), "a");
	assert.throws(() => findHardenTopic("fx-22222222", root), /fx-22222222 is no harden run in any topic/);
	focus("c", [{ key: "fx-11111111", target: "f-00000002", mode: "harden" }]);
	assert.throws(() => findHardenTopic("fx-11111111", root), /in several topics: a, c/);
});

test("FROM line: the pinned base image of sandbox/Dockerfile", () => {
	assert.equal(baseImage("# c\nFROM python:3.12.13-slim@sha256:abc AS x\nRUN y\n"), "python:3.12.13-slim@sha256:abc");
	assert.match(baseImage(readFileSync(join(REPO_ROOT, "sandbox", "Dockerfile"), "utf8")), /^python:3\.12\.\d+-slim@sha256:[0-9a-f]{64}$/);
	assert.throws(() => baseImage("RUN x\n"), /no FROM line/);
});

test("README: no ledger, task, or focus ids; one citation block per dataset", () => {
	assert.equal(stripIds("fitted in f-d344e117 (f-1fe7d401, f-ae1d482e) by t-a65ed889 in fx-a2ce18e2."), "fitted in by in .");
	const record: GatesRecord = { outcome: "holds", ready: true, claimId: "f-00000009", gates: gates() };
	const text = readme({
		finding: { title: "Law (f-00000009)", claim: "Holds as in f-00000008." },
		record,
		license: "MIT",
		image: "python:3.12.13-slim@sha256:abc",
		requirements: "# pins\nnumpy==2.5.4\n",
		datasets: [reg.get("covtype")!, reg.get("magic")!],
		volatile: [1, 48],
		runtime: "under 2 min",
	});
	assert.doesNotMatch(text, /\b(?:fx|f|t)-[0-9a-f]{8}\b/);
	assert.match(text, /^# Law\n/);
	assert.match(text, /### covtype\n\n- Source: https:\/\/archive.ics.uci.edu\/dataset\/31\/covertype\n- License: CC BY 4.0\n- Citation: Blackard/);
	assert.match(text, /### magic\n/);
	assert.match(text, /\| G6 \| artifact \| passed \|/);
	assert.match(text, /Paper-ready: yes/);
	assert.match(text, /- Python 3\.12\.13 .*\n- numpy==2\.5\.4\n/);
	assert.doesNotMatch(text, /not paper-ready/);
	assert.match(readme({ ...{ finding: { title: "t", claim: "c" }, license: "MIT", image: "i", requirements: "", datasets: [], volatile: [] }, record: { ...record, ready: false } }), /not paper-ready/);
});

test("license: MIT text by default, an SPDX pointer otherwise, and invalid ids fail", () => {
	assert.match(licenseText("MIT"), /^MIT License\n/);
	assert.equal(licenseText("Apache-2.0"), "SPDX-License-Identifier: Apache-2.0\n\nFull text: https://spdx.org/licenses/Apache-2.0.html\n");
	assert.throws(() => licenseText("MIT; rm -rf"), /-l needs an SPDX license id/);
});

test("pack: sorted ustar entries that tar can list", () => {
	const files = new Map([["run.sh", "echo\n"], ["prep/covtype.py", "x = 1\n"], ["README.md", "# r\n"]]);
	const tgz = tarGz("fx-1", files);
	assert.deepEqual(tgz, tarGz("fx-1", files));
	const file = join(mkdtempSync(join(tmpdir(), "ar-tar-")), "b.tar.gz");
	writeFileSync(file, tgz);
	const r = spawnSync("tar", ["-tzf", file], { encoding: "utf8" });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(r.stdout.trim().split("\n"), ["fx-1/", "fx-1/README.md", "fx-1/prep/", "fx-1/prep/covtype.py", "fx-1/run.sh"]);
});

/** Ten stable lines, so one timing line stays under the 10% limit. */
const ROWS = Array.from({ length: 10 }, (_, i) => `row ${i}\n`).join("");

/** A harden run on covtype in a temp topics dir, plus a Docker stub whose runs differ only in a timing line. */
function fixture(ready = true) {
	const root = mkdtempSync(join(tmpdir(), "ar-exp-"));
	const t = ensureTopic("export topic", root);
	setTopicDatasets(t, ["covtype"]);
	const f = appendFinding(t.ledger, { ...VALID, author: "a", kind: "insight", title: "Law title", claim: "The law holds (f-00000001).", status: "unverified" });
	const key = "fx-abcdef01";
	writeFileSync(join(t.state, "focus.json"), JSON.stringify([{ key, target: f.id, findingId: f.id, mode: "harden", started: "" }]));
	const art = join(t.dir, hardenDir(key));
	mkdirSync(art, { recursive: true });
	writeFileSync(join(art, "repro.py"), `import numpy as np\nD = np.load("/data/covtype.npz")\nprint("auc 0.91")\n`);
	writeFileSync(join(art, "repro.out"), `${ROWS}auc 0.91\ntime 1.3s`);
	const outcome = ready ? "holds" : "fails";
	writeFileSync(join(art, "gates.json"), JSON.stringify({ outcome, ready, claimId: f.id, gates: gates(ready ? "passed" : "failed") }));
	let n = 0;
	const verified: string[] = [];
	const docker: ExportDocker = {
		run: async () => ({ exitCode: 0, output: "", stdout: `${ROWS}auc 0.91\ntime ${++n}.0s\n`, stderr: "", timedOut: false }),
		verify: (dir) => {
			verified.push(readFileSync(join(dir, "run.sh"), "utf8"));
			writeFileSync(join(dir, "output.txt"), `${ROWS}auc 0.91\ntime 9.9s\n`);
			return { exitCode: 0, output: "PASS" };
		},
	};
	return { root, key, docker, verified };
}

test("export: bundle layout, rewritten repro, and byte-identical tarballs on rerun", async () => {
	const { root, key, docker, verified } = fixture();
	const out = join(root, "out", key);
	const r = await exportBundle(key, { topicsDir: root, out, docker, log: () => {} });
	const read = (p: string) => readFileSync(join(out, p), "utf8");
	for (const p of ["README.md", "run.sh", "requirements.txt", "repro.py", "prep/_fetch.py", "prep/covtype.py", "expected_output.txt", "SHA256SUMS", "Dockerfile", "LICENSE"]) {
		assert.ok(existsSync(join(out, p)), p);
	}
	assert.match(read("repro.py"), /np.load\("data\/covtype.npz"\)/);
	assert.equal(read("expected_output.txt"), `${ROWS}auc 0.91\n`);
	assert.match(read("SHA256SUMS"), /^20b6b19a[0-9a-f]{56} {2}data\/covtype.npz\n$/);
	assert.match(read("run.sh"), /OUT=data python prep\/covtype.py\n[\s\S]*sed -e '12d' output.txt \| diff expected_output.txt -/);
	assert.match(read("Dockerfile"), /^FROM python:3\.12/m);
	assert.match(read("LICENSE"), /^MIT License/);
	assert.match(read("README.md"), /Expected runtime: under 1 min/);
	assert.doesNotMatch(read("README.md"), /\b(?:fx|f|t)-[0-9a-f]{8}\b/);
	assert.equal(verified.length, 1);
	const first = readFileSync(r.tarball);
	await exportBundle(key, { topicsDir: root, out, docker, log: () => {} });
	assert.deepEqual(readFileSync(r.tarball), first);
});

test("export: ready false is refused without --force; a failed verify keeps the bundle", async () => {
	const { root, key, docker } = fixture(false);
	const out = join(root, "out", key);
	await assert.rejects(exportBundle(key, { topicsDir: root, out, docker, log: () => {} }), /not paper-ready \(outcome fails\); pass --force/);
	await exportBundle(key, { topicsDir: root, out, docker, force: true, verify: false, log: () => {} });
	assert.match(readFileSync(join(out, "README.md"), "utf8"), /not paper-ready[\s\S]*Expected runtime: not measured/);
	const bad: ExportDocker = { ...docker, verify: (dir) => (writeFileSync(join(dir, "output.txt"), `${ROWS}auc 0.85\ntime 1s\n`), { exitCode: 1, output: "< auc 0.91\n> auc 0.85" }) };
	await assert.rejects(exportBundle(key, { topicsDir: root, out, docker: bad, force: true, log: () => {} }), (e: Error) => {
		const kept = /bundle kept at (\S+)/.exec(e.message)?.[1];
		assert.ok(kept && existsSync(join(kept, "run.sh")), e.message);
		assert.match(e.message, /> auc 0.85/);
		return true;
	});
});
