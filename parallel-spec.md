# Parallel topics for the autonomous driver

Let the driver run research on several topics at once (`./bin/run-forever -p 2`), so the subscription budget is used by two harness runs instead of one.

## Why

One harness run leaves most of its concurrency unused. With `-c 3`, the breadth run on Nov 20 averaged 1.58 running agents over 10h (46% of the time only one), and today's focus runs averaged 1.66 and 2.39. The orchestrator in [src/controller.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/controller.ts) is a barrier: it re-plans only when every agent has finished (`running.size === 0`), and it creates 1-5 tasks per epoch. Raising `-c` does not fix that. A second topic does: each topic has its own lock, ledger and orchestrator, so two runs are independent and roughly double the work done per hour.

## High-level design

The roaming loop in [src/driver.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/driver.ts) (`runPortfolio`) does one thing at a time today: select a topic, ask the analyst for an action, run the harness for hours, record the outcome, repeat. The change splits that into **lanes**. Each lane runs the same cycle independently; the driver keeps `lanes` of them busy.

- **Decide one at a time, run in parallel.** Selecting, analysing, creating topics and claiming queued briefs happen under a mutex, so two lanes never pick the same topic or draft the same new topic. Only the hours-long harness run happens in parallel.
- **A busy set.** A topic is busy if a lane is working on it or any process holds its `topics/<slug>/.lock` (a manual run, a UI run, or a run orphaned by a driver restart). The selector sees busy topics marked and cannot pick them. External runs count toward the lane total, so `-p 2` means at most two research runs in total.
- **Portfolio writes are short read-modify-write steps.** A lane never holds `portfolio.json` across a run. It re-reads the file, updates its own topic record and writes it back with no `await` in between, so lanes cannot overwrite each other.
- **Runs are accounted by run id.** Each topic record remembers the last harness run it has recorded. On startup, and whenever an external lock is released, the driver applies outcomes for runs it did not see finish. That makes it safe to restart the driver while a harness run keeps going.

`-p 1` (the default) behaves like the current loop.

## Implementation

### 1. Types and config ([src/portfolio.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/portfolio.ts))

```ts
export interface TopicRecord {
	// ...existing fields
	/** runId of the last harness run applied to this record (driver-launched or reconciled). */
	lastRunId?: string;
}

export interface LaneStatus {
	lane: number;
	label: string; // "select", "focus diversity-weighted-synthetic-data", "idle 30m"
	slug?: string;
	action?: Action;
	since: string;
}

export interface DriverStatus {
	running: boolean;
	pid: number;
	startedAt: string;
	heartbeatAt: string;
	lanes: LaneStatus[];
	/** Locked topics this driver did not launch (manual, UI, or orphaned runs). */
	external: { slug: string; pid: number }[];
	lastDecision?: Decision;
}

export interface Decision {
	// ...existing fields
	lane?: number;
	/** Outcome applied after the fact for a run this driver did not see finish. */
	reconciled?: boolean;
}

export interface DriverConfig {
	// ...existing fields
	lanes: number; // default 1
	concurrency: number; // forwarded to bin/research as -c; default 3
}
```

`currentAction` and `label` are removed from `DriverStatus`; `runDriver` (single topic, `-t`) writes one lane entry instead.

New helpers:

```ts
/** Re-read, mutate one topic record, write back. Synchronous, so lanes cannot interleave. */
export function updateRecord(root: string, slug: string, fn: (rec: TopicRecord, p: Portfolio) => void): TopicRecord | undefined;

/** Atomic write (tmp + rename) so arui and other lanes never read a half-written file. */
export function writePortfolio(root: string, p: Portfolio): void;
```

`applyOutcome` gains an optional `gained?: boolean` in its input that overrides the `vnBefore`/`vnAfter` comparison. Reconciliation uses it because it has no `vnBefore` snapshot.

### 2. Run accounting ([src/portfolio.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/portfolio.ts))

