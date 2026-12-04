import json
import os
from datetime import UTC, datetime

import pytest
from fastapi.testclient import TestClient
from test_models import FINDING, PAPER, VERIFICATION

from arui.server import create_app
from arui.store import Store

SLUG = "demo"
REPORT = "2026-11-09T0400-w1.md"
F2 = {**FINDING, "id": "f-22222222", "title": "Second finding title", "sources": ["f-89abcdef", "f-deadbeef"], "taskId": "t-00000001"}
F2["experiment"] = {"setup": "Seeds 0-4, n=200, logistic regression on the cached embeddings.", "results": "| seed | acc |\n|---|---|\n| 0 | 0.8 |"}


def v(i, fid, check, verdict, ts, **kw):
    return {**VERIFICATION, "id": f"v-{i:08x}", "findingId": fid, "check": check, "verdict": verdict, "ts": ts, **kw}


def jsonl(*records):
    return "".join(json.dumps(r) + "\n" for r in records)


@pytest.fixture
def topics(tmp_path):
    t = tmp_path / SLUG
    for d in ("tasks", "notes", "reports", "state"):
        (t / d).mkdir(parents=True)
    (t / "ledger.jsonl").write_text(jsonl(FINDING, F2) + '{"id":"f-legacy","claim":"old"}\n{trunc')
    (t / "verifications.jsonl").write_text(
        jsonl(
            v(1, "f-89abcdef", "citation", "pass", "2026-11-09T04:00:00Z"),
            v(2, "f-89abcdef", "adversarial", "fail", "2026-11-09T04:01:00Z"),
            v(3, "f-89abcdef", "adversarial", "pass", "2026-11-09T04:02:00Z"),
            v(4, "f-89abcdef", "novelty", "pass", "2026-11-09T04:03:00Z"),
            v(5, "f-22222222", "citation", "fail", "2026-11-09T04:04:00Z"),
        )
    )
    (t / "topic.json").write_text(json.dumps({"slug": SLUG, "title": "Demo Topic", "created": "2026-11-01T00:00:00Z"}))
    (t / "papers.jsonl").write_text(jsonl({"paperId": PAPER, "title": "Old title"}, {"paperId": PAPER, "title": "Paper Title", "year": 2024}))
    (t / "tasks" / "t-00000001.json").write_text(
        json.dumps({"id": "t-00000001", "created": "2026-11-01T00:00:00Z", "title": "Look into it", "description": "d", "status": "done"})
    )
    (t / "notes" / "t-00000001.md").write_text("# Note\n\nAbout f-89abcdef.")
    (t / "reports" / "r1.md").write_text("report")
    # Written between f-89abcdef's adversarial fail (04:01) and pass (04:02): refuted then, verified and novel now.
    (t / "reports" / REPORT).write_text("Cites f-89abcdef, f-22222222 and f-deadbeef.")
    stamp = datetime(2026, 11, 9, 4, 1, 30, tzinfo=UTC).timestamp()
    os.utime(t / "reports" / REPORT, (stamp, stamp))
    (t / "reports" / "r1.html").write_text("<p>report</p>")
    (t / "brief.md").write_text("brief")
    (t / "state" / "orchestrator.md").write_text("# Orchestrator state: Demo Topic\n\n## Status: exploring weighting\n")
    (t / "state" / "focus-fx-00000001.md").write_text("# Focus state")
    (t / "state" / "focus-fx-00000001.prev.md").write_text("old")
    (tmp_path / ".ui").mkdir()  # server's own dir; no ledger, so not a topic
    return tmp_path


@pytest.fixture
def client(topics):
    return TestClient(create_app(Store(topics)))


def test_topic_list(client):
    [t] = client.get("/api/topics").json()
    assert t["slug"] == SLUG and t["title"] == "Demo Topic"
    assert t["counts"] == {"main": 1, "refuted": 1, "known": 0, "pending": 0, "total": 2}
    assert t["invalidLines"] == 2
    assert t["run"] == {"state": "idle", "last": None}


def test_topic_view(client):
    t = client.get(f"/api/topics/{SLUG}").json()
    rows = {r["id"]: r for r in t["findings"]}
    assert rows["f-89abcdef"]["bucket"] == "main" and rows["f-89abcdef"]["status"] == "verified"
    assert rows["f-89abcdef"]["checks"] == {"citation": "pass", "adversarial": "pass", "reproduce": None, "novelty": "pass"}
    assert rows["f-22222222"]["bucket"] == "refuted"
    assert rows["f-22222222"]["title"] == {"md": "Second finding title", "html": "Second finding title"}
    assert t["mainHypothesis"]["focusKey"] is None and "exploring weighting" in t["mainHypothesis"]["claim"]["html"]


