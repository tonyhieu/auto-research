# Export: a standalone repro bundle for one hardened claim

`bin/export` turns a finished harden run into a folder that can be handed to group members, attached to a paper as arXiv ancillary files (`anc/`), or archived on Zenodo. The bundle runs on a clean machine with Python and network access. It does not need Docker, this repo, or the sandbox image. It builds on the dataset registry from [dataset-spec.md](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/dataset-spec.md), which supplies pinned prep scripts, output hashes, licenses and citations.

## Why the harden artifact is not enough

[`focusVerdictTool`](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/tools.ts) leaves `harden/<key>/repro.py` and `repro.out` behind, but both assume the sandbox:

- **Data paths.** `repro.py` reads `/data/<file>`, which only exists when `runPython` mounts the topic's datasets from the host cache `data/<name>/`. The preprocessing (column selection, standardization, float32 casts) lives in `datasets/<name>/prep.py`, outside the artifact.
- **Environment.** The Python version, the base image digest and the package pins live in `sandbox/Dockerfile` and `sandbox/requirements.txt`, not next to the script.
- **Output.** `repro.out` is [`runPython`](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/sandbox.ts) output: stdout and stderr merged, clipped at 8000 chars, with timing lines that change on every run.

## Entry point

```sh
./bin/export fx-a2ce18e2 [-o dir] [-l license] [--force] [--no-verify]
```

- The topic is inferred from the harden key by scanning `topics/*/state/focus.json` for an entry with `mode: "harden"` and that key. Zero or multiple matches is an error, the same rule `bin/harden` uses for finding ids.
- Requires `harden/<key>/gates.json` and `repro.py`. If `ready` is false, the tool refuses to export unless `--force` is passed, and the README then states that the claim is not paper-ready.
- `bin/export` is a thin wrapper like [bin/preprint](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/bin/preprint) that calls `src/export.ts`. No LLM is involved, so the same inputs always produce the same bundle.
- Default output is `exports/<slug>/<key>/` plus `exports/<slug>/<key>.tar.gz`. `exports/` is gitignored like `topics/` and `data/`.
- The bundle's code license is MIT unless `-l` names another SPDX id. Dataset licenses come from each `dataset.json` and are listed separately in the README.

## Bundle layout

```text
<key>/
  README.md             claim, gate table, how to run, expected runtime, versions, data licenses and citations
  run.sh                pip install -r requirements.txt; OUT=data python prep/<name>.py for each dataset; check SHA256SUMS; python repro.py > output.txt; diff against expected_output.txt
  requirements.txt      copy of sandbox/requirements.txt
  repro.py              harden/<key>/repro.py with /data paths rewritten to data/
  prep/_fetch.py        copy of datasets/_fetch.py
  prep/<name>.py        copy of datasets/<name>/prep.py for each dataset the repro reads
  expected_output.txt   stdout of repro.py with volatile lines removed
  SHA256SUMS            output hashes from each dataset.json
  Dockerfile            optional route: the sandbox FROM line (version and digest) + requirements + prep
  LICENSE               MIT (or the -l license) for the code
```

All output names are unique across the registry, so every prep script writes straight into one flat `data/` directory, mirroring `/data` in the sandbox. Prep scripts need no rewriting because they already write to `$OUT`.

## Steps

1. **Resolve.** Find the topic and focus entry, then load `gates.json` and the claim finding `gates.claimId` from the ledger (`loadFindings`, [src/ledger.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/ledger.ts)). That finding is the claim the verdict recorded, so a `holds_with_limits` run exports the narrowed claim.
2. **Datasets.**
   - Collect every `/data/<path>` string literal in `repro.py` and map each one to the registry dataset whose `files` contains it.
   - Bundle only those datasets, not every dataset the topic opted into.
   - Fail on a path that no dataset produces.
   - Fail on a dataset missing from the topic's `topic.json` list, because the verdict's rerun could not have read it.
3. **Rewrite paths.**
   - In `repro.py`, replace the quoted prefix `"/data/` (and `'/data/`) with `"data/`.
   - After the rewrite, fail if `/data` still occurs anywhere, e.g. in an f-string or `Path("/data")`.
   - Only string literals change, which keeps the rewrite reviewable in a diff.
4. **Pin.** Copy `sandbox/requirements.txt` as is. Read the `FROM` line (Python version and digest) from `sandbox/Dockerfile` for the bundle Dockerfile and the README. Write `SHA256SUMS` from each bundled `dataset.json`. Everything comes from files in the repo, with no Docker query.
   - **Hash mismatch.** After prep, `run.sh` checks the hashes and warns, rather than failing, on a mismatch. Floating-point preprocessing such as SVD and PCA can differ in the last bits across CPU architectures and BLAS builds. The diff of the repro output is the real check.
