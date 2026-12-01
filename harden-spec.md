# Harden runs: preparing one claim for a paper

A harden run takes one verified finding and decides whether it is paper-ready. It judges the claim as written, narrows it as far as the evidence requires, and leaves a reproducible artifact behind. It reuses the focus-mode plumbing (controller epochs, tasks, independent reproduce verifiers, a code-enforced verdict tool). Harden runs are started manually; the driver does not launch them.

## Why focus mode is not enough

Focus mode answers "does this hold?" by building a free-form claim tree. Paper review asks a fixed set of further questions that focus runs skip or answer only by accident. A manual audit of f-d344e117 (KDE DCR membership-inference law) found three issues that two focus runs and four verifiers missed: a stronger attack beats the law exactly where it predicts safety, the closest prior work is in an adjacent field (statistical disclosure control) that Semantic Scholar search never surfaced, and the evidence exists only as scattered `python_run` snippets that no one can rerun as a whole.

## Entry point

```sh
./bin/harden f-d344e117 [-n windows] [-c concurrency]
```

- The topic is inferred from the finding id by scanning `topics/*/ledger.jsonl`. Zero or multiple matches is an error, so there is no `-t`.
- The target must be a computational finding ([`reproducible()`](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/ledger.ts) in ledger.ts) with status `verified`. Free text, gaps, and unverified findings are rejected: those belong to focus mode.
- `bin/harden` is a thin wrapper like [bin/preprint](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/bin/preprint) that calls [src/cli.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/cli.ts) with a `--harden <id>` flag. The flag resolves the topic, then runs the controller exactly as `-f` does, with `focus.mode = "harden"`.
- Rerunning with the same finding id continues the same harden key. Focus entries in `state/focus.json` are keyed by mode and target, so a harden run never reuses an earlier focus run's claim tree on the same finding. Harden keys keep the `fx-` prefix because the ledger schema pins it; the entry's `mode: "harden"` tells them apart.

## Gates

The orchestrator keeps a `## Gates` section in its state instead of a free claim tree. Each gate is phrased so it applies to any computational claim, whether the topic is synthetic data or distributed databases.

| Gate | Question | Typical task |
|---|---|---|
| G1 generalize | Fit or tune once, then predict conditions outside the original range (other data subsets, scales, parameters). Does the claim hold without refitting? | stress, predict |
| G2 alternative | Does the effect survive the strongest competing baseline, attack, or explanation the field would raise? | stress, prior-work |
| G3 leakage | Is anything measured on, or tuned to, the evaluation data (covariates derived from test points, hyperparameters picked on test)? | ablate |
| G4 prior work | Do papers in the claim's field or adjacent fields anticipate it? Searches must use arXiv and Crossref as well as Semantic Scholar. | prior-work |
| G5 mechanism | Is there a derivation, or a mechanistic prediction that was tested and held? | predict |
| G6 artifact | One script regenerates every headline number in the claim with fixed seeds. | artifact |

Each gate line must read `passed (f-…)`, `failed (f-…)`, or carry a scope tag from [`SCOPE_TAGS`](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/focus.ts) (`[needs-full-text]` etc.) with a reason. Cited findings must be settled (verified or refuted), the same rule `focus_verdict` already applies.

Gates are judged against the claim that will be recorded: the original claim if the outcome is `holds`, otherwise the narrowed claim. A G2 failure ("DOMIAS beats DCR above s≈0.5") can therefore be absorbed by narrowing ("the law describes the DCR attack"), after which G2 passes for the narrowed claim and the failing finding goes in `refutedBy`.

## Verdict: `focus_verdict` in harden mode

Harden runs use the existing [`focusVerdictTool`](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/tools.ts) under the same name, so the controller's send-back nudges and lifecycle apply unchanged. It keeps the outcome enum (`holds`, `holds_with_limits` + `narrowedClaim`, `fails`) and the ledger writes, and adds three checks when `focus.mode` is `harden`:

1. Every gate G1-G6 is present and well formed (`parseGates(state)` in [src/focus.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/focus.ts), mirroring `scopeProblems`).
2. `topics/<slug>/harden/<key>/repro.py` exists. The tool runs it in the sandbox (900 s cap), requires exit 0, and saves stdout to `repro.out` next to it.
3. Readiness is computed by code, not chosen by the agent: `ready` is true only if the outcome is `holds` or `holds_with_limits` and all six gates are `passed`.

The tool writes `harden/<key>/gates.json` (`{ outcome, ready, claimId, gates: [{ id, name, status, findings }] }`, status `passed`, `failed`, or `deferred` for scope-tagged gates). The ledger schema does not change.

## New plumbing

- **Literature search.** `arxiv_search` (export.arxiv.org API) and `crossref_search` (api.crossref.org), each returning id, title, year, venue, and a truncated abstract. Sources are recorded as `arXiv:<id>` or `DOI:<doi>`, which Semantic Scholar's paper endpoint resolves, so citation checks keep working through `paper_details`. Both forms resolve through `s2Paper`'s URL-encoded path (checked against the live API). In this version they are offered only in harden runs, to the orchestrator, subagents, and verifiers; verifier calls count toward the novelty search minimum, implemented in [src/lit.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/lit.ts).
- **Artifact task.** One new task kind, `artifact`, defined in the prompts only (no task schema change). Its subagent writes `harden/<key>/repro.py` with the `write` tool (writes are already confined to the topic dir), runs it through `python_run`, and records a finding whose `experiment.results` lists the headline numbers. The script may read only `/data` and must finish within the cap.
- **Run records.** `RunStart.mode` gains `"harden"` in [src/runs.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/runs.ts) and in the arui `RunStart` model ([ui/arui/models.py](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/ui/arui/models.py)), which uses `extra="forbid"` and a `Literal` and would otherwise reject the record. The driver's reconcile step ([`actionOfStart`](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/portfolio.ts) in portfolio.ts) counts a harden run as focus on its finding, not as breadth.
- **Pre-print.** `bin/preprint -k <harden key>` already accepts a focus key. When `gates.json` exists, the prompt gets the gate table, the `ready` flag, and the `repro.out` path, and the writer must flag any headline number that differs from `repro.out`.

## Prompt

`hardenOrchestratorSystem` in [src/prompts.ts](https://sourcegraph.com/github.com/tonyhieu/auto-research/-/blob/main/src/prompts.ts) replaces the claim-tree instructions of `focusOrchestratorSystem` with the gate table. It keeps the task kinds, kill rule, scope tags, and "verdict only on settled findings" rule. The target's existing verdicts are shown, but a gate is not passed by an earlier focus run's finding unless that finding tests the gate's question directly.

## Non-goals

- Driver integration. The driver neither selects claims to harden nor reads `gates.json`.
- Figures, LaTeX, and a simulated reviewer pass.
- Comparing `repro.out` against ledger numbers in code. That is left to the pre-print writer and the human.

## Acceptance test

`./bin/harden f-d344e117` should, without hints, reach the result of the manual audit: G2 fails for the claim as written (a density-ratio attack beats DCR at s ≥ 0.5), G4 cites statistical disclosure control work on additive-noise masking, G3 flags or clears the d_NN circularity, and the run ends with `holds_with_limits` scoped to the DCR attack. `ready` should be false unless G5 produces a derivation of φ(s).

## Size

About 400 net lines, so no PR plan: CLI and topic lookup ~35, gates and verdict tool ~95, search tools ~70, prompts and controller ~70, runs/arui/preprint/driver ~15, tests ~115.
