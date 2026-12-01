// Repro bundle: export <harden key> [-o dir] [-l license] [--force] [--no-verify]
// Packages harden/<key>/repro.py with pinned prep scripts, requirements and expected output (see export-spec.md).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { type Dataset, loadRegistry, REGISTRY_DIR, type Registry } from "./datasets.ts";
import { type Gate, hardenDir } from "./focus.ts";
import { type Finding, loadFindings } from "./ledger.ts";
import { ensureDatasets, ensureSandboxImage, killAllSandboxes, type PythonResult, runPython } from "./sandbox.ts";
import { REPRO_SEC } from "./tools.ts";
import { ensureTopic, REPO_ROOT, topicDatasets } from "./topic.ts";

export const EXPORTS_DIR = join(REPO_ROOT, "exports");

/** gates.json as focus_verdict writes it. */
export interface GatesRecord {
	outcome: "holds" | "holds_with_limits" | "fails";
	ready: boolean;
	claimId: string;
	gates: Gate[];
}

/** The slug of the one topic whose focus.json has a harden entry with this key; throws on zero or several. */
export function findHardenTopic(key: string, topicsDir = join(REPO_ROOT, "topics")): string {
	const slugs = (existsSync(topicsDir) ? readdirSync(topicsDir) : []).filter((s) => {
		const file = join(topicsDir, s, "state", "focus.json");
		if (!existsSync(file)) return false;
		return (JSON.parse(readFileSync(file, "utf8")) as { key: string; mode?: string }[]).some((f) => f.key === key && f.mode === "harden");
	});
	if (slugs.length !== 1) throw new Error(slugs.length ? `${key} is in several topics: ${slugs.join(", ")}` : `${key} is no harden run in any topic`);
	return slugs[0];
}

