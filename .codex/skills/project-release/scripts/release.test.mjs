import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function fixture(t) {
	const cwd = mkdtempSync(join(tmpdir(), "aio-release-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	return {
		cwd,
		write: (name, text) => writeFileSync(join(cwd, name), text),
		run: (script, ...args) =>
			spawnSync(
				process.execPath,
				[join(import.meta.dirname, script), ...args],
				{ cwd, encoding: "utf8" },
			),
	};
}

test("progress selects the first unfinished item and rejects missing, duplicate or skipped items", (t) => {
	const { cwd, write, run } = fixture(t);
	mkdirSync(join(cwd, "docs/plans"), { recursive: true });
	const rows = Array.from(
		{ length: 23 },
		(_, i) => "- [x] PB" + String(i + 1).padStart(2, "0") + " item",
	);
	function check(lines) {
		write("docs/plans/project-bot-plan.md", lines.join("\r\n"));
		return run("progress.mjs");
	}
	assert.equal(JSON.parse(check(rows).stdout).next, null);
	rows[22] = "- [ ] PB23 item";
	assert.deepEqual(JSON.parse(check(rows).stdout), {
		completed: 22,
		total: 23,
		next: "PB23",
	});
	assert.notEqual(check(rows.slice(1)).status, 0);
	assert.notEqual(check([rows[1], ...rows.slice(1)]).status, 0);
	rows[1] = "- [ ] PB02 item";
	assert.notEqual(check(rows).status, 0);
});

test("delivery verifies both files and rejects malformed, mixed or tampered packages", (t) => {
	const { write, run } = fixture(t);
	const file = "SHA256SUMS-test-trial.txt";
	const sha = createHash("sha256").update("sample").digest("hex");
	const setup = "AIO_2.1.1_x64-test-trial-setup.exe";
	const portable = setup.replace("setup", "portable");
	function check(...names) {
		write(file, names.map((name) => sha + "  " + name).join("\r\n") + "\r\n");
		return run("verify-delivery.mjs", file);
	}
	write(setup, "sample");
	write(portable, "sample");
	assert.equal(JSON.parse(check(portable, setup).stdout).setup.sha256, sha);
	for (const invalid of [
		setup,
		"../" + portable,
		portable.replace("-trial", ""),
		portable.replace("2.1.1", "2.1.2"),
	]) {
		assert.match(
			check(setup, invalid).stderr,
			/Invalid manifest|inconsistent version/,
		);
	}
	assert.notEqual(check(setup).status, 0);
	write(portable, "changed");
	assert.match(check(setup, portable).stderr, /SHA-256 mismatch/);
});
