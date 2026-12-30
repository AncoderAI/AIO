import { readFileSync } from "node:fs";

const plan = readFileSync("docs/plans/project-bot-plan.md", "utf8");
const rows = [...plan.matchAll(/^- \[([ x])\] PB(\d+) /gm)];
const total = 23;
if (
	rows.length !== total ||
	rows.some(([, , id], i) => id !== String(i + 1).padStart(2, "0"))
) {
	throw new Error("Expected PB01 through PB23 exactly once in order");
}
const next = rows.find(([, mark]) => mark === " ");
const completed = next ? rows.indexOf(next) : total;
if (rows.slice(completed).some(([, mark]) => mark === "x")) {
	throw new Error("Completed item after an unfinished prerequisite");
}
console.log(
	JSON.stringify({ completed, total, next: next ? "PB" + next[2] : null }),
);