const DATA_LITERAL = /(["'])\/data\/([^"'\n]*)\1/g;

/** Registry datasets producing the "/data/<path>" literals in `code`; throws on a path none produces or one not opted in. */
export function reproDatasets(code: string, reg: Registry, optedIn: string[]): string[] {
	const names = new Set<string>();
	for (const [, , path] of code.matchAll(DATA_LITERAL)) {
		const owns = (p: string) => p === path || (p.endsWith("/") && (path === p.slice(0, -1) || path.startsWith(p)));
		const ds = [...reg.values()].find((d) => Object.keys(d.files).some(owns));
		if (!ds) throw new Error(`repro.py reads /data/${path}, which no registry dataset produces`);
		if (!optedIn.includes(ds.name)) throw new Error(`repro.py reads /data/${path} from ${ds.name}, which the topic has not opted into`);
		names.add(ds.name);
	}
	return [...names].sort();
}

/** Quoted "/data/ and '/data/ prefixes become data/. Throws if /data is left in code; comments and docstrings may mention it. */
export function rewritePaths(code: string): string {
	const out = code.replace(/(["'])\/data\//g, "$1data/");
	const scanned = out.replace(/("""|''')[\s\S]*?\1/g, "").split("\n").map((l) => l.replace(/#.*$/, ""));
	const left = scanned.filter((l) => l.includes("/data")).map((l) => l.trim());
	if (left.length) throw new Error(`repro.py still reads /data after rewriting quoted prefixes; use plain "/data/..." literals:\n  ${left.join("\n  ")}`);
	return out;
}

/** The image of the Dockerfile's FROM line, e.g. python:3.12.13-slim@sha256:... */
export function baseImage(dockerfile: string): string {
	const m = /^FROM\s+(\S+)/m.exec(dockerfile);
	if (!m) throw new Error("sandbox/Dockerfile has no FROM line");
	return m[1];
}

const lines = (s: string) => s.replace(/\n$/, "").split("\n");
/** `text` without its 1-based `drop` lines. */
const dropLines = (text: string, drop: number[]) => lines(text).filter((_, i) => !drop.includes(i + 1));

/** A printed timing; two runs can print the same coarse value, so such lines are always volatile. */
const TIMING = /\b(?:time|runtime|elapsed|took)\b.*?\d(?:\.\d+)?\s*(?:s|sec|secs|seconds|ms|min)\b/i;

/** Lines that agree between two runs (timings excepted), and the 1-based numbers of the rest; throws if the runs differ too much. */
export function stableLines(a: string, b: string): { stable: string[]; volatile: number[] } {
	const la = lines(a);
	const lb = lines(b);
	if (la.length !== lb.length) throw new Error(`repro.py printed ${la.length} then ${lb.length} lines; it is not deterministic enough to ship`);
	const differ = la.flatMap((l, i) => (l === lb[i] ? [] : [i + 1]));
	if (differ.length > la.length * 0.1) throw new Error(`${differ.length} of ${la.length} lines differ between two runs; repro.py is not deterministic enough to ship`);
	const volatile = la.flatMap((l, i) => (differ.includes(i + 1) || TIMING.test(l) ? [i + 1] : []));
	return { stable: dropLines(a, volatile), volatile };
}

/** Text without ledger, task, or focus ids (and the parentheses that only held ids). */
export const stripIds = (s: string) =>
	s
		.replace(/\s*\((?:\s*(?:fx|f|t)-[0-9a-f]{8}[,;]?)+\s*\)/g, "")
		.replace(/\b(?:fx|f|t)-[0-9a-f]{8}\b/g, "")
		.replace(/ {2,}/g, " ");

/** Coarse so that reruns of the export give the same README. */
export function runtimeText(sec: number): string {
	const min = [1, 2, 5, 10, 20, 30, 60].find((m) => sec <= m * 60);
	return min ? `under ${min} min` : "over 1 h";
}

export const sha256sums = (ds: Dataset[]) => ds.flatMap((d) => Object.entries(d.files).map(([p, h]) => `${h}  data/${p}`)).join("\n") + "\n";

// Directory entries hash like datasets.ts hashEntry: sha256 of sorted "<sha>  <relative path>" lines.
const HASH_CHECK = `import hashlib, os
def sha(p): return hashlib.sha256(open(p, "rb").read()).hexdigest()
def entry(p):
    if not p.endswith("/"): return sha(p)
    fs = sorted(os.path.relpath(os.path.join(r, f), p) for r, _, n in os.walk(p) for f in n)
    return hashlib.sha256("".join(f"{sha(os.path.join(p, f))}  {f}\\n" for f in fs).encode()).hexdigest()
for line in open("SHA256SUMS").read().splitlines():
    want, p = line.split("  ", 1)
    got = entry(p) if os.path.exists(p) else "missing"
    print(f"{p}: ok" if got == want else f"WARNING: {p}: sha256 {got}, expected {want} (last-bit float differences are possible; the output diff is the real check)")`;

export function runSh(datasets: string[], volatile: number[]): string {
	const filter = volatile.length ? `sed ${volatile.map((n) => `-e '${n}d'`).join(" ")} output.txt` : "cat output.txt";
	return `#!/bin/sh
# Rebuild data/ with the pinned prep scripts, rerun repro.py, and compare its output with expected_output.txt.
set -e
cd "$(dirname "$0")"
python3 -m venv .venv
. .venv/bin/activate
pip install -q -r requirements.txt
mkdir -p data
${datasets.map((n) => `OUT=data python prep/${n}.py`).join("\n")}
python - <<'EOF'
${HASH_CHECK}
EOF
python repro.py > output.txt
${volatile.length ? `# Lines ${volatile.join(", ")} (timings or other run-to-run noise) are not compared.\n` : ""}if ${filter} | diff expected_output.txt -; then
	echo "PASS: output.txt matches expected_output.txt"
else
	echo "FAIL: output.txt differs from expected_output.txt (diff above)"
	exit 1
fi
`;
}

export const dockerfileText = (image: string) => `# Optional route: docker build -t repro . && docker run --rm repro
FROM ${image}
WORKDIR /bundle
COPY . .
CMD ["sh", "run.sh"]
`;

const MIT = `MIT License

Copyright (c) the authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

export function licenseText(spdx: string): string {
	if (!/^[A-Za-z0-9.+-]+$/.test(spdx)) throw new Error(`-l needs an SPDX license id, got ${spdx}`);
	return spdx === "MIT" ? MIT : `SPDX-License-Identifier: ${spdx}\n\nFull text: https://spdx.org/licenses/${spdx}.html\n`;
}

export interface ReadmeInput {
	finding: Pick<Finding, "title" | "claim">;
	record: GatesRecord;
	license: string;
	image: string;
	requirements: string;
	datasets: Dataset[];
	volatile: number[];
	/** Measured by the verify step; undefined with --no-verify. */
	runtime?: string;
}

export function readme(r: ReadmeInput): string {
	const python = /^python:(\d+(?:\.\d+)*)/.exec(r.image)?.[1] ?? r.image;
	const pins = r.requirements.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
	const text = `# ${r.finding.title}

${r.finding.claim}

This bundle rebuilds the data with pinned prep scripts and reruns the script that regenerates the claim's numbers.
${r.record.ready ? "" : "\n**This claim is not paper-ready:** it did not pass every gate (see below) and was exported with --force.\n"}
## Gates

Outcome: ${r.record.outcome}. Paper-ready: ${r.record.ready ? "yes" : "no"}.

| Gate | Name | Status |
|---|---|---|
${r.record.gates.map((g) => `| ${g.id} | ${g.name} | ${g.status} |`).join("\n")}

## Run

Needs Python 3 (${python} was used) and network access, to install the pinned packages and download the data.

\`\`\`sh
sh run.sh
\`\`\`

\`run.sh\` creates a virtualenv in \`.venv\`, installs \`requirements.txt\`, rebuilds \`data/\` with \`prep/\`, checks the data against \`SHA256SUMS\`, runs \`repro.py\` into \`output.txt\`, and diffs it against \`expected_output.txt\`. A hash mismatch only warns, since floating-point preprocessing can differ in the last bits across CPUs and BLAS builds; the output diff is the real check.${r.volatile.length ? ` Output lines ${r.volatile.join(", ")} (timings or other run-to-run noise) vary between runs and are not compared.` : ""}

Docker route, on the base image the results were produced with:

\`\`\`sh
docker build -t repro . && docker run --rm repro
\`\`\`

Expected runtime: ${r.runtime ? `${r.runtime}, including installs and downloads, in a fresh container` : "not measured (exported without verification)"}.

## Versions

- Python ${python} (\`${r.image}\`)
${pins.map((p) => `- ${p}`).join("\n")}

## Data

The data is not included; \`prep/\` downloads and rebuilds it.
${r.datasets.map((d) => `\n### ${d.name}\n\n- Source: ${d.source}\n- License: ${d.license}\n- Citation: ${d.citation}\n`).join("")}
## License

The code in this bundle is under ${r.license} (see \`LICENSE\`). The datasets keep their own licenses, listed above.
`;
	return stripIds(text);
}

const MTIME = 946684800; // 2000-01-01, so the tarball does not depend on when it was built

function tarHeader(name: string, size: number, mode: number, type: "0" | "5"): Buffer {
	if (Buffer.byteLength(name) > 100) throw new Error(`tar entry name too long: ${name}`);
	const h = Buffer.alloc(512);
	const oct = (n: number, off: number, len: number) => h.write(`${n.toString(8).padStart(len - 1, "0")}\0`, off, len);
	h.write(name, 0, 100);
	oct(mode, 100, 8);
	oct(0, 108, 8);
	oct(0, 116, 8);
	oct(size, 124, 12);
	oct(MTIME, 136, 12);
	h.fill(" ", 148, 156);
	h.write(type, 156, 1);
	h.write("ustar\u000000", 257, 8);
	h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `, 148, 8);
	return h;
}

/** A gzipped ustar archive of `files` under `root/`, with sorted entries, fixed metadata, and no gzip timestamp. */
export function tarGz(root: string, files: Map<string, string>): Buffer {
	const dirs = new Set([`${root}/`]);
	for (const p of files.keys()) for (let d = dirname(p); d !== "."; d = dirname(d)) dirs.add(`${root}/${d}/`);
	const entries = [...dirs, ...[...files.keys()].map((p) => `${root}/${p}`)].sort();
	const blocks: Buffer[] = [];
	for (const e of entries) {
		if (e.endsWith("/")) {
			blocks.push(tarHeader(e, 0, 0o755, "5"));
			continue;
		}
		const body = Buffer.from(files.get(e.slice(root.length + 1))!);
		blocks.push(tarHeader(e, body.length, e.endsWith(".sh") ? 0o755 : 0o644, "0"), body, Buffer.alloc((512 - (body.length % 512)) % 512));
	}
	blocks.push(Buffer.alloc(1024));
	return gzipSync(Buffer.concat(blocks), { level: 9 });
}

function writeTree(dir: string, files: Map<string, string>): void {
	rmSync(dir, { recursive: true, force: true });
	for (const [p, content] of files) {
		mkdirSync(dirname(join(dir, p)), { recursive: true });
		writeFileSync(join(dir, p), content, { mode: p.endsWith(".sh") ? 0o755 : 0o644 });
	}
}

/** The Docker-dependent steps (expected output, verify); tests replace them with a stub. */
export interface ExportDocker {
	/** Run `code` in the sandbox with `datasets` under /data, unclipped. */
	run(code: string, datasets: string[]): Promise<PythonResult>;
	/** `sh run.sh` in a fresh `image` container with network and `dir` mounted. */
	verify(dir: string, image: string): { exitCode: number | null; output: string };
}

export const dockerSteps: ExportDocker = {
	async run(code, datasets) {
		const err = ensureSandboxImage() ?? ensureDatasets(datasets);
		if (err) throw new Error(err);
		return runPython(code, REPRO_SEC, { datasets, clip: false });
	},
	verify(dir, image) {
		const user = `${process.getuid?.() ?? 10001}:${process.getgid?.() ?? 10001}`;
		const r = spawnSync("docker", ["run", "--rm", "--user", user, "-e", "HOME=/tmp", "-v", `${dir}:/bundle`, "-w", "/bundle", image, "sh", "run.sh"], {
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
		});
		return { exitCode: r.status, output: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? String(r.error) : ""}` };
	},
};

export interface ExportOptions {
	/** Bundle directory; the tarball is <out>.tar.gz. Default exports/<slug>/<key>. */
	out?: string;
	license?: string;
	force?: boolean;
	verify?: boolean;
	topicsDir?: string;
	docker?: ExportDocker;
	log?: (s: string) => void;
}

/** Resolve, collect datasets, rewrite, pin, record expected output, verify, and pack one harden run's bundle. */
export async function exportBundle(key: string, o: ExportOptions = {}): Promise<{ dir: string; tarball: string }> {
	const { license = "MIT", force = false, verify = true, topicsDir = join(REPO_ROOT, "topics"), docker = dockerSteps, log = console.error } = o;
	const licenseFile = licenseText(license);
	const topic = ensureTopic(findHardenTopic(key, topicsDir), topicsDir);
	const art = join(topic.dir, hardenDir(key));
	for (const f of ["gates.json", "repro.py"]) if (!existsSync(join(art, f))) throw new Error(`no ${join(hardenDir(key), f)} in ${topic.slug}`);
	const record = JSON.parse(readFileSync(join(art, "gates.json"), "utf8")) as GatesRecord;
	if (!record.ready && !force) throw new Error(`${key} is not paper-ready (outcome ${record.outcome}); pass --force to export it anyway`);
	const finding = loadFindings(topic).find((f) => f.id === record.claimId);
	if (!finding) throw new Error(`claim ${record.claimId} from gates.json is not in ${topic.slug}'s ledger`);

	const reg = loadRegistry();
	const code = readFileSync(join(art, "repro.py"), "utf8");
	const names = reproDatasets(code, reg, topicDatasets(topic));
	const datasets = names.map((n) => reg.get(n)!);
	const image = baseImage(readFileSync(join(REPO_ROOT, "sandbox", "Dockerfile"), "utf8"));
	const requirements = readFileSync(join(REPO_ROOT, "sandbox", "requirements.txt"), "utf8");

	// Two sandbox runs of the original script: lines that differ (timings) are left out of the expected output.
	const runs: string[] = [];
	for (const i of [1, 2]) {
		log(`running repro.py in the sandbox (${i}/2)`);
		const r = await docker.run(code, names);
		if (r.timedOut || r.exitCode !== 0) throw new Error(`repro.py ${r.timedOut ? "timed out" : `exited ${r.exitCode}`}:\n${r.stderr.slice(-2000)}`);
		runs.push(r.stdout);
	}
	const { stable, volatile } = stableLines(runs[0], runs[1]);
	const reproOut = existsSync(join(art, "repro.out")) ? new Set(lines(readFileSync(join(art, "repro.out"), "utf8")).map((l) => l.trimEnd())) : undefined;
	const changed = reproOut ? stable.filter((l) => !reproOut.has(l.trimEnd())) : [];
	if (changed.length) log(`warning: ${changed.length} stable line(s) differ from repro.out (the artifact or its data changed after the verdict):\n  ${changed.join("\n  ")}`);
	const expected = stable.join("\n") + "\n";

	const files = new Map<string, string>([
		["run.sh", runSh(names, volatile)],
		["requirements.txt", requirements],
		["repro.py", rewritePaths(code)],
		["prep/_fetch.py", readFileSync(join(REGISTRY_DIR, "_fetch.py"), "utf8")],
		...names.map((n): [string, string] => [`prep/${n}.py`, readFileSync(join(REGISTRY_DIR, n, "prep.py"), "utf8")]),
		["expected_output.txt", expected],
		["SHA256SUMS", sha256sums(datasets)],
		["Dockerfile", dockerfileText(image)],
		["LICENSE", licenseFile],
	]);

	let runtime: string | undefined;
	if (verify) {
		const tmp = mkdtempSync(join(tmpdir(), `export-${key}-`));
		writeTree(tmp, files);
		log(`verifying: sh run.sh in a fresh ${image.split("@")[0]} container`);
		const start = Date.now();
		const r = docker.verify(tmp, image);
		const sec = (Date.now() - start) / 1000;
		const out = join(tmp, "output.txt");
		const got = existsSync(out) ? dropLines(readFileSync(out, "utf8"), volatile).join("\n") + "\n" : undefined;
		if (r.exitCode !== 0 || got !== expected) throw new Error(`verification failed (exit ${r.exitCode}); bundle kept at ${tmp}\n${r.output.slice(-4000)}`);
		rmSync(tmp, { recursive: true, force: true });
		runtime = runtimeText(sec);
		log(`verified in ${Math.round(sec)} s`);
	}
	files.set("README.md", readme({ finding, record, license, image, requirements, datasets, volatile, runtime }));

	const dir = o.out ?? join(EXPORTS_DIR, topic.slug, key);
	writeTree(dir, files);
	const tarball = `${dir}.tar.gz`;
	writeFileSync(tarball, tarGz(basename(dir), files));
	return { dir, tarball };
}

if (import.meta.main) {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		options: {
			out: { type: "string", short: "o" },
			license: { type: "string", short: "l" },
			force: { type: "boolean" },
			"no-verify": { type: "boolean" },
		},
	});
	if (positionals.length !== 1) {
		console.error("usage: export <harden key> [-o dir] [-l license] [--force] [--no-verify]");
		process.exit(2);
	}
	process.on("exit", killAllSandboxes);
	for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(130));
	try {
		const r = await exportBundle(positionals[0], { out: values.out && resolve(values.out), license: values.license, force: values.force, verify: !values["no-verify"] });
		console.log(`wrote ${r.dir}\nwrote ${r.tarball}`);
	} catch (e) {
		console.error(e instanceof Error ? e.message : String(e));
		process.exit(1);
	}
}