5. **Expected output.**
   - **Two sandbox runs.** Run the original `repro.py` in the sandbox twice with the bundled datasets. Capture stdout only, unclipped: `runPython`'s options object gains `clip?: boolean`, next to `datasets`, and the result returns stdout and stderr separately.
   - **Volatile lines.** Lines that differ between the two runs (timings) are dropped. If the runs differ in line count, or more than 10% of lines differ, fail: the script is not deterministic enough to ship.
   - **Result.** The remaining lines become `expected_output.txt`. Stable lines that differ from `repro.out` are printed as a warning, since they mean the artifact or its data changed after the verdict.
6. **Verify** (skipped with `--no-verify`).
   - **Run.** Copy the bundle to a temp dir. Run `sh run.sh` in a fresh container from the sandbox's base image (the same `FROM` digest, without the sandbox layers), with network access and the bundle mounted.
   - **Pass.** Exit 0, and `output.txt` equal to `expected_output.txt` once volatile lines are removed.
   - **Failure.** Print the diff and keep the bundle so it can be inspected.
   - This is the only step that touches the network, and it proves the bundle works without the sandbox image or the host cache.
7. **README.** Generated from a template:
   - finding title and claim text
   - the gate table from `gates.json` (gate, name, status, without finding ids), plus outcome and `ready`
   - a run section (`sh run.sh`, or the Docker route) and the runtime measured in step 6
   - Python and package versions
   - one block per dataset with `source`, `license` and `citation` from its `dataset.json`

   Ledger ids, task ids and agent names are left out because they mean nothing outside the repo.
8. **Pack.** Write the folder and a `.tar.gz` with sorted entries and a fixed mtime, so the same inputs produce the same tarball bytes.

## Prompt change

The artifact subagent note in [src/prompts.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/prompts.ts) gains one rule: print each number with a descriptive label, and no finding ids or "claimed" columns. Comparing `repro.out` with ledger numbers is already the pre-print writer's job ([harden-spec.md](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/harden-spec.md)). Bundles exported from older artifacts, like fx-a2ce18e2, keep their comparison columns until the artifact is regenerated.

## Non-goals

- Comparing claim text numbers with `expected_output.txt`. The pre-print writer and the human do that.
- Exporting findings that have no harden run. Without a `repro.py` there is nothing to package.
- Shipping built data. The bundle rebuilds it with the pinned prep scripts, which avoids redistributing data under its license and keeps the bundle small.
- Uploading to arXiv, GitHub or Zenodo.
- Figures and LaTeX.

## Acceptance test

`./bin/export fx-a2ce18e2`, on a topic opted into `covtype`, produces a bundle with only `prep/covtype.py` and `prep/_fetch.py`. Its `run.sh` passes in a fresh base-image container. Its `expected_output.txt` has every line of `repro.out` except the two timing lines. Its README cites UCI Covertype under CC BY 4.0, shows all six gates passed, and contains no `f-`, `t-` or `fx-` ids.

## Tests

In `test/export.test.ts`, without Docker:

- dataset discovery from `repro.py` literals, the unknown-path error, and the not-opted-in error
- path rewriting and the leftover `/data` error
- volatile-line filtering, including the line-count and 10% failures
- topic lookup by key (zero, one, two matches)
- the `ready: false` refusal without `--force`
- the `FROM` line parsed from the Dockerfile
- README id stripping and citation blocks

The Docker-dependent steps (5, 6) sit behind a function that tests replace with a stub.

## PR plan

| PR | Title | Depends on |
|---|---|---|
| 1 | Add bin/export for harden repro bundles | dataset-spec.md PR 1 |

### PR 1: Add bin/export for harden repro bundles

**Scope.** Everything in this spec:

- `bin/export` and `src/export.ts`: resolve, datasets, rewrite, pin, expected output, verify, README, pack
- the `clip` option and split stdout/stderr in `runPython`
- the artifact prompt rule
- `exports/` in `.gitignore`
- `test/export.test.ts`

**Depends on.** [dataset-spec.md](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/dataset-spec.md) PR 1. Steps 2 and 4 read `datasets/<name>/dataset.json`, `datasets/_fetch.py`, `sandbox/requirements.txt` and the topic's `datasets` list, all of which that PR adds. Step 5 extends the `runPython` options object it introduces.

**Done when.** The acceptance test passes. `npm test` and `npm run typecheck` are clean. Running `./bin/export` twice on the same key gives byte-identical tarballs.

**Size.** About 280 net lines: CLI and resolve ~40, datasets and rewrite ~50, pin and expected output ~40, verify ~40, README template and pack ~50, `runPython` options ~10, tests ~100.
