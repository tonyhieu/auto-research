// datasets list | datasets build <name...|--all> [--lock] | datasets verify [name...]
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { checkNames, DATA_DIR, hashProblems, isBuilt, loadRegistry } from "./datasets.ts";
import { buildDataset } from "./sandbox.ts";

const { positionals, values } = parseArgs({ allowPositionals: true, options: { all: { type: "boolean" }, lock: { type: "boolean" } } });
const [cmd, ...names] = positionals;
const reg = loadRegistry();
const usage = () => {
	console.error("usage: datasets list | datasets build <name...|--all> [--lock] | datasets verify [name...]");
	process.exit(2);
};

try {
	if (cmd === "list") {
		for (const d of reg.values()) {
			const size = isBuilt(d) ? execFileSync("du", ["-sh", join(DATA_DIR, d.name)], { encoding: "utf8" }).split("\t")[0] : "-";
			console.log(`${d.name.padEnd(12)} ${(isBuilt(d) ? "built" : "missing").padEnd(8)} ${size.padEnd(6)} ${d.license}`);
		}
	} else if (cmd === "build") {
		if (!!values.all === names.length > 0) usage();
		for (const n of values.all ? [...reg.keys()] : checkNames(names, reg)) {
			console.log(`building ${n}${values.lock ? " (--lock)" : ""}`);
			process.stdout.write(buildDataset(reg.get(n)!, { lock: values.lock }));
			console.log(`built ${n} -> ${join(DATA_DIR, n)}`);
		}
	} else if (cmd === "verify") {
		let bad = 0;
		for (const n of names.length ? checkNames(names, reg) : [...reg.keys()]) {
			const d = reg.get(n)!;
			if (!isBuilt(d)) {
				// Named datasets must be built; with no names, unbuilt ones are skipped.
				if (names.length) bad++, console.log(`${n}: not built`);
				continue;
			}
			const problems = hashProblems(join(DATA_DIR, n), d.files);
			bad += problems.length ? 1 : 0;
			console.log(problems.length ? `${n}: FAIL\n  ${problems.join("\n  ")}` : `${n}: ok`);
		}
		process.exit(bad ? 1 : 0);
	} else usage();
} catch (e) {
	console.error(e instanceof Error ? e.message : String(e));
	process.exit(1);
}
