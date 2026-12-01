// Human brief queue: drop a Markdown brief in briefs/queue/ and the driver starts that topic
// before consulting the selector. Processed briefs move to queue/done or queue/rejected.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { REPO_ROOT } from "./topic.ts";

export const QUEUE_DIR = join(REPO_ROOT, "briefs", "queue");

export interface QueuedBrief {
	title: string;
	/** The brief without its Datasets: line. */
	brief: string;
	file: string;
	/** Names from a "Datasets: a, b" line ("none" or no line means none); checked against the registry later. */
	datasets: string[];
}

const DATASETS_LINE = /^Datasets:(.*)$/m;

/** The oldest *.md dropped directly in the queue dir; subfolders (done/, rejected/) are ignored. */
export function nextQueuedBrief(dir: string = QUEUE_DIR): QueuedBrief | undefined {
	if (!existsSync(dir)) return undefined;
	const files = readdirSync(dir, { withFileTypes: true })
		.filter((e) => e.isFile() && e.name.endsWith(".md"))
		.map((e) => e.name)
		.sort();
	if (!files.length) return undefined;
	const file = join(dir, files[0]);
	const text = readFileSync(file, "utf8");
	const line = text.match(DATASETS_LINE)?.[1].trim() ?? "none";
	const datasets = line === "none" ? [] : line.split(",").map((s) => s.trim()).filter(Boolean);
	const brief = text.replace(DATASETS_LINE, "").replace(/\n{3,}/g, "\n\n");
	// Title from the first H1, else the filename de-slugified.
	const h1 = brief.match(/^#\s+(.+)$/m);
	const title = (h1?.[1] ?? basename(files[0], ".md").replace(/[-_]+/g, " ")).trim();
	return { title, brief, file, datasets };
}

/** Move a brief to queue/active/ so no other lane can take it; returns its new path. */
export function claimBrief(file: string): string {
	const dir = join(dirname(file), "active");
	mkdirSync(dir, { recursive: true });
	const dest = join(dir, basename(file));
	renameSync(file, dest);
	return dest;
}

/** Move a processed brief out of the queue so the next cycle does not pick it up again. */
export function archiveBrief(file: string, status: "done" | "rejected", note?: string): void {
	// A claimed brief sits in queue/active/; archive it next to it in queue/<status>/.
	const base = basename(dirname(file)) === "active" ? dirname(dirname(file)) : dirname(file);
	const dir = join(base, status);
	mkdirSync(dir, { recursive: true });
	const dest = join(dir, basename(file));
	renameSync(file, dest);
	if (note) writeFileSync(`${dest}.reason.txt`, `${note}\n`);
}
