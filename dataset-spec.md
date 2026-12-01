# Datasets: per-topic opt-in, pinned builds

Each topic chooses which datasets its sandbox can see. Datasets are no longer baked into one image. Each dataset is a registry entry with a pinned prep script, and it is built once into a gitignored host cache. `runPython` mounts only the topic's datasets, read-only, at the same `/data/<file>` paths used today. The same registry later feeds [export-spec.md](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/export-spec.md) (prep scripts and citations for a bundle).

## Why

- **Topics should not see every dataset.** [sandbox/Dockerfile](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/sandbox/Dockerfile) bakes all five datasets into `auto-research-py:4`, so every topic sees all of them. Adding one means rebuilding the image for everyone, and an agent can drift onto data its brief never mentioned. The privacy topic already uses all five.
- **Dataset descriptions are out of date.** They live in two hand-written places, [briefs/_constraints.md](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/briefs/_constraints.md) and the analyst prompt in [src/analyst.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/analyst.ts). Both still say there are only two datasets.
- **Builds are not reproducible.** The base tag (`python:3.12-slim`) and the packages are unpinned. The Fashion-MNIST URL points at a moving `master` branch, and the UCI downloads are not checksummed.

## Registry

```text
datasets/
  _fetch.py              fetch(url, sha256) -> bytes; raises on a checksum mismatch
  covtype/
    prep.py              reads raw bytes via _fetch, writes into $OUT (the dataset's cache dir)
    dataset.json
  20ng/  magic/  calhousing/  fmnist/
```

`dataset.json`:

```json
{
  "name": "covtype",
  "files": { "covtype.npz": "<sha256>" },
  "description": "`/data/covtype.npz` holds UCI Covertype (581,012 rows) as `X_num` ...",
  "source": "https://archive.ics.uci.edu/dataset/31/covertype",
  "license": "CC BY 4.0",
  "citation": "Blackard, J. (1998). Covertype. UCI Machine Learning Repository. https://doi.org/10.24432/C50K5N"
}
```

- `files` maps each output path, relative to `/data`, to its sha256. The paths are the current ones (`covtype.npz`, `20ng.npz`, `sklearn/` for the 20 Newsgroups raw-text cache), so existing scripts and `repro.py` artifacts keep working. Across the registry, output names must be unique; a test enforces this. A directory entry is hashed file by file in sorted order.
- `description` is the paragraph agents see. The current text moves here from `_constraints.md`, and the new datasets get descriptions written in the same style.
- The current `sandbox/prep_covtype.py`, `prep_20ng.py` and `prep_extra.py` become `datasets/<name>/prep.py`. `prep_extra.py` splits into `magic`, `calhousing` and `fmnist`. Apart from the output path (`$OUT` instead of `/data`) and the pinned downloads, the processing does not change.

## Pinning

A build counts as reproducible when its inputs, its environment and its outputs are all pinned:

- **Inputs.** Each direct download goes through `fetch(url, sha256)`. Fashion-MNIST URLs point at a fixed commit of `zalandoresearch/fashion-mnist` instead of `master`. The scikit-learn fetchers (`fetch_20newsgroups`, `fetch_california_housing`) may stay, because the pinned scikit-learn version checks its own URL and sha256 (`RemoteFileMetadata`, e.g. figshare `5975967` with checksum `8f1b25…`).
- **Environment.** `sandbox/Dockerfile` becomes `FROM python:3.12.13-slim@sha256:<digest>` plus `pip install -r sandbox/requirements.txt`, with exact `==` pins for every package in the current image's `pip freeze` (numpy 2.5.4, scipy 1.18.1, scikit-learn 1.9.1, sympy 1.14.0 and their dependencies). Those are the versions that built the current `/data`, so existing results stay valid. The image holds no data and is tagged `auto-research-py:5`. The same image builds the datasets (with network) and runs agent code (without).
- **Outputs.** After a build, every file is hashed and compared with `dataset.json`. A mismatch fails the build and deletes the partial output. `bin/datasets build <name> --lock` writes the hashes instead; use it for a new dataset or a deliberate change, and review the resulting diff.

## Cache and build

