import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const script = join(import.meta.dirname, "status.mjs");

function fixture(t) {
	const cwd = mkdtempSync(join(tmpdir(), "project-git-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (/^GIT_/i.test(key)) delete env[key];
	}
	env.GIT_CONFIG_NOSYSTEM = "1";
	env.GIT_CONFIG_GLOBAL = join(cwd, "absent");
	const git = (...args) =>
		execFileSync(
			"git",
			[
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=test@example.invalid",
				...args,
			],
			{ cwd, env, encoding: "utf8" },
		).trim();
	function check(args = [], exit = 0, options = {}) {
		const result = spawnSync(process.execPath, [script, ...args], {
			cwd,
			env,
			encoding: "utf8",
			...options,
		});
		assert.equal(result.status, exit, result.stderr + result.stdout);
		assert.equal(result.stderr, "");
		return JSON.parse(result.stdout);
	}
	const write = (name, value) => writeFileSync(join(cwd, name), value);
	return { cwd, git, check, write, env };
}

test("rejects arguments and never discovers a parent repository", (t) => {
	const { cwd, git, check } = fixture(t);
	assert.deepEqual(check([], 1), { error: "not_repository" });
	git("init", "-q", "-b", "main");
	const child = join(cwd, "child");
	mkdirSync(child);
	assert.deepEqual(check([], 1, { cwd: child }), { error: "not_repository" });
	assert.deepEqual(check([child], 1), { error: "unexpected_arguments" });
});

test("reports unborn, clean, detached and mixed changes without paths", (t) => {
	const { cwd, git, check, write, env } = fixture(t);
	git("init", "-q", "-b", "main");
	const clean = {
		branch: "main",
		head: null,
		detached: false,
		dirty: false,
		changes: { staged: 0, unstaged: 0, untracked: 0, conflicts: 0 },
	};
	assert.deepEqual(check(), clean);
	write("tracked", "base");
	git("add", "tracked");
	git("commit", "-qm", "base");
	const head = git("rev-parse", "HEAD");
	assert.deepEqual(
		check([], 0, {
			env: {
				...env,
				GIT_DIR: join(cwd, "missing"),
				GIT_INDEX_FILE: join(cwd, "wrong-index"),
			},
		}),
		{ ...clean, head },
	);
	git("checkout", "-q", "--detach");
	const detached = { ...clean, branch: null, detached: true, head };
	assert.deepEqual(check(), detached);
	write("tracked", "staged");
	git("add", "tracked");
	write("tracked", "unstaged");
	write("private name", "private content");
	const before = git("write-tree");
	assert.deepEqual(check(), {
		...detached,
		dirty: true,
		changes: { staged: 1, unstaged: 1, untracked: 1, conflicts: 0 },
	});
	assert.equal(git("write-tree"), before);
});

test("counts an unresolved merge once", (t) => {
	const { git, check, write } = fixture(t);
	git("init", "-q", "-b", "main");
	for (const branch of ["base", "side", "main"]) {
		if (branch === "side") git("checkout", "-qb", "side");
		if (branch === "main") git("checkout", "-q", "main");
		write("file", branch);
		git("add", "file");
		git("commit", "-qm", branch);
	}
	assert.throws(() => git("merge", "side"));
	assert.deepEqual(check().changes, {
		staged: 0,
		unstaged: 0,
		untracked: 0,
		conflicts: 1,
	});
});
