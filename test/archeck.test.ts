import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runPython, SANDBOX_IMAGE } from "../src/sandbox.ts";
import { REPO_ROOT } from "../src/topic.ts";

/** The helper's own tests need sympy/scipy/mpmath, so they run in the sandbox image; skipped until it is built. */
const imageBuilt = (() => {
	try {
		execFileSync("docker", ["image", "inspect", SANDBOX_IMAGE], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

test("sandbox/archeck.py unit tests pass in the sandbox image", { skip: !imageBuilt && `${SANDBOX_IMAGE} not built` }, async () => {
	const r = await runPython(readFileSync(join(REPO_ROOT, "sandbox", "test_archeck.py"), "utf8"), 120, { clip: false });
	assert.equal(r.exitCode, 0, r.output);
	assert.match(r.stderr, /^OK$/m);
});
