#!/usr/bin/env node
/**
 * Repair column/file line alignment after a schema migration or a crash.
 *
 * Inibase stores one line per row in every column file (including dotted
 * columns such as `options.values.image.txt`). A column added to a nested
 * array before 3.9.3 could be left without a file and then created from line 1
 * by the next write, so its values no longer matched the table's row numbers.
 *
 * Usage:
 *   tsx scripts/repair-columns.ts <database-path> <table> [--fix] [--check]
 *       [--only=<column-file>] [--truncate] [--quarantine]
 *
 * Default is a read-only check. `--fix` pads short/missing files and refuses
 * to cut a longer file unless `--truncate` is supplied. `--quarantine` moves
 * the original into `<table>/.repair-<timestamp>/` and writes a blank,
 * correctly padded replacement (the safe choice when the values themselves
 * are shifted and cannot be trusted).
 */
import { copyFile, mkdir, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { read, write } from "../src/file.js";
import Inibase, { type Schema } from "../src/index.js";
import { isArrayOfObjects } from "../src/utils.js";

const args = process.argv.slice(2);
const flags = args.filter((arg) => arg.startsWith("--"));
const positional = args.filter((arg) => !arg.startsWith("--"));
const only = flags
	.find((flag) => flag.startsWith("--only="))
	?.slice("--only=".length);

const [databasePath, tableName] = positional;
if (!databasePath || !tableName) {
	console.error(
		"Usage: tsx scripts/repair-columns.ts <database-path> <table> [--check] [--fix] [--only=<column>] [--truncate] [--quarantine]",
	);
	process.exit(2);
}

if (
	flags.some(
		(flag) =>
			!["--check", "--fix", "--truncate", "--quarantine"].includes(flag) &&
			!flag.startsWith("--only="),
	)
) {
	console.error(
		`Unknown option: ${flags.find((flag) => !flag.startsWith("--only="))}`,
	);
	process.exit(2);
}

const fix = flags.includes("--fix") || flags.includes("--quarantine");
const truncate = flags.includes("--truncate");
const quarantine = flags.includes("--quarantine");
const database = new Inibase(basename(databasePath), dirname(databasePath));
const tablePath = join(databasePath, tableName);

const table = await database.getTable(tableName);
const schema = (await database.getTableSchema(tableName)) as Schema | undefined;
if (!table || !schema) {
	console.error(`Table "${tableName}" was not found under ${databasePath}`);
	process.exit(2);
}

const extension = `${database.fileExtension}${
	table.config.compression ? ".gz" : ""
}`;

/** Column files are one line per row at every nesting level. */
function columnPaths(fields: Schema, prefix = ""): string[] {
	const paths: string[] = [];
	for (const field of fields) {
		const path = `${prefix}${field.key}`;
		if (
			(field.type === "array" || field.type === "object") &&
			field.children &&
			isArrayOfObjects(field.children)
		) {
			paths.push(...columnPaths(field.children as Schema, `${path}.`));
			continue;
		}
		paths.push(`${path}${extension}`);
	}
	return paths;
}

const lineCount = (text: string): number => {
	if (!text) return 0;
	const parts = text.split("\n");
	if (parts.at(-1) === "") parts.pop();
	return parts.length;
};

const tableFiles = await readdir(tablePath);
const paginationFile = tableFiles.find((name) =>
	/^\d+-\d+\.pagination$/.test(name),
);
if (!paginationFile) {
	console.error(`No pagination file in ${tablePath}`);
	process.exit(2);
}
const total = Number(paginationFile.split(".")[0].split("-")[1]);

const expected = columnPaths(schema).filter(
	(fileName) => !only || fileName === only,
);
if (!expected.length) {
	console.error(
		only
			? `Column "${only}" is not part of table "${tableName}"`
			: `Table "${tableName}" has no column files`,
	);
	process.exit(2);
}

const backupDir = join(
	tablePath,
	`.repair-${new Date().toISOString().replace(/[:.]/g, "")}`,
);
const backup = async (fileName: string) => {
	await mkdir(backupDir, { recursive: true });
	await copyFile(join(tablePath, fileName), join(backupDir, fileName));
};

let issues = 0;
let repaired = 0;
let blocked = 0;

for (const fileName of expected) {
	const filePath = join(tablePath, fileName);
	let text: string;
	try {
		text = await read(filePath);
	} catch (error: any) {
		if (error?.code !== "ENOENT") throw error;
		issues++;
		console.log(`MISSING  ${fileName} (expected ${total} lines)`);
		if (fix) {
			await write(filePath, "\n".repeat(total));
			repaired++;
			console.log(`  fixed: created with ${total} blank lines`);
		}
		continue;
	}

	const lines = lineCount(text);
	if (lines === total) continue;

	issues++;
	if (lines < total) {
		console.log(`SHORT    ${fileName}: ${lines} lines, expected ${total}`);
		if (fix) {
			await backup(fileName);
			await write(
				filePath,
				`${text.endsWith("\n") || !text ? text : `${text}\n`}${"\n".repeat(
					total - lines,
				)}`,
			);
			repaired++;
			console.log(`  fixed: padded to ${total} lines`);
		}
		continue;
	}

	console.log(`LONG     ${fileName}: ${lines} lines, expected ${total}`);
	if (quarantine) {
		await backup(fileName);
		await write(filePath, "\n".repeat(total));
		repaired++;
		console.log(
			`  quarantined: original kept at ${backupDir}; replacement is blank`,
		);
	} else if (truncate && fix) {
		await backup(fileName);
		const parts = text.split("\n");
		if (parts.at(-1) === "") parts.pop();
		const kept = parts.slice(0, total);
		await write(filePath, `${kept.join("\n")}${kept.length ? "\n" : ""}`);
		repaired++;
		console.log(`  fixed: truncated to ${total} lines`);
	} else {
		blocked++;
		console.log(
			"  blocked: rerun with --truncate (keep the first lines) or --quarantine (blank the file)",
		);
	}
}

console.log(
	`\n${tableName}: ${total} rows, ${issues} mismatch(es), ${repaired} repaired${
		blocked ? `, ${blocked} blocked` : ""
	}`,
);
if (issues && !fix) {
	console.log("Re-run with --fix (and --truncate or --quarantine as needed).");
	process.exitCode = 1;
} else if (blocked) process.exitCode = 1;