`state/runs.jsonl` start records carry `runId`, `mode`, `target`, `windows` and `ts`; end records carry `runId`, `reason`, `findings` and `ts` (see `RunStart`/`RunEnd` in [ui/arui/models.py](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/ui/arui/models.py)). Add:

```ts
interface RunPair { start: RunStartRec; end: RunEndRec }

/** Finished runs after the record's lastRunId (or after lastRunAt when lastRunId is unset). */
export function unaccountedRuns(runsPath: string, rec: TopicRecord): RunPair[];

/** Rebuild the driver action from a start record: breadth, or focus on a finding id / hypothesis. */
export function actionOfStart(s: RunStartRec): Action;
```

Bootstrap rule for records with no `lastRunId`: consider only runs that started after `rec.lastRunAt`. If `lastRunAt` is also unset, set `lastRunId` to the latest end and apply nothing, so pre-driver history is not counted.

`finishRun` in `driver.ts` sets `rec.lastRunId` from the end record of the run it launched, matched by `runId` from the start record written after `endsBefore`.

Manual and UI-launched runs are reconciled too, on purpose: the portfolio should reflect every run on a topic, not only the driver's.

### 3. Reconciliation ([src/driver.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/driver.ts))

```ts
function reconcile(root: string, topicsRoot: string, cfg: DriverConfig, log: Log): void {
	for (const t of readPortfolio(root).topics) {
		const topic = ensureTopic(t.title, topicsRoot);
		if (lockExists(topic)) continue; // still running; reconcile when it ends
		for (const { start, end } of unaccountedRuns(topic.runs, t)) {
			const vnAfter = verifiedNovelIds(loadFindings(topic));
			const action = actionOfStart(start);
			const rec = updateRecord(root, t.slug, (r) => {
				applyOutcome(r, { action, vnBefore: [], vnAfter, gained: vnAfter.length > r.verifiedNovel, reason: end.reason, ts: end.ts }, cfg);
				r.lastRunId = end.runId;
			});
			appendDecision(root, { ts: end.ts, rationale: "run finished outside this driver", slug: t.slug, action, reconciled: true, outcome: { reason: end.reason, exitCode: end.exitCode, findings: end.findings, verifiedNovel: rec?.verifiedNovel } });
			log(`[reconcile] ${t.slug} ${start.runId} ${action.kind} ${end.reason}`);
		}
	}
}
```

Called once at startup (after `seedExistingTopics`) and after every pool tick.

### 4. Lane pool (`runPortfolio`)

```ts
const lanes = new Map<number, Promise<void>>();
const busy = new Map<string, number>(); // slug -> lane
const mutex = new Mutex(); // ~10-line promise-chain mutex, local to driver.ts
let stopping = false;

reconcile(root, topicsRoot, cfg, log);
for (;;) {
	stopping ||= stopRequested(root) || cyclesUsed >= (cfg.maxCycles ?? Infinity);
	const external = externalLocks(topicsRoot, busy); // locked topics not in `busy`, pid alive
	if (!stopping) {
		while (lanes.size + external.length < cfg.lanes) {
			const n = freeLaneNo(lanes);
			lanes.set(n, runLane(n).finally(() => lanes.delete(n)));
		}
	}
	if (stopping && lanes.size === 0) break;
	writeStatus(root, statusSnapshot(laneStatus, external));
	await Promise.race([...lanes.values(), sleep(60_000)]); // tick: heartbeat, external locks, reconcile
	reconcile(root, topicsRoot, cfg, log);
}
writeStatus(root, { ...statusSnapshot(laneStatus, []), running: false });
```

`runLane(n)` runs one cycle and catches everything, so a failing lane logs, records an `error` decision and naps `idleMinutes` without affecting other lanes:

