"""archeck unit tests; run in the sandbox image by test/archeck.test.ts (archeck is on PYTHONPATH there)."""

import contextlib
import io
import unittest

import mpmath
import sympy

import archeck


def run(fn, *args, **kw):
    """Call an archeck check with fresh results; returns (ok, printed line)."""
    archeck._results.clear()
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        ok = fn(*args, **kw)
    return ok, out.getvalue().strip()


class Identity(unittest.TestCase):
    def test_true_identity_passes_symbolically(self):
        ok, line = run(archeck.identity, "I1", "(x + y)**2", "x**2 + 2*x*y + y**2", ["x", "y"])
        self.assertTrue(ok)
        self.assertRegex(line, r"^CHECK I1 identity PASS  ")

    def test_assumptions_reach_simplify(self):
        ok, line = run(archeck.identity, "I2", "sqrt(h**2)", "h", ["h"], {"h": {"positive": True}})
        self.assertTrue(ok, line)

    def test_false_identity_fails(self):
        ok, line = run(archeck.identity, "I3", "sin(x)**2", "1 - cos(x)", ["x"])
        self.assertFalse(ok)
        self.assertRegex(line, r"^CHECK I3 identity FAIL  ")

    def test_numeric_fallback_is_marked(self):
        # simplify cannot close this one, but it holds for positive x.
        x = sympy.Symbol("x", positive=True)
        lhs = sympy.polylog(2, -x) + sympy.polylog(2, -1 / x)
        rhs = -sympy.pi**2 / 6 - sympy.log(x) ** 2 / 2
        ok, line = run(archeck.identity, "I4", lhs, rhs, [x])
        self.assertTrue(ok, line)
        self.assertRegex(line, r"^CHECK I4 identity PASS-NUMERIC  ")


class Search(unittest.TestCase):
    def test_true_inequality_passes(self):
        # AM-GM: (a + b)/2 - sqrt(ab) >= 0.
        ok, line = run(archeck.search, "C1", lambda p: (p["a"] + p["b"]) / 2 - (p["a"] * p["b"]) ** 0.5, {"a": (1e-3, 1e3), "b": (1e-3, 1e3)}, log=("a", "b"))
        self.assertTrue(ok, line)
        self.assertRegex(line, r"^CHECK C1 search PASS  min_gap=")

    def test_false_inequality_is_found(self):
        # log(1 + x) >= x fails for every x > 0; the minimum is at the far edge.
        ok, line = run(archeck.search, "C2", lambda p: __import__("math").log1p(p["x"]) - p["x"], {"x": (0.0, 5.0)})
        self.assertFalse(ok)
        self.assertRegex(line, r"^CHECK C2 search FAIL  min_gap=-3\.2\d* at \{x: 5\}")

    def test_interior_counterexample_is_found(self):
        # Negative only in a narrow well around x = 0.7.
        ok, line = run(archeck.search, "C3", lambda p: (p["x"] - 0.7) ** 2 - 1e-4, {"x": (0.0, 1.0)})
        self.assertFalse(ok, line)


class Certify(unittest.TestCase):
    def test_known_bound_certifies(self):
        # exp(x) >= 1 + x + x^2/2 on [0.25, 3] (strict there, so intervals can close it).
        ok, line = run(archeck.certify, "B1", lambda p: mpmath.iv.exp(p["x"]) - 1 - p["x"] - p["x"] ** 2 / 2, {"x": (0.25, 3)})
        self.assertTrue(ok, line)
        self.assertRegex(line, r"^CHECK B1 certify PASS  boxes=\d+ min_lower=")

    def test_two_parameter_bound_certifies(self):
        # x^2 + y^2 >= 2xy on a box.
        ok, line = run(archeck.certify, "B2", lambda p: (p["x"] - p["y"]) ** 2, {"x": (-1, 1), "y": (-1, 1)})
        self.assertTrue(ok, line)

    def test_false_bound_fails(self):
        ok, line = run(archeck.certify, "B3", lambda p: p["x"] - 0.5, {"x": (0, 1)})
        self.assertFalse(ok)
        self.assertRegex(line, r"^CHECK B3 certify FAIL  gap < 0 on ")

    def test_undecidable_bound_stops_at_max_boxes(self):
        # x - x has an interval lower bound below 0 on every box (dependency problem).
        ok, line = run(archeck.certify, "B4", lambda p: p["x"] - p["x"], {"x": (0, 1)}, max_boxes=64)
        self.assertFalse(ok)
        self.assertIn("undecided after 64 boxes", line)


class Done(unittest.TestCase):
    def exit_code(self):
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as e:
            archeck.done()
        return e.exception.code

    def test_exit_codes(self):
        archeck._results[:] = [("I1", "PASS"), ("C1", "PASS")]
        self.assertEqual(self.exit_code(), 0)
        archeck._results[:] = [("I1", "PASS"), ("C1", "FAIL")]
        self.assertEqual(self.exit_code(), 1)
        archeck._results[:] = []
        self.assertEqual(self.exit_code(), 1, "no checks is a failure")


if __name__ == "__main__":
    unittest.main()
