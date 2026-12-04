"""Check helpers for derivation findings. Each call prints one `CHECK <id> <type> <status>  <detail>` line; done() exits 1 if any failed.

Only `identity` PASS (symbolic) and `certify` PASS are certified; PASS-NUMERIC and `search` are evidence.
"""

import heapq
import math
import random
import sys

import mpmath
import numpy as np
import sympy
from scipy.optimize import minimize

_results: list[tuple[str, str]] = []


def _emit(id, kind, status, detail):
    _results.append((id, status))
    print(f"CHECK {id} {kind} {status}  {detail}", flush=True)
    return status != "FAIL"


def identity(id, lhs, rhs, symbols, assumptions={}):
    """lhs == rhs: sympy simplify, else 50 random 50-digit evaluations. `assumptions` maps a symbol name to sympy flags."""
    syms = {}
    for s in symbols:
        name = s if isinstance(s, str) else s.name
        syms[name] = sympy.Symbol(name, **assumptions.get(name, {})) if isinstance(s, str) else s
    lhs, rhs = (sympy.sympify(x, locals=syms) for x in (lhs, rhs))
    expr = f"{lhs} == {rhs}"
    diff = lhs - rhs
    if sympy.simplify(diff) == 0:
        return _emit(id, "identity", "PASS", expr)
    rng = random.Random(0)
    evaluated = 0
    for _ in range(50):
        # Positive symbols sample (0, 10]; others [-10, 10].
        point = {v: sympy.Float(rng.uniform(1e-3 if v.is_positive or v.is_nonnegative else -10, 10), 50) for v in syms.values()}
        try:
            d = complex(diff.evalf(50, subs=point))
            scale = 1 + abs(complex(lhs.evalf(50, subs=point)))
        except (TypeError, ValueError, ZeroDivisionError):
            continue
        if not (math.isfinite(d.real) and math.isfinite(d.imag)):
            continue
        evaluated += 1
        if abs(d) > 1e-30 * scale:
            return _emit(id, "identity", "FAIL", f"{expr}; differs by {abs(d):.3g} at {_fmt(point)}")
    if evaluated < 25:
        return _emit(id, "identity", "FAIL", f"{expr}; simplify inconclusive and only {evaluated}/50 points evaluated")
    return _emit(id, "identity", "PASS-NUMERIC", f"{expr}; {evaluated} points agree to 30 digits")


def search(id, gap, bounds, starts=64, tol=1e-9, log=()):
    """gap(params) >= -tol over the box `bounds` ({name: (lo, hi)}): multi-start L-BFGS-B; `log` names params searched in log space."""
    names = list(bounds)
    to_x = lambda p: np.array([math.log(p[n]) if n in log else p[n] for n in names])  # noqa: E731
    lo = to_x({n: bounds[n][0] for n in names})
    hi = to_x({n: bounds[n][1] for n in names})
    params = lambda x: {n: (math.exp(v) if n in log else float(v)) for n, v in zip(names, x)}  # noqa: E731
    bad = []

    def f(x):
        g = float(gap(params(np.clip(x, lo, hi))))
        if not math.isfinite(g):
            bad.append(params(x))
            return 1e300
        return g

    rng = np.random.default_rng(0)
    # Corners first when there are few enough: boundary cases are where bounds usually break.
    corners = [np.where([(i >> k) & 1 for k in range(len(names))], hi, lo) for i in range(2 ** len(names))] if len(names) <= 6 else []
    best_g, best_x = math.inf, lo
    for x0 in corners + [lo + (hi - lo) * rng.random(len(names)) for _ in range(starts)]:
        r = minimize(f, x0, method="L-BFGS-B", bounds=list(zip(lo, hi)))
        for x, g in ((x0, f(x0)), (r.x, r.fun)):
            if g < best_g:
                best_g, best_x = float(g), np.clip(x, lo, hi)
    if bad:
        return _emit(id, "search", "FAIL", f"gap not finite at {_fmt(bad[0])}")
    status = "PASS" if best_g >= -tol else "FAIL"
    return _emit(id, "search", status, f"min_gap={best_g:.3g} at {_fmt(params(best_x))}")


def certify(id, gap_iv, bounds, max_boxes=1 << 14):
    """Lower bound of gap_iv({name: mpmath.iv interval}) >= 0 on every sub-box of `bounds`, bisecting the worst box first.

    A gap that touches 0 inside the box rarely certifies (interval overestimation); certify a strict margin instead."""
    names = list(bounds)
    boxes, min_lower, undecided = 0, mpmath.inf, []

    def push(box):
        nonlocal boxes, min_lower
        boxes += 1
        g = mpmath.iv.mpf(gap_iv({n: mpmath.iv.mpf([lo, hi]) for n, (lo, hi) in zip(names, box)}))
        lower, upper = mpmath.mpf(g.a.a), mpmath.mpf(g.b.b)
        if lower >= 0:
            min_lower = min(min_lower, lower)
        elif upper < 0:
            return box
        else:
            heapq.heappush(undecided, (lower if lower == lower else -mpmath.inf, boxes, box))

    bad = push([(mpmath.mpf(lo), mpmath.mpf(hi)) for lo, hi in bounds.values()])
    while undecided and not bad:
        if boxes >= max_boxes:
            return _emit(id, "certify", "FAIL", f"undecided after {max_boxes} boxes")
        _, _, box = heapq.heappop(undecided)
        k = max(range(len(box)), key=lambda i: box[i][1] - box[i][0])
        lo, hi = box[k]
        mid = (lo + hi) / 2
        bad = push(box[:k] + [(lo, mid)] + box[k + 1 :]) or push(box[:k] + [(mid, hi)] + box[k + 1 :])
    if bad:
        return _emit(id, "certify", "FAIL", f"gap < 0 on {_fmt(dict(zip(names, bad)))}")
    return _emit(id, "certify", "PASS", f"boxes={boxes} min_lower={mpmath.nstr(min_lower, 3)}")


def done():
    """Print a summary and exit 1 if any check failed or none ran."""
    failed = [i for i, s in _results if s == "FAIL"]
    print(f"SUMMARY checks={len(_results)} failed={','.join(failed) or 'none'}", flush=True)
    sys.exit(1 if failed or not _results else 0)


def _num(v):
    return f"[{_num(v[0])}, {_num(v[1])}]" if isinstance(v, tuple) else f"{float(v):.4g}"


def _fmt(p):
    return "{" + ", ".join(f"{k}: {_num(v)}" for k, v in p.items()) + "}"
