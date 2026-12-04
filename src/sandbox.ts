import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, type Dataset, hashEntry, hashProblems, isBuilt, loadRegistry, mountArgs, REGISTRY_DIR, type Registry } from "./datasets.ts";
import { REPO_ROOT } from "./topic.ts";

// Agent-written Python runs in Docker: no network, capped memory/CPU/pids,
// read-only root, non-root user. Built from sandbox/Dockerfile; holds no data (see datasets.ts).
export const SANDBOX_IMAGE = "auto-research-py:6";
const MAX_OUTPUT = 8000;
// Names of running containers, so the process can kill them on exit.
const live = new Set<string>();

/** Build the image if it is missing. Returns an error message instead of throwing. */
export function ensureSandboxImage(): string | undefined {
	try {
		execFileSync("docker", ["image", "inspect", SANDBOX_IMAGE], { stdio: "ignore" });
		return undefined;
	} catch {
		// not built yet (or docker is down); try building
	}
	try {
		execFileSync("docker", ["build", "-q", "-t", SANDBOX_IMAGE, join(REPO_ROOT, "sandbox")], { stdio: "ignore" });
		return undefined;
	} catch (e) {
		return `sandbox unavailable (is Docker running?): ${String(e).slice(0, 200)}`;
	}
}

export interface PythonResult {
	exitCode: number | null;
	/** stdout then stderr, trimmed and clipped unless `clip: false`. */
	output: string;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

const clip = (s: string) => (s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}\n[output truncated at ${MAX_OUTPUT} chars]` : s);

export interface RunOptions {
	/** Registry names mounted read-only under /data; nothing is mounted by default. */
	datasets?: string[];
	/** Clip `output` at MAX_OUTPUT chars (default); stdout and stderr are never clipped. */
	clip?: boolean;
}

export function runPython(code: string, timeoutSec = 60, { datasets = [], clip: doClip = true }: RunOptions = {}): Promise<PythonResult> {
	const name = `ar-py-${randomUUID().slice(0, 8)}`;
	const args = [
		"run", "--rm", "-i", "--name", name,
		"--network", "none", "--memory", "2g", "--cpus", "2", "--pids-limit", "256",
		"--read-only", "--tmpfs", "/tmp:size=256m", "--tmpfs", "/work:size=256m,uid=10001",
		"--security-opt", "no-new-privileges", "--cap-drop", "ALL",
		...(datasets.length ? mountArgs(datasets, loadRegistry()) : []),
		SANDBOX_IMAGE, "python", "-",
	];
	return new Promise((resolve) => {
		let timedOut = false;
		live.add(name);
		const child = execFile("docker", args, { maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
			clearTimeout(timer);
			live.delete(name);
			const exitCode = err ? ((err as { code?: number }).code ?? null) : 0;
			const output = `${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}`.trim();
			resolve({ exitCode: typeof exitCode === "number" ? exitCode : null, output: doClip ? clip(output) : output, stdout, stderr, timedOut });
		});
		const timer = setTimeout(() => {
			timedOut = true;
			execFile("docker", ["kill", name], () => {});
		}, timeoutSec * 1000);
		child.stdin?.end(code);
	});
}

/** Kill every running sandbox container. Synchronous so it can run in a process "exit" handler. */
export function killAllSandboxes(): void {
	if (!live.size) return;
	try {
		execFileSync("docker", ["kill", ...live], { stdio: "ignore" });
	} catch {
		// containers may have already exited
	}
}

/**
 * Run datasets/<name>/prep.py in the sandbox image (with network) into a temp dir, check or lock its hashes,
 * then rename it to data/<name>/. Throws with the prep output on failure; returns prep's stdout.
 */
export function buildDataset(ds: Dataset, { lock = false, dataDir = DATA_DIR } = {}): string {
	const imageError = ensureSandboxImage();
	if (imageError) throw new Error(imageError);
	const tmp = join(dataDir, `.tmp-${ds.name}-${process.pid}`);
	rmSync(tmp, { recursive: true, force: true });
	mkdirSync(tmp, { recursive: true });
	try {
		let out: string;
		try {
			out = execFileSync(
				"docker",
				[
					"run", "--rm", "--user", `${process.getuid?.() ?? 10001}:${process.getgid?.() ?? 10001}`,
					// Output at /data, as in the old baked image: the 20ng sklearn cache embeds its absolute paths.
					"-v", `${REGISTRY_DIR}:/datasets:ro`, "-v", `${tmp}:/data`,
					"-e", "OUT=/data", "-e", "PYTHONPATH=/datasets", "-e", "HOME=/tmp",
					SANDBOX_IMAGE, "python", `/datasets/${ds.name}/prep.py`,
				],
				{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 },
			);
		} catch (e) {
			const err = e as { stderr?: string; message: string };
			throw new Error(`prep.py for ${ds.name} failed: ${(err.stderr || err.message).slice(-2000)}`);
		}
		if (lock) {
			const file = join(REGISTRY_DIR, ds.name, "dataset.json");
			const json = JSON.parse(readFileSync(file, "utf8")) as Dataset;
			for (const p of Object.keys(json.files)) json.files[p] = hashEntry(tmp, p);
			writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
			ds.files = json.files;
		}
		const problems = hashProblems(tmp, ds.files);
		if (problems.length) throw new Error(`${ds.name} does not match dataset.json:\n  ${problems.join("\n  ")}`);
		const dest = join(dataDir, ds.name);
		// An existing build that already matches is identical; keep it so concurrent runs never lose a mounted path.
		if (existsSync(dest) && !hashProblems(dest, ds.files).length) return out;
		rmSync(dest, { recursive: true, force: true });
		renameSync(tmp, dest);
		return out;
	} finally {
		if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
	}
}

/** Build any of `names` not yet in data/. Returns the build error instead of throwing, like ensureSandboxImage. */
export function ensureDatasets(names: string[], reg: Registry = loadRegistry(), build: typeof buildDataset = buildDataset): string | undefined {
	for (const n of names) {
		const ds = reg.get(n);
		if (!ds) return `unknown dataset ${n}`;
		if (isBuilt(ds)) continue;
		try {
			build(ds);
		} catch (e) {
			return `dataset ${n} failed to build: ${e instanceof Error ? e.message : String(e)}`;
		}
	}
	return undefined;
}
