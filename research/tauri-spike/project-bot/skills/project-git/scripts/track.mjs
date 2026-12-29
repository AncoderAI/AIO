import { readFileSync } from "node:fs";

function requireValid(condition) {
	if (!condition) throw new Error("invalid_input");
}

function identifier(value) {
	return typeof value === "string" && value.trim().length > 0;
}

function oid(value) {
	return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

function summarizeChecks(checks, head) {
	requireValid(Array.isArray(checks));
	const failed = [];
	let pending = false;
	let unknown = checks.length === 0;
	for (const { name, state, head: checkedHead } of checks) {
		requireValid(identifier(name));
		if (checkedHead !== head) {
			unknown = true;
			continue;
		}
		if (state === "failed") failed.push(name);
		else if (state === "pending") pending = true;
		else if (state !== "passed") unknown = true;
	}
	if (failed.length) return { state: "failed", failed };
	if (pending) return { state: "pending", failed };
	return { state: unknown ? "unknown" : "passed", failed };
}

// The host binds the local read to the worktree and supplies independent PR evidence.
export function track({ target, local, remote }) {
	const { workItemId, repositoryId, worktreeId, branch } = target;
	requireValid([workItemId, repositoryId, worktreeId, branch].every(identifier));
	const { head, detached, dirty, changes } = local;
	requireValid(!local.error && (head === null || oid(head)));
	requireValid(
		detached === true
			? local.branch === null && head !== null
			: detached === false && identifier(local.branch),
	);
	const { staged, unstaged, untracked, conflicts } = changes;
	const diff = { staged, unstaged, untracked, conflicts };
	const counts = Object.values(diff);
	requireValid(counts.every((n) => Number.isSafeInteger(n) && n >= 0));
	requireValid(dirty === counts.some(Boolean));

	const snapshot = {
		workItemId, repositoryId, worktreeId, expectedBranch: branch,
		branch: local.branch, head, detached, dirty, changes: diff,
		pr: null,
	};
	if (detached) return { ...snapshot, status: "detached" };
	if (branch !== local.branch) return { ...snapshot, status: "branch_changed" };
	if (!head) return { ...snapshot, status: "unborn" };
	if (remote == null || remote.status === "offline") {
		return { ...snapshot, status: remote == null ? "unknown" : "offline" };
	}
	requireValid(["found", "none"].includes(remote.status));
	if (remote.repositoryId !== repositoryId || remote.branch !== branch || remote.head !== head) {
		return { ...snapshot, status: "mismatch" };
	}
	if (remote.status === "none") return { ...snapshot, status: "none" };

	const { number, state, review, checks, mergeable } = remote;
	requireValid(Number.isSafeInteger(number) && number > 0);
	requireValid(["open", "closed", "merged"].includes(state));
	const decision =
		review?.head === head &&
		["approved", "changes_requested", "required"].includes(review.state)
			? review.state
			: "unknown";
	return {
		...snapshot,
		status: "matched",
		pr: {
			number, state, review: decision,
			ci: summarizeChecks(checks ?? [], head),
			conflicting: state === "open" && typeof mergeable === "boolean" ? !mergeable : null,
		},
	};
}

if (import.meta.main) {
	try {
		requireValid(process.argv.length === 2);
		console.log(JSON.stringify(track(JSON.parse(readFileSync(0, "utf8")))));
	} catch {
		console.log(JSON.stringify({ error: "invalid_input" }));
		process.exitCode = 1;
	}
}
