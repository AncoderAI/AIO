import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const [manifest, extra] = process.argv.slice(2);
const match =
	manifest && /^SHA256SUMS((?:-[a-z0-9]+)*)\.txt$/.exec(basename(manifest));
if (!match || extra !== undefined)
	throw new Error("Expected one SHA256SUMS[-tag].txt path");
const lines = readFileSync(manifest, "utf8")
	.replace(/\r?\n$/, "")
	.split(/\r?\n/);
if (lines.length !== 2) throw new Error("Expected exactly two artifacts");
const artifacts = {};
let build;
for (const line of lines) {
	const entry =
		/^([a-f0-9]{64}) {2}(AIO_\d+\.\d+\.\d+_x64)((?:-[a-z0-9]+)*)-(setup|portable)\.exe$/.exec(
			line,
		);
	if (!entry) throw new Error("Invalid manifest entry");
	const [, expected, version, tag, kind] = entry;
	if (tag !== match[1] || artifacts[kind] || (build && version !== build)) {
		throw new Error("Duplicate artifact or inconsistent version/tag");
	}
	build = version;
	const name = version + tag + "-" + kind + ".exe";
	const path = join(dirname(manifest), name);
	const stat = lstatSync(path);
	if (!stat.isFile() || !stat.size)
		throw new Error("Expected nonempty regular file: " + name);
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	if (hash.digest("hex") !== expected)
		throw new Error("SHA-256 mismatch: " + name);
	artifacts[kind] = { name, sha256: expected, bytes: stat.size };
}
console.log(JSON.stringify(artifacts));
