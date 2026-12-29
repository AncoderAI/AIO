import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { track } from "./track.mjs";

const head = "a".repeat(40);
const old = "b".repeat(40);
const target = {
	workItemId: "task-1",
	repositoryId: "repo-1",
	worktreeId: "tree-1",
	branch: "feature",
};
const local = {
	branch: target.branch,
	head,
	detached: false,
	dirty: false,
	changes: { staged: 0, unstaged: 0, untracked: 0, conflicts: 0 },
};
const remote = {
	status: "found",
	repositoryId: target.repositoryId,
	branch: target.branch,
	head,
	number: 17,
	state: "open",
	mergeable: true,
	review: { head, state: "approved" },
	checks: [{ head, name: "build", state: "passed" }],
};
const input = { target, local, remote };

test("keeps local conflicts and diff counts separate from PR evidence", () => {
	const changes = { staged: 1, unstaged: 2, untracked: 3, conflicts: 1 };
	const result = track({ ...input, local: { ...local, dirty: true, changes } });
	assert.equal(result.workItemId, target.workItemId);
	assert.equal(result.worktreeId, target.worktreeId);
	assert.equal(result.repositoryId, target.repositoryId);
	assert.deepEqual(result.changes, changes);
	assert.deepEqual(result.pr, {
		number: 17,
		state: "open",
		conflicting: false,
		review: "approved",
		ci: { state: "passed", failed: [] },
	});
});

test("branch switch at the same commit, detached and unborn HEAD invalidate PR data", () => {
	for (const [patch, status] of [
		[{ branch: "other" }, "branch_changed"],
		[{ detached: true, branch: null }, "detached"],
		[{ head: null }, "unborn"],
	]) {
		const result = track({ ...input, local: { ...local, ...patch } });
		assert.equal(result.status, status);
		assert.equal(result.pr, null);
	}
});

test("offline refresh never replays cached success or implies no PR", () => {
	for (const [patch, status] of [
		[{ status: "offline" }, "offline"],
		[{ status: "none" }, "none"],
		[{ repositoryId: "other" }, "mismatch"],
		[{ branch: "other" }, "mismatch"],
		[{ head: old }, "mismatch"],
	]) {
		const result = track({ ...input, remote: { ...remote, ...patch } });
		assert.equal(result.status, status);
		assert.equal(result.pr, null);
		assert.equal(result.head, head);
	}
	assert.equal(track({ target, local }).status, "unknown");
});

test("failed checks win over pending, PR conflict and review remain visible", () => {
	const checks = [
		...remote.checks,
		{ head, name: "slow", state: "pending" },
		{ head, name: "lint", state: "failed" },
	];
	const review = { head, state: "changes_requested" };
	const { pr } = track({ ...input, remote: { ...remote, checks, review, mergeable: false } });
	assert.deepEqual(pr.ci, { state: "failed", failed: ["lint"] });
	assert.equal(pr.conflicting, true);
	assert.equal(pr.review, "changes_requested");
});

test("missing or stale evidence cannot approve the current commit", () => {
	for (const checks of [[], undefined, [{ head: old, name: "lint", state: "passed" }]]) {
		const review = { head: old, state: "approved" };
		const { pr } = track({ ...input, remote: { ...remote, checks, review } });
		assert.equal(pr.ci.state, "unknown");
		assert.equal(pr.review, "unknown");
	}
});

test("only an explicit merged state reports a merge", () => {
	for (const state of ["closed", "merged"]) {
		const { pr } = track({ ...input, remote: { ...remote, state } });
		assert.equal(pr.state, state);
		assert.equal(pr.conflicting, null);
	}
});

test("CLI rejects malformed input and failed local reads without echoing payloads", () => {
	for (const payload of [
		"private",
		JSON.stringify({ ...input, local: { error: "git_failed" } }),
		JSON.stringify({ ...input, local: { ...local, dirty: true } }),
	]) {
		const result = spawnSync(process.execPath, [join(import.meta.dirname, "track.mjs")], {
			input: payload,
			encoding: "utf8",
		});
		assert.equal(result.status, 1);
		assert.equal(result.stderr, "");
		assert.deepEqual(JSON.parse(result.stdout), { error: "invalid_input" });
	}
});