```ts
async function runLane(n: number): Promise<void> {
	cyclesUsed++;
	try {
		const plan = await mutex.run(() => planCycle(n)); // select + analyst + claims, may await LLMs
		if (plan.kind === "stop") stopping = true;
		if (plan.kind === "idle") await nap(root, sleep, plan.minutes * 60_000);
		if (plan.kind === "run") {
			const code = await execute(plan.action, plan.topic, runner, cfg, n);
			recordRun(n, plan, code); // finishRun via updateRecord, appendDecision, archive queued brief
		}
	} catch (e) {
		log(`[lane ${n}] ${String(e)}`);
		appendDecision(root, { ts: now(), lane: n, rationale: "lane error", outcome: { reason: "error", exitCode: 1 } });
		await nap(root, sleep, cfg.idleMinutes * 60_000);
	} finally {
		releaseClaims(n); // drop this lane's slug from `busy`
		setLane(n, undefined);
	}
}
```

`planCycle(n)` is today's loop body up to `execute`, with these changes:

- It re-reads the portfolio, calls `seedExistingTopics`, and builds `existing` with a `busy` flag per topic (from `busy` plus `externalLocks`).
- **Queued brief:** claim it by moving the file to `briefs/queue/active/` before releasing the mutex (`nextQueuedBrief` only reads top-level `*.md`, so other lanes cannot take it). `recordRun` moves it to `done/` afterwards; a rejected brief goes straight to `rejected/` as today.
- **New topic:** create the topic directory, write the brief, add the record and set `lastNewTopicAt` inside the mutex, then claim the slug. Dedup (`duplicateOf`) therefore sees topics another lane just created.
- **Work:** reject a `work` pick on a busy slug (see 5). The analyst runs inside the mutex, then the slug is claimed.
- Every decision gets `lane: n`, and every log line is prefixed `[lane n]`.

`recordRun` takes no `await`: `finishRun` → `updateRecord`, then `appendDecision`, then status. The 60-second backoff after a failed run stays per lane.

Selector `stop` stops new cycles; running lanes finish (drain). Selector `idle` naps only that lane.

### 5. Selector changes ([src/analyst.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/analyst.ts))

- `SelectContext.existing` items gain `busy?: boolean`. `summarize` appends `(busy: lane 2, focus f-1ea5a953)` or `(busy: external run)` to those lines.
- `validateSelect` rejects `{kind: "work"}` on a busy slug with `"<slug> is already running in another lane"`. The existing retry-once-then-idle path handles it.
- One sentence in the selector system prompt: topics marked busy are already being worked on; choose another topic, start a new one, or idle.

### 6. Child process I/O and flags

- `Runner.research(args, lane?)` and `Runner.preprint(args, lane?)`. The default runner appends the child's stdout/stderr to `portfolio/lanes/lane-<n>.out` instead of inheriting the driver's stdout, so two runs do not interleave in one log. The harness still writes its own per-topic log under `topics/<slug>/logs/`.
- `execute` passes `-c <cfg.concurrency>` to `bin/research`.
- Children stay non-detached. `kill <driver pid>` leaves them running (reconciled on the next start); Ctrl-C in a terminal kills the whole process group as today.

### 7. CLI ([src/driver.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/driver.ts), [bin/run-forever](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/bin/run-forever))

- New flags: `-p, --parallel <1-4>` (lanes, default 1) and `-c, --concurrency <n>` (default 3).
- `-p` with `-t` exits 2: single-topic mode has nothing to parallelise.
- `bin/run-forever` already forwards `"$@"`; only its usage comment changes. Recommended: `./bin/run-forever -p 2 -c 2`, so at most four sandbox simulations run at once.

### 8. arui

- [ui/arui/runs.py](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/ui/arui/runs.py) `driver_state`: return `lanes` and `external` from `driver.json` (default `[]`), drop `label`.
- `Launcher.spawn_driver(lanes: int)` passes `-p <lanes>`; `POST /api/driver/start` in [ui/arui/server.py](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/ui/arui/server.py) accepts an optional body `{"lanes": 1-4}` (default 2).
- [ui/static/app.js](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/ui/static/app.js) `renderDriver`: one row per lane (`L1 focus diversity-weighted-synthetic-data · 2h10m`), one row per external run, and an `L<n>` tag in the decision feed. A small lanes number input sits next to Start.
- `events.py` needs no change; `portfolio/lanes/*.out` writes trigger `driver-changed`, which is harmless (one refetch per debounce).

