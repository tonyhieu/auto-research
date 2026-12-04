"""Effective status, novelty, and buckets: a port of applyVerifications in src/ledger.ts (kept in sync by test/fixtures/derivation.json)."""

import re
from datetime import UTC, datetime
from typing import Literal, NamedTuple

from arui.models import Finding, Verification

Check = Literal["citation", "adversarial", "novelty", "reproduce", "proof"]
Bucket = Literal["main", "refuted", "known", "pending"]


class Effective(NamedTuple):
    status: Literal["unverified", "verified", "refuted"]
    novelty: Literal["novel", "known"] | None


def reproducible(f: Finding) -> bool:
    """Only insights get a reproduce check: gaps and literature have nothing to rerun, and derivations get proof instead."""
    return f.kind not in ("gap", "literature", "derivation")


def latest_verdicts(vs: list[Verification]) -> dict[str, dict[str, Verification]]:
    """findingId -> check -> latest verification by ts (ties: later in file wins, as in the stable TS sort)."""
    latest: dict[str, dict[str, Verification]] = {}
    for v in sorted(vs, key=lambda v: v.ts):
        latest.setdefault(v.findingId, {})[v.check] = v
    return latest


def effective(f: Finding, latest: dict[str, Verification] | None) -> Effective:
    """A failed citation, adversarial, reproduce, or proof check refutes; citation and adversarial passing (and reproduce, if recorded; proof, for derivations) verifies."""
    if not latest:
        return Effective(f.status, None)
    m = {c: v.verdict for c, v in latest.items()}
    rep = m.get("reproduce") if reproducible(f) else None
    derivation = f.kind == "derivation"
    proof = m.get("proof") if derivation else None
    if m.get("citation") == "fail" or m.get("adversarial") == "fail" or rep == "fail" or proof == "fail":
        status = "refuted"
    elif m.get("citation") == "pass" and m.get("adversarial") == "pass" and rep in (None, "pass") and (not derivation or proof == "pass"):
        status = "verified"
    else:
        status = f.status
    n = m.get("novelty")
    return Effective(status, "novel" if n == "pass" else "known" if n == "fail" else None)


def apply_verifications(findings: list[Finding], vs: list[Verification]) -> dict[str, Effective]:
    latest = latest_verdicts(vs)
    return {f.id: effective(f, latest.get(f.id)) for f in findings}


CITED = re.compile(r"\bf-[0-9a-f]{8}\b")


def label(e: Effective) -> str:
    return e.status + (f", {e.novelty}" if e.novelty else "")


def citation_changes(text: str, written: datetime, findings: dict[str, Finding], vs: list[Verification], now: dict[str, Effective]) -> dict:
    """Cited findings deleted since, or whose status/novelty differs from what verdicts up to `written` gave."""

    def aware(d: datetime) -> datetime:
        return d if d.tzinfo else d.replace(tzinfo=UTC)

    ids = list(dict.fromkeys(CITED.findall(text)))
    kept = [findings[i] for i in ids if i in findings]
    before = apply_verifications(kept, [v for v in vs if aware(v.ts) <= written])
    deleted = [i for i in ids if i not in findings]
    changed = [{"id": f.id, "was": label(before[f.id]), "now": label(now[f.id])} for f in kept if before[f.id] != now[f.id]]
    return {"cited": len(ids), "deleted": deleted, "changed": changed, "stale": bool(deleted or changed)}


def bucket(e: Effective) -> Bucket:
    if e.status == "refuted":
        return "refuted"
    return "main" if e.novelty == "novel" else "known" if e.novelty == "known" else "pending"


def checks(f: Finding, latest: dict[str, Verification] | None) -> dict[str, str | None]:
    """Latest verdict per check chip; reproduce only for reproducible findings, proof only for derivations."""
    extra: list[Check] = ["reproduce"] if reproducible(f) else ["proof"] if f.kind == "derivation" else []
    names: list[Check] = ["citation", "adversarial", *extra, "novelty"]
    return {c: latest[c].verdict if latest and c in latest else None for c in names}


def superseded(v: Verification, latest: dict[str, dict[str, Verification]]) -> bool:
    return latest.get(v.findingId, {}).get(v.check) is not v


def latest_focus(vs: list[Verification]) -> Verification | None:
    """The most recent verification carrying a focus outcome."""
    focused = sorted((v for v in vs if v.focus), key=lambda v: v.ts)
    return focused[-1] if focused else None


def orchestrator_heading(text: str) -> str | None:
    """First `##` heading line of state/orchestrator.md, the fallback main hypothesis."""
    for line in text.splitlines():
        if line.startswith("## "):
            return line[3:].strip()
    return None