- **Cache location.** `data/<name>/` at the repo root, gitignored. A dataset counts as built when its directory exists and holds every file in `files`. Hashes are checked when a dataset is built, not each time it is mounted.
- **CLI.**
  - `bin/datasets list` prints each dataset's name, built or not, size and license.
  - `bin/datasets build <name...|--all> [--lock]` builds the named datasets.
  - `bin/datasets verify [name...]` re-hashes built datasets against `dataset.json`.
- **Build container.** `prep.py` runs in `auto-research-py:5` with network on and `datasets/` mounted read-only. It writes into a temp dir that is renamed to `data/<name>/` only after the hashes match, so an interrupted build never leaves a half-built dataset that looks complete.
- **Auto-build.** At run start, the controller builds any opted-in dataset that is missing, the same way [`ensureSandboxImage`](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/sandbox.ts) builds a missing image. If a build fails, the run stops with the build error. It does not fall back to running without the dataset.

## Topic opt-in

- **Storage.** `topic.json` gains `datasets: string[]`. If the field is missing or empty, the topic gets no datasets: opt-in is enforced strictly.
- **Flag.** `bin/research -t "Topic" -d covtype,magic` validates every name against the registry and writes the list to `topic.json`, replacing the previous list. `-d none` clears it. Without `-d`, the stored list is used, so later runs and driver runs need no flag. A topic's datasets can therefore be changed at any time with one command.
- **`run-forever`.** `run-forever -t "Topic" -d ...` passes the list through. A queued brief in `briefs/queue/` may contain a line `Datasets: covtype, magic`, which [src/queue.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/queue.ts) parses. Unknown names reject the brief the same way other validation errors do.
- **Analyst.** The analyst's new-topic decision gains a `datasets` field, validated against the registry in [`validateBrief`](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/brief.ts). The prompt's hard-coded "only two datasets" sentence is replaced by a generated list: one line per registry entry with its name and the first sentence of its description. `seedTopic` in [src/driver.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/driver.ts) writes the list to `topic.json`.
- **Mounting.** `runPython(code, timeoutSec, { datasets })` adds one `-v <repo>/data/<name>/<path>:/data/<path>:ro` per entry in `files`. `makePythonTool` and `focusVerdictTool` in [src/tools.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/tools.ts) get the topic's list from the controller, so harden reruns of `repro.py` see exactly what the agents saw.

## What agents see

- **`_constraints.md`.** It keeps the non-data rules (scale, CPU-only, no torch). The two dataset bullets and the "only two datasets" line are removed.
- **Prompt section.** [src/prompts.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/prompts.ts) adds a `# Sandbox data` section right after the brief. It is generated from the topic's datasets (their `description` paragraphs), or reads "No datasets are mounted; use simulation only." It closes with: "Only these files exist under /data; there is no way to add data from inside a run."
- **Precedence.** Brief text that mentions other datasets is overridden by the generated section, and the section says so in one sentence. Briefs therefore no longer need a data paragraph.

## Migration

Under strict opt-in, existing topics lose `/data` until they opt in again. The mount paths are unchanged, so a single `-d` call restores everything. The table below lists which datasets each topic's ledger, notes and artifacts reference today:

| Topic | Datasets referenced | Command |
|---|---|---|
| allocating-the-synthetic-data-generation-budget | 20ng, covtype | `-d 20ng,covtype` |
| diversity-weighted-synthetic-data | 20ng, covtype | `-d 20ng,covtype` |
| model-collapse-under-recursive-synthetic-retraining-… | 20ng, covtype | `-d 20ng,covtype` |
| privacy-utility-tradeoff-of-differentially-private-synthetic-tabular-data | all five | `-d 20ng,covtype,magic,calhousing,fmnist` |
| when-does-synthetic-minority-oversampling-help-… | 20ng, covtype | `-d 20ng,covtype` |

Other things that must not break:

