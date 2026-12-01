import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { runController } from "./controller.ts";
import { FINDING_ID, resolveFocus } from "./focus.ts";
import { loadFindings, readFindings, reproducible, resetStaleClaims } from "./ledger.ts";
import { recordRunEnd, recordRunStart } from "./runs.ts";
import { setPaperCache } from "./s2.ts";
import { claimErrors } from "./schema.ts";
import { killAllSandboxes } from "./sandbox.ts";
import { checkNames, loadRegistry, parseDatasetsFlag } from "./datasets.ts";
import { acquireLock, BRIEF_CAP, ensureTopic, readBrief, REPO_ROOT, setTopicDatasets, slugify, topicDatasets } from "./topic.ts";
import { UsageProbe } from "./usage.ts";

const envFile = join(REPO_ROOT, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const { values } = parseArgs({
	options: {
		topic: { type: "string", short: "t" },
		windows: { type: "string", short: "n", default: "1" },
		concurrency: { type: "string", short: "c", default: "3" },
		brief: { type: "string", short: "b" },
		focus: { type: "string", short: "f" },
		harden: { type: "string" },
		datasets: { type: "string", short: "d" },
	},
});

// Harden: the finding id names the topic, so -t is looked up rather than passed.
const hardenId = values.harden?.trim();
if (hardenId !== undefined) {
	if (!FINDING_ID.test(hardenId) || values.focus || values.topic) {
		console.error("usage: harden <finding id> [-n windows] [-c concurrent subagents]");
		process.exit(2);
	}
	const topicsDir = join(REPO_ROOT, "topics");
	const slugs = readdirSync(topicsDir).filter((s) => {
		const ledger = join(topicsDir, s, "ledger.jsonl");
		return existsSync(ledger) && readFindings(ledger).some((f) => f.id === hardenId);
	});
	if (slugs.length !== 1) {
		console.error(slugs.length ? `${hardenId} is in several topics: ${slugs.join(", ")}` : `${hardenId} is in no topic ledger`);
		process.exit(2);
	}
	const f = loadFindings(ensureTopic(slugs[0])).find((x) => x.id === hardenId)!;
	if (f.status !== "verified" || !reproducible(f)) {
		console.error(`harden needs a verified computational finding; ${hardenId} is ${f.status} ${f.kind ?? "insight"} (use -f for a focus run)`);
		process.exit(2);
	}
	// Agents see the real title (the slug is lossy); a slug title still resolves to the same directory.
	values.topic = slugs[0];
	try {
		const title = JSON.parse(readFileSync(join(topicsDir, slugs[0], "topic.json"), "utf8")).title;
		if (typeof title === "string" && slugify(title) === slugs[0]) values.topic = title;
	} catch {
		// no or unreadable topic.json: keep the slug
	}
}
const windows = Number(values.windows);
const concurrency = Number(values.concurrency);
if (!values.topic || !(windows >= 1) || !(concurrency >= 1)) {
	console.error('usage: research -t "Topic" [-n windows] [-c concurrent subagents] [-b brief.md] [-d name,...|none] [-f <finding id> | -f "hypothesis"]');
	process.exit(2);
}

const topic = ensureTopic(values.topic);

// A brief is saved into the topic, so later runs reuse it; passing -b again replaces it.
if (values.brief) {
	if (!existsSync(values.brief)) {
		console.error(`brief not found: ${values.brief}`);
		process.exit(2);
	}
	const brief = readFileSync(values.brief, "utf8").trim();
	if (brief.length > BRIEF_CAP) {
		console.error(`brief is ${brief.length} chars; limit is ${BRIEF_CAP} (it goes into every agent's prompt)`);
		process.exit(2);
	}
	writeFileSync(topic.brief, brief + "\n");
}

// Focus (depth mode): one hypothesis, tested until each sub-claim is settled.
const target = values.focus?.trim();
if (target !== undefined && !target) {
	console.error("-f needs a finding id or a hypothesis");
	process.exit(2);
}
if (target && FINDING_ID.test(target) && !readFindings(topic.ledger).some((f) => f.id === target)) {
	console.error(`finding ${target} is not in ${topic.ledger}`);
	process.exit(2);
}
// Free text becomes the focus-target finding's claim, so it must pass the claim schema up front.
const claimProblems = target && !FINDING_ID.test(target) ? claimErrors(target) : [];
if (claimProblems.length) {
	console.error(`-f hypothesis cannot be a finding claim: ${claimProblems.join("; ")}`);
	process.exit(2);
}

// One process per topic: task claiming relies on it.
const lock = join(topic.dir, ".lock");
if (!acquireLock(lock)) {
	console.error(`topic "${topic.slug}" is already running (pid ${readFileSync(lock, "utf8")})`);
	process.exit(1);
}
let runId: string | undefined;
/** Agents the controller launched; set only when it returns normally. */
let agentsRun: number | undefined;
// Sync only: the exit handler cannot await, and sandbox kill timers die with the process.
process.on("exit", (code) => {
	killAllSandboxes();
	// Before the lock goes, so readers see the end event once unlocked; a failed write still frees the lock.
	try {
		if (runId) recordRunEnd(topic, runId, code, agentsRun);
	} finally {
		if (existsSync(lock)) unlinkSync(lock);
	}
});
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(130));

// -d replaces the topic's dataset list; written under the lock so a running process never sees it change.
try {
	const registry = loadRegistry();
	if (values.datasets !== undefined) setTopicDatasets(topic, parseDatasetsFlag(values.datasets, registry));
	checkNames(topicDatasets(topic), registry);
} catch (e) {
	console.error(e instanceof Error ? e.message : String(e));
	process.exit(2);
}

mkdirSync(join(topic.dir, "logs"), { recursive: true });
const logFile = join(topic.dir, "logs", `run-${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
const log = (line: string) => {
	const out = `${new Date().toISOString().slice(0, 19).replace("T", " ")} ${line}`;
	console.log(out);
	appendFileSync(logFile, out + "\n");
};

log(`topic=${topic.slug} windows=${windows} concurrency=${concurrency} log=${logFile}`);
log(`datasets: ${topicDatasets(topic).join(", ") || "none (pass -d name,...)"}`);
let focus: ReturnType<typeof resolveFocus> | undefined;
if (hardenId) focus = resolveFocus(topic, hardenId, "harden");
else if (target) focus = resolveFocus(topic, target);
if (focus) log(`focus ${focus.key} (started ${focus.started}): ${focus.target}; state ${focus.state}`);
runId = recordRunStart(topic, {
	pid: process.pid,
	mode: focus?.mode ?? (focus ? "focus" : "breadth"),
	...(focus ? { focusKey: focus.key, target: focus.target } : {}),
	windows,
	concurrency,
	log: relative(topic.dir, logFile),
	origin: process.env.RESEARCH_ORIGIN === "ui" ? "ui" : "cli",
});
setPaperCache(topic.papers);
const brief = readBrief(topic);
log(brief ? `brief: ${topic.brief} (${brief.length} chars)` : "brief: none (agents see only the topic title; pass -b brief.md)");
const stale = resetStaleClaims(topic.tasks);
if (stale) log(`re-opened ${stale} task(s) left claimed by a previous run`);

const models = await ModelRuntime.create();
({ agentsRun } = await runController({ topic, models, usage: new UsageProbe(models), windows, concurrency, log, focus }));
