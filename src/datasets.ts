// Dataset registry: datasets/<name>/{prep.py, dataset.json}, built once into data/<name>/ and mounted
// read-only per topic. Docker-side building lives in sandbox.ts; this module is pure file logic.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./topic.ts";

export const REGISTRY_DIR = join(REPO_ROOT, "datasets");
/** Gitignored build cache: data/<name>/ holds the files listed in that dataset's `files`. */
export const DATA_DIR = join(REPO_ROOT, "data");

export interface Dataset {
	name: string;
	/** Output path relative to /data -> sha256; a path ending in "/" is a directory, hashed file by file. */
	files: Record<string, string>;
	description: string;
	source: string;
	license: string;
	citation: string;
}
export type Registry = Map<string, Dataset>;

const FIELDS = ["name", "description", "source", "license", "citation"] as const;

/** Every datasets/<name>/dataset.json; throws on a missing field, a name/dir mismatch, or a shared output name. */
export function loadRegistry(dir = REGISTRY_DIR): Registry {
	const reg: Registry = new Map();
	const owner = new Map<string, string>();
	const names = existsSync(dir) ? readdirSync(dir).filter((n) => existsSync(join(dir, n, "dataset.json"))).sort() : [];
	for (const n of names) {
		const d = JSON.parse(readFileSync(join(dir, n, "dataset.json"), "utf8")) as Dataset;
		for (const f of FIELDS) if (typeof d[f] !== "string" || !d[f]) throw new Error(`datasets/${n}/dataset.json: missing ${f}`);
		if (d.name !== n) throw new Error(`datasets/${n}/dataset.json: name ${d.name} does not match its directory`);
		if (!d.files || typeof d.files !== "object" || !Object.keys(d.files).length) throw new Error(`datasets/${n}/dataset.json: missing files`);
		for (const p of Object.keys(d.files)) {
			const key = p.replace(/\/$/, "");
			if (owner.has(key)) throw new Error(`output ${key} is in both ${owner.get(key)} and ${n}`);
			owner.set(key, n);
		}
		reg.set(n, d);
	}
	return reg;
}

/** Throws on any name not in the registry. */
export function checkNames(names: string[], reg: Registry): string[] {
	const unknown = names.filter((n) => !reg.has(n));
	if (unknown.length) throw new Error(`unknown dataset(s) ${unknown.join(", ")}; known: ${[...reg.keys()].join(", ")}`);
	return names;
}

/** `-d covtype,magic` -> ["covtype", "magic"]; `-d none` -> []. */
export function parseDatasetsFlag(value: string, reg: Registry): string[] {
	const v = value.trim();
	if (v === "none") return [];
	const names = [...new Set(v.split(",").map((s) => s.trim()).filter(Boolean))];
	if (!names.length) throw new Error("-d needs dataset names (comma-separated) or none");
	return checkNames(names, reg);
}

/** docker run -v arguments mounting each dataset file read-only at its /data path. */
export function mountArgs(names: string[], reg: Registry, dataDir = DATA_DIR): string[] {
	return checkNames(names, reg).flatMap((n) =>
		Object.keys(reg.get(n)!.files).flatMap((p) => {
			const rel = p.replace(/\/$/, "");
			return ["-v", `${join(dataDir, n, rel)}:/data/${rel}:ro`];
		}),
	);
}

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

function filesUnder(dir: string): string[] {
	return readdirSync(dir, { recursive: true, encoding: "utf8" })
		.filter((p) => statSync(join(dir, p)).isFile())
		.sort();
}

/** sha256 of one `files` entry under `dir`: a file's bytes, or a directory's sorted "<sha>  <path>" lines. */
export function hashEntry(dir: string, path: string): string {
	const full = join(dir, path);
	if (!path.endsWith("/")) return sha256(readFileSync(full));
	return sha256(filesUnder(full).map((f) => `${sha256(readFileSync(join(full, f)))}  ${f}\n`).join(""));
}

/** Problems with a built dataset dir against `files`: missing entries, hash mismatches, and unlisted files. */
export function hashProblems(dir: string, files: Record<string, string>): string[] {
	const problems: string[] = [];
	for (const [p, want] of Object.entries(files)) {
		if (!existsSync(join(dir, p))) {
			problems.push(`${p}: missing`);
			continue;
		}
		const got = hashEntry(dir, p);
		if (got !== want) problems.push(`${p}: sha256 ${got}, expected ${want || "(none locked)"}`);
	}
	const covered = Object.keys(files);
	for (const f of existsSync(dir) ? filesUnder(dir) : []) {
		if (!covered.some((p) => (p.endsWith("/") ? f.startsWith(p) : f === p))) problems.push(`${f}: not listed in files`);
	}
	return problems;
}

/** Built = data/<name>/ exists and holds every `files` entry; hashes are checked at build time only. */
export function isBuilt(ds: Dataset, dataDir = DATA_DIR): boolean {
	return Object.keys(ds.files).every((p) => existsSync(join(dataDir, ds.name, p)));
}

const firstSentence = (s: string) => s.match(/^.*?\.(?=\s|$)/s)?.[0] ?? s;

/** One line per registry entry, for the analyst prompt. */
export function registrySummary(reg: Registry): string {
	return [...reg.values()].map((d) => `- ${d.name}: ${firstSentence(d.description)}`).join("\n");
}

/** The "# Sandbox data" prompt section for a topic's datasets; it overrides whatever the brief says about data. */
export function dataSection(names: string[], reg: Registry): string {
	const ds = names.filter((n) => reg.has(n)).map((n) => reg.get(n)!);
	if (!ds.length) {
		return `# Sandbox data
No datasets are mounted; use simulation only. If the brief mentions datasets, this section overrides it: none are available.
There is no way to add data from inside a run.`;
	}
	return `# Sandbox data
python_run mounts these files read-only under /data. If the brief mentions other datasets, this section overrides it.
${ds.map((d) => `- ${d.description}`).join("\n")}
Only these files exist under /data; there is no way to add data from inside a run.`;
}