## Edge cases

| Case | Handling |
|---|---|
| Two lanes pick the same topic | Busy set checked and claimed inside the mutex |
| Two lanes draft near-identical topics | Topic creation inside the mutex; dedup sees the first |
| Two lanes take the same queued brief | Brief moved to `queue/active/` before the mutex is released |
| Driver restarted while a harness run continues | Its lock counts as external busy; outcome applied by `reconcile` when it ends |
| Manual or UI run on a portfolio topic | Same as above: busy while locked, reconciled after |
| One lane throws | Caught in `runLane`; other lanes continue |
| STOP | No new cycles; idle naps end within a minute; running harness runs finish, then the driver exits |
| Both runs hit the budget | Each harness process reads the shared 5h and weekly usage and stops or sleeps on its own; no driver change |
| Pre-print and research on one topic | Prevented by the busy set (pre-prints hold no lock, so this is the only guard) |
| New-topic cooldown with an idle lane | Lane idles; queued briefs bypass the cooldown as today |
| arui reads `portfolio.json` mid-write | Atomic tmp + rename |

## Tests ([test/driver.test.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/test/driver.test.ts))

Use a fake runner whose runs stay pending until the test releases them (one deferred promise per call) and temp `root`/`topicsRoot`/`queueDir`.

1. **Overlap:** `lanes: 2`, two topics; both runner calls start before either is released.
2. **No double booking:** a scripted selector that always answers `work` on topic A; the second lane's pick is rejected and it idles or picks B, never A.
3. **No lost updates:** release lane 1, then lane 2; both topic records show `runs` incremented and correct `deepened`.
4. **External lock:** a `.lock` with a live pid (the test's own) makes that topic busy and fills one lane; removing it plus a matching end event in `runs.jsonl` triggers a reconciled decision.
5. **Startup reconcile:** record with `lastRunAt` before a start/end pair in `runs.jsonl`; after startup, `lastRunId` equals that run and a `reconciled: true` decision exists. A record with neither field applies nothing.
6. **Queue claim:** one brief, two lanes; exactly one breadth run is launched and the file ends in `done/`.
7. **Lane failure isolation:** a runner that throws for lane 1; lane 2 still completes.
8. **`-p 1`:** the existing `runPortfolio` tests pass unchanged.

Plus `unaccountedRuns`/`actionOfStart` unit tests in a new `test/portfolio.test.ts`, and a `test_runs_api.py` case that `POST /api/driver/start {"lanes": 2}` launches `run-forever -p 2`.

## Rollout

The running driver (pid 62433) loaded its code at start, so building and testing can happen while it runs. Its child, focus run `r-7cb3076b` on `f-1ea5a953`, does not depend on driver code at all.

1. Implement and test (all tests use temp dirs; nothing touches `portfolio/` or `topics/`).
2. `kill 62433` (the driver only, not its process group). The focus run keeps going and holds the topic lock.
3. Start `./bin/run-forever -p 2 -c 2`. The locked topic counts as one external run; the free lane selects work, most likely a new topic (or a queued brief).
4. When the focus run ends, `reconcile` records it (`deepened` gains `f-1ea5a953`, counters update) and the lane count is back to two driver lanes.
5. Restart arui with `ARUI_ALLOWED_HOSTS=binguston.tail1901fb.ts.net` to load the `runs.py` change and allow driver controls from the tailnet.

## Out of scope

- Re-planning inside the harness without the barrier (the other fix for low concurrency).
- Per-lane budget shares or priorities; both runs draw on the same window first-come.
- Detaching harness children from the driver's process group.