def test_main_hypothesis_from_focus_outcome(client, topics):
    focus = {"key": "fx-00000001", "outcome": "holds_with_limits", "narrowedFindingId": "f-22222222"}
    with open(topics / SLUG / "verifications.jsonl", "a") as f:
        f.write(jsonl(v(6, "f-89abcdef", "adversarial", "pass", "2026-11-10T00:00:00Z", focus=focus)))
    m = client.get(f"/api/topics/{SLUG}").json()["mainHypothesis"]
    assert m["findingId"] == "f-22222222" and m["focusKey"] == "fx-00000001" and m["outcome"] == "holds_with_limits"
    assert m["claim"]["md"] == F2["claim"]


def test_harden_gates_and_repro_out(client, topics):
    key = "fx-00000002"
    t = topics / SLUG
    (t / "state" / "focus.json").write_text(
        json.dumps([{"key": key, "target": "f-89abcdef", "findingId": "f-89abcdef", "started": "2026-11-10T00:00:00Z", "mode": "harden"}])
    )
    gates = [
        {"id": f"G{i}", "name": n, "status": "passed", "findings": ["f-22222222"]}
        for i, n in enumerate(["generalize", "alternative", "leakage", "prior-work", "mechanism", "artifact"], 1)
    ]
    gates[4]["status"] = "deferred"
    (t / "harden" / key).mkdir(parents=True)
    (t / "harden" / key / "gates.json").write_text(json.dumps({"outcome": "holds", "ready": False, "claimId": "f-89abcdef", "gates": gates}))
    (t / "harden" / key / "repro.out").write_text("AUC 0.91\n")
    with open(t / "verifications.jsonl", "a") as f:
        f.write(jsonl(v(6, "f-89abcdef", "adversarial", "pass", "2026-11-10T00:00:00Z", focus={"key": key, "outcome": "holds"})))
    m = client.get(f"/api/topics/{SLUG}").json()["mainHypothesis"]
    assert m["harden"] is True and m["gates"]["ready"] is False and m["gates"]["reproOut"] is True
    assert [g["status"] for g in m["gates"]["gates"]][4] == "deferred"
    d = client.get(f"/api/topics/{SLUG}/findings/f-89abcdef").json()
    assert d["verifications"][0]["harden"] is True and d["verifications"][1]["harden"] is False
    assert client.get(f"/api/topics/{SLUG}/harden/{key}/repro.out").text == "AUC 0.91\n"
    assert client.get(f"/api/topics/{SLUG}/harden/fx-99999999/repro.out").status_code == 404, "only known harden keys"
    assert client.get(f"/api/topics/{SLUG}/harden/..%2F..%2Fledger.jsonl/repro.out").status_code == 404


def test_finding_detail(client):
    d = client.get(f"/api/topics/{SLUG}/findings/f-22222222").json()
    assert d["task"] == {"id": "t-00000001", "title": "Look into it", "notePath": "notes/t-00000001.md"}
    assert d["references"] == [{"id": "f-89abcdef", "removed": False}, {"id": "f-deadbeef", "removed": True}]
    assert d["papers"] == []
    assert "<table>" in d["experiment"]["results"]["html"]
    d = client.get(f"/api/topics/{SLUG}/findings/f-89abcdef").json()
    assert d["referencedBy"] == ["f-22222222"]
    assert d["papers"] == [{"id": PAPER, "title": "Paper Title", "year": 2024}]
    assert [x["id"] for x in d["verifications"]] == ["v-00000004", "v-00000003", "v-00000002", "v-00000001"]
    assert [x["superseded"] for x in d["verifications"]] == [False, False, True, False]
    assert d["task"] is None and d["experiment"] is None
    assert client.get(f"/api/topics/{SLUG}/findings/f-00000000").status_code == 404


def test_derivation_detail_shows_assumptions_and_steps(client, topics):
    proof = {
        "assumptions": [{"id": "A1", "type": "regime", "statement": "Bandwidth $h$ is at least 0.3."}],
        "steps": "1. Expand the gap, algebra.\n2. Bound it below, by A1.",
    }
    with open(topics / SLUG / "ledger.jsonl", "a") as f:
        f.write("\n" + jsonl({**FINDING, "id": "f-44444444", "kind": "derivation", "status": "unverified", "proof": proof}))
    d = client.get(f"/api/topics/{SLUG}/findings/f-44444444").json()
    assert [(a["id"], a["type"]) for a in d["proof"]["assumptions"]] == [("A1", "regime")]
    assert "<ol>" in d["proof"]["steps"]["html"]
    assert d["checks"] == {"citation": None, "adversarial": None, "proof": None, "novelty": None}
    assert client.get(f"/api/topics/{SLUG}/findings/f-89abcdef").json()["proof"] is None