- **arui.** `TopicMeta` in [ui/arui/models.py](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/ui/arui/models.py) uses `extra="forbid"`, so it needs `datasets: list[str] = []`. Without it, the UI rejects every migrated `topic.json`.
- **Harden artifacts.** `repro.py` files keep their `/data/<file>` paths. A harden run on a topic without the right datasets fails at the verdict's rerun with a missing-file error. That is correct under strict opt-in, and the fix is `-d`.
- **Topic briefs.** Existing briefs keep their old dataset bullets. The generated section overrides them, so no edit is required.

## Non-goals

- `pip --require-hashes`. `==` pins on a digest-pinned base are enough for these packages, and hash pins can be added later without changing anything else.
- Agents adding datasets mid-run. Opting in stays a human (or analyst at topic creation) decision.
- Per-task or per-focus dataset subsets. The unit is the topic.
- Garbage-collecting unused datasets from `data/`.

## Acceptance test

1. `bin/datasets build --all` in a clean checkout produces files whose sha256 match `dataset.json`, and those hashes equal the files in today's `auto-research-py:4` `/data`, checked once while writing the lock. Any file that cannot match, e.g. a nondeterministic pickle inside `sklearn/`, is listed in the PR with the reason.
2. `bin/research -t "<privacy topic>" -d covtype -n 1` stores `["covtype"]`. A `python_run` that loads `/data/covtype.npz` succeeds, and one that loads `/data/magic.npz` fails with file-not-found.
3. Rerunning `harden/fx-a2ce18e2/repro.py` in the new image with `datasets: ["covtype"]` reproduces `repro.out` apart from the timing lines.
4. A topic with no `datasets` gets the "No datasets are mounted" section and an empty `/data`.

## Tests

In `test/datasets.test.ts`, without Docker:

- registry loading, unique output names, and every `dataset.json` field present
- `-d` parsing (`none`, unknown names, replace semantics)
- mount argument construction from `files`, including directory entries
- generated prompt section for zero, one and several datasets
- queue `Datasets:` line parsing
- analyst `datasets` validation
- arui accepting a `topic.json` that has `datasets`

The build and auto-build steps sit behind a function that tests replace with a stub, following `sandboxCheck` in the controller.

## PR plan

| PR | Title | Depends on |
|---|---|---|
| 1 | Opt topics into pinned per-dataset sandboxes | - |

### PR 1: Opt topics into pinned per-dataset sandboxes

**Scope.** Everything in this spec:

- **Registry:** `datasets/` with `_fetch.py` and five `<name>/{prep.py, dataset.json}` entries, moved from `sandbox/prep_*.py` with `prep_extra.py` split into three. The old prep scripts are deleted.
- **Image:** a digest-pinned `sandbox/Dockerfile` and `sandbox/requirements.txt` with no data, tagged `auto-research-py:5`.
- **Build:** `bin/datasets` (`list`, `build [--lock]`, `verify`), plus auto-build at run start.
- **Opt-in:** `topic.json` `datasets`, the `-d` flag on `bin/research` and `run-forever`, the queue `Datasets:` line, and the analyst `datasets` field.
- **Sandbox:** `runPython`'s options object with `datasets`, wired through `makePythonTool` and `focusVerdictTool`.
- **Prompts:** the generated `# Sandbox data` section and the trimmed `_constraints.md`.
- **Other:** `datasets: list[str] = []` in arui `TopicMeta`, `data/` in `.gitignore`, and `test/datasets.test.ts`.

**Rollout.** Before merging, run `bin/datasets build --all` and the migration table's `-d` commands, while no run holds a topic's `.lock`. Old runs keep using `auto-research-py:4` until they exit. `docker image rm auto-research-py:4` is safe once every run that started before the merge has finished.

**Done when.** Acceptance tests 1-4 pass. `npm test` and `npm run typecheck` are clean, and `arui validate` accepts every migrated `topic.json`.

**Size.** About 350 net TypeScript lines plus the moved prep scripts:

- registry and build CLI ~110
- `runPython` mounts and controller wiring ~40
- `topic.json` and `-d` flag ~35
- prompts, constraints and analyst ~45
- driver and queue ~30
- arui ~2
- tests ~100

The pinned Dockerfile, `requirements.txt` and `_fetch.py` add about 40 lines that aren't TypeScript. The lock hashes come from building against the current image, so review stays mechanical.
