import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

function status() {
	if (process.argv.length > 2) return { error: "unexpected_arguments" };
	if (!existsSync(".git")) return { error: "not_repository" };

	// Inherited Git overrides must not redirect the check to another worktree.
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (/^GIT_/i.test(key)) delete env[key];
	}
	env.GIT_ALLOW_PROTOCOL = "";
	env.GIT_NO_LAZY_FETCH = "1";
	const result = spawnSync(
		"git",
		[
			"--git-dir=.git",
			"--work-tree=.",
			"--no-optional-locks",
			"-c",
			"core.fsmonitor=false",
			"-c",
			"core.untrackedCache=false",
			"status",
			"--porcelain=v2",
			"--branch",
			"--no-ahead-behind",
			"--no-renames",
			"--ignore-submodules=dirty",
			"--untracked-files=all",
			"-z",
		],
		{ env, encoding: "utf8", windowsHide: true },
	);
	if (result.status !== 0) return { error: "git_failed" };

	const changes = { staged: 0, unstaged: 0, untracked: 0, conflicts: 0 };
	let branch;
	let head;
	for (const record of result.stdout.split("\0")) {
		if (record.startsWith("# branch.head ")) branch = record.slice(14);
		if (record.startsWith("# branch.oid ")) head = record.slice(13);
		if (record.startsWith("? ")) changes.untracked++;
		if (record.startsWith("u ")) changes.conflicts++;
		if (record.startsWith("1 ")) {
			if (record[2] !== ".") changes.staged++;
			if (record[3] !== ".") changes.unstaged++;
		}
	}
	if (!branch || !head) return { error: "git_failed" };
	const detached = branch === "(detached)";
	return {
		branch: detached ? null : branch,
		head: head === "(initial)" ? null : head,
		detached,
		dirty: Object.values(changes).some(Boolean),
		changes,
	};
}

const report = status();
console.log(JSON.stringify(report));
if (report.error) process.exitCode = 1;