def test_docs(client):
    docs = client.get(f"/api/topics/{SLUG}/docs").json()
    assert [(d["group"], d["name"]) for d in docs] == [
        ("notes", "t-00000001.md"),
        ("reports", REPORT),
        ("reports", "r1.md"),
        ("state", "focus-fx-00000001.md"),
        ("brief", "brief.md"),
    ]
    note = client.get(f"/api/topics/{SLUG}/docs/notes/t-00000001.md").json()
    assert note["md"].startswith("# Note") and 'data-finding="f-89abcdef"' in note["html"]
    for path in (
        "state/orchestrator.md",
        "state/focus-fx-00000001.prev.md",
        "reports/r1.html",
        "notes/..%2Fbrief.md",
        "brief/other.md",
        "tasks/t-00000001.json",
    ):
        assert client.get(f"/api/topics/{SLUG}/docs/{path}").status_code == 404, path


def test_unknown_topic(client):
    assert client.get("/api/topics/.ui").status_code == 404
    assert client.get("/api/topics/nope/docs").status_code == 404


def test_runs_fold_and_status(client, topics):
    t = topics / SLUG
    start = {"event": "start", "ts": "2026-11-09T00:00:00Z", "mode": "breadth", "windows": 1, "concurrency": 3, "log": "logs/x.log", "origin": "cli"}
    (t / "state" / "runs.jsonl").write_text(
        jsonl(
            {**start, "runId": "r-00000001", "pid": 999999999},
            {"event": "end", "runId": "r-00000001", "ts": "2026-11-09T01:00:00Z", "exitCode": 0, "reason": "complete", "findings": 2},
            {**start, "runId": "r-00000002", "pid": 999999998},
            {**start, "runId": "r-00000003", "pid": os.getpid(), "mode": "focus", "focusKey": "fx-00000001"},
        )
        + "{trunc"
    )
    runs = client.get(f"/api/topics/{SLUG}/runs").json()
    assert [(r["runId"], r["reason"]) for r in runs] == [("r-00000003", "lost"), ("r-00000002", "lost"), ("r-00000001", "complete")]
    assert client.get("/api/topics").json()[0]["run"]["last"]["runId"] == "r-00000003"
    (t / ".lock").write_text(str(os.getpid()))
    runs = client.get(f"/api/topics/{SLUG}/runs").json()
    assert runs[0]["reason"] is None and runs[0]["running"] and runs[1]["reason"] == "lost"
    run = client.get("/api/topics").json()[0]["run"]
    assert run["state"] == "running" and run["pid"] == os.getpid() and run["start"]["focusKey"] == "fx-00000001"


def test_reloads_after_append(client, topics):
    assert client.get(f"/api/topics/{SLUG}").json()["counts"]["total"] == 2
    with open(topics / SLUG / "ledger.jsonl", "a") as f:
        f.write("\n" + jsonl({**FINDING, "id": "f-33333333"}))
    assert client.get(f"/api/topics/{SLUG}").json()["counts"]["total"] == 3


def test_serves_static_app(client):
    r = client.get("/")
    assert r.status_code == 200 and '<script type="module" src="/app.js">' in r.text
    assert "javascript" in client.get("/app.js").headers["content-type"]
    assert client.get("/app.css").status_code == 200
    assert client.get("/api/topics").status_code == 200
    assert client.get("/api/nope").status_code == 404  # not index.html


def test_report_citations_flag_changed_and_deleted(client):
    docs = {d["name"]: d for d in client.get(f"/api/topics/{SLUG}/docs").json()}
    assert docs[REPORT]["stale"] is True and docs["r1.md"]["stale"] is False and "stale" not in docs["t-00000001.md"]
    d = client.get(f"/api/topics/{SLUG}/docs/reports/{REPORT}").json()
    assert d["citations"] == {
        "cited": 3,
        "deleted": ["f-deadbeef"],
        # f-22222222's citation fail (04:04) also came after the report.
        "changed": [{"id": "f-89abcdef", "was": "refuted", "now": "verified, novel"}, {"id": "f-22222222", "was": "verified", "now": "refuted"}],
        "stale": True,
    }
    assert 'data-status="verified"' in d["html"] and 'data-status="deleted"' in d["html"]
    assert "citations" not in client.get(f"/api/topics/{SLUG}/docs/notes/t-00000001.md").json()
