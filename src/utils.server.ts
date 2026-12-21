import "dotenv/config";
import { execFile as execFileSync, exec as rawExec } from "node:child_process";
import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
	scryptSync,
} from "node:crypto";
import { promisify } from "node:util";
import { gunzip as gunzipSync, gzip as gzipSync } from "node:zlib";
import Inison from "inison";
type RE2Instance = { test: (str: string) => boolean };
type RE2Ctor = new (pattern: string, flags?: string) => RE2Instance;

// RE2 via WebAssembly: same linear-time, ReDoS-safe semantics as the
// native addon, but no native module to segfault under Bun or break on
// ABI changes. Loaded dynamically: bundlers that trace JS dependencies
// (e.g. Nitro) do not copy the .wasm binary the loader reads via fs at
// import time, and that failure must degrade to RegExp instead of
// killing the process at startup.
const RE2: RE2Ctor = await (async (): Promise<RE2Ctor> => {
	try {
		const mod = (await import("re2-wasm")) as unknown as {
			RE2?: RE2Ctor;
		};
		const impl = mod.RE2 as RE2Ctor;
		new impl("a", "u");
		return impl;
	} catch {
		return RegExp as unknown as RE2Ctor;
	}
})();
import type { ComparisonOperator, FieldType } from "./index.js";
import { globalConfig } from "./index.js";
import { detectFieldType, isNumber, isPassword } from "./utils.js";

export const exec = promisify(rawExec);

export const execFile = promisify(execFileSync);

export const gzip = promisify(gzipSync);

export const gunzip = promisify(gunzipSync);

/**
 * Generates a hashed password using SHA-256.
 *
 * @param password - The plain text password to hash.
 * @returns A string containing the salt and the hashed password, separated by a colon.
 */
export const hashPassword = (password: string) => {
	const salt = randomBytes(16).toString("hex");
	const hash = createHash("sha256")
		.update(password + salt)
		.digest("hex");
	return `${salt}:${hash}`;
};

/**
 * Compares a hashed password with an input password to verify a match.
 *
 * @param hashedPassword - The hashed password, containing both the salt and the hash, separated by a colon.
 * @param inputPassword - The plain text input password to compare against the hashed password.
 * @returns A boolean indicating whether the input password matches the hashed password.
 */
export const comparePassword = (hash: string, password: string) => {
	const [salt, originalHash] = hash.split(":");
	const inputHash = createHash("sha256")
		.update(password + salt)
		.digest("hex");
	return inputHash === originalHash;
};

// Cache for derived keys if using scrypt
const derivedKeyCache = new Map<string, Buffer>();

// Ensure the environment variable is read once
const INIBASE_SECRET = process.env.INIBASE_SECRET ?? "inibase";

// Helper function to create cipher or decipher
const getKeyAndIv = (): { key: Buffer; iv: Buffer } => {
	if (Buffer.isBuffer(globalConfig.salt)) {
		return { key: globalConfig.salt, iv: globalConfig.salt.subarray(0, 16) };
	}
	const cacheKey = globalConfig.salt?.toString();

	if (!cacheKey) throw new Error("Invalid salt configuration");

	let key = derivedKeyCache.get(cacheKey);

	if (!key) {
		key = scryptSync(cacheKey, `${INIBASE_SECRET}`, 32);
		derivedKeyCache.set(cacheKey, key); // Cache the derived key
	}

	return { key, iv: key.subarray(0, 16) };
};

export const encodeID = (id: number | string): string => {
	const { key, iv } = getKeyAndIv();
	const cipher = createCipheriv("aes-256-cbc", key, iv);

	return cipher.update(id.toString(), "utf8", "hex") + cipher.final("hex");
};

export function decodeID(input: string, raw: true): string | null;
export function decodeID(input?: string, raw?: false): number | null;
export function decodeID(
	input?: string,
	raw?: boolean,
): string | number | null {
	const { key, iv } = getKeyAndIv();
	const decipher = createDecipheriv("aes-256-cbc", key, iv);
	try {
		const rawData =
			decipher.update(input as string, "hex", "utf8") + decipher.final("utf8");
		return raw ? rawData : Number(rawData);
	} catch {
		return null;
	}
}

export const hashString = (str: string): string =>
	createHash("sha256").update(str).digest("hex");

/**
 * Evaluates a comparison between two values based on a specified operator and field types.
 *
 * @param operator - The comparison operator (e.g., '=', '!=', '>', '<', '>=', '<=', '[]', '![]', '*', '!*').
 * @param originalValue - The value to compare, can be a single value or an array of values.
 * @param comparedValue - The value or values to compare against.
 * @param fieldType - Optional type of the field.
 * @returns boolean - Result of the comparison operation.
 *
 * Note: Handles various data types and comparison logic, including special handling for passwords and regex patterns.
 */
export const compare = (
	operator: ComparisonOperator,
	originalValue:
		| string
		| number
		| boolean
		| null
		| (string | number | boolean | null)[],
	comparedValue:
		| string
		| number
		| boolean
		| null
		| (string | number | boolean | null)[],
	fieldType?: FieldType | FieldType[],
): boolean => {
	// Determine the field type if it's an array of potential types.
	if (Array.isArray(fieldType))
		fieldType = detectFieldType(String(originalValue), fieldType);

	// Special handling when the compared value is an array.
	if (
		Array.isArray(comparedValue) &&
		!Array.isArray(originalValue) &&
		!["[]", "![]"].includes(operator)
	)
		return comparedValue.some((value) =>
			compare(operator, originalValue, value, fieldType),
		);

	// Special handling when the original value is an array.
	if (
		Array.isArray(originalValue) &&
		!Array.isArray(comparedValue) &&
		!["[]", "![]"].includes(operator)
	)
		return originalValue.some((value) =>
			compare(operator, value, comparedValue, fieldType),
		);

	// Switch statement for different comparison operators.
	switch (operator) {
		// Equal (Case Insensitive for strings, specific handling for passwords and booleans).
		case "=":
			return isEqual(originalValue, comparedValue, fieldType);

		// Not Equal.
		case "!=":
			return !isEqual(originalValue, comparedValue, fieldType);

		// Greater Than.
		case ">":
			return compareNonNullValues(
				originalValue,
				comparedValue,
				(a, b) => a > b,
			);

		// Less Than.
		case "<":
			return compareNonNullValues(
				originalValue,
				comparedValue,
				(a, b) => a < b,
			);

		// Greater Than or Equal.
		case ">=":
			return compareNonNullValues(
				originalValue,
				comparedValue,
				(a, b) => a >= b,
			);

		// Less Than or Equal.
		case "<=":
			return compareNonNullValues(
				originalValue,
				comparedValue,
				(a, b) => a <= b,
			);

		// Array Contains (equality check for arrays).
		case "[]":
			return isArrayEqual(originalValue, comparedValue);

		// Array Does Not Contain.
		case "![]":
			return !isArrayEqual(originalValue, comparedValue);

		// Wildcard Match (using regex pattern).
		case "*":
			return isWildcardMatch(originalValue, comparedValue);

		// Not Wildcard Match.
		case "!*":
			return !isWildcardMatch(originalValue, comparedValue);

		// Unsupported operator.
		default:
			throw new Error(`Unsupported operator: ${operator}`);
	}
};

/**
 * Helper function to handle non-null comparisons.
 */
const isComparablePrimitive = (
	value: unknown,
): value is string | number | boolean =>
	typeof value === "string" ||
	typeof value === "number" ||
	typeof value === "boolean";

const compareNonNullValues = (
	originalValue: unknown,
	comparedValue: unknown,
	comparator: (
		a: string | number | boolean,
		b: string | number | boolean,
	) => boolean,
): boolean =>
	originalValue !== null &&
	comparedValue !== null &&
	isComparablePrimitive(originalValue) &&
	isComparablePrimitive(comparedValue) &&
	comparator(originalValue, comparedValue);

/**
 * Helper function to check equality based on the field type.
 *
 * @param originalValue - The original value.
 * @param comparedValue - The value to compare against.
 * @param field - Field object config.
 * @returns boolean - Result of the equality check.
 */
type ComparableValue =
	| string
	| number
	| boolean
	| null
	| (string | number | boolean | null)[];

const serializeArrayItem = (value: ComparableValue): string => {
	if (Array.isArray(value)) return `array:${Inison.stringify(value)}`;
	const type = value === null ? "null" : typeof value;
	const valueStr = value === null ? "null" : String(value);
	return `${type}:${valueStr}`;
};

const haveSameArrayValues = (
	first: (string | number | boolean | null)[],
	second: (string | number | boolean | null)[],
): boolean => {
	if (first.length !== second.length) return false;
	const counts = new Map<string, number>();
	for (const value of first) {
		const key = serializeArrayItem(value);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	for (const value of second) {
		const key = serializeArrayItem(value);
		const remaining = (counts.get(key) ?? 0) - 1;
		if (remaining < 0) return false;
		if (remaining === 0) counts.delete(key);
		else counts.set(key, remaining);
	}
	return counts.size === 0;
};

export const isEqual = (
	originalValue:
		| string
		| number
		| boolean
		| null
		| (string | number | boolean | null)[],
	comparedValue:
		| string
		| number
		| boolean
		| null
		| (string | number | boolean | null)[],
	fieldType?: FieldType,
): boolean => {
	switch (fieldType) {
		case "password":
			return isPassword(originalValue) && typeof comparedValue === "string"
				? comparePassword(originalValue, comparedValue)
				: false;
		case "boolean":
			return Number(originalValue) === Number(comparedValue);
		default: {
			// Fast checks for null-like values
			const isOriginalNullLike =
				originalValue === null ||
				originalValue === undefined ||
				originalValue === "";
			const isComparedNullLike =
				comparedValue === null ||
				comparedValue === undefined ||
				comparedValue === "";

			// If both are null-like, treat as equivalent
			if (isOriginalNullLike && isComparedNullLike) return true;

			// If both are arrays
			if (Array.isArray(originalValue) && Array.isArray(comparedValue))
				return haveSameArrayValues(originalValue, comparedValue);

			// If both are number-like
			if (isNumber(originalValue) && isNumber(comparedValue))
				return Number(originalValue) === Number(comparedValue);

			// Direct equality check for other cases
			return originalValue === comparedValue;
		}
	}
};

/**
 * Helper function to check array equality.
 *
 * @param originalValue - The original value.
 * @param comparedValue - The value to compare against.
 * @returns boolean - Result of the array equality check.
 */
export const isArrayEqual = (
	originalValue:
		| string
		| number
		| boolean
		| null
		| (string | number | boolean | null)[],
	comparedValue:
		| string
		| number
		| boolean
		| null
		| (string | number | boolean | null)[],
): boolean => {
	if (Array.isArray(originalValue) && Array.isArray(comparedValue))
		return originalValue.some((v) => comparedValue.includes(v));

	if (Array.isArray(originalValue))
		return originalValue.includes(
			comparedValue as string | number | boolean | null,
		);

	if (Array.isArray(comparedValue))
		return comparedValue.includes(originalValue);

	// biome-ignore lint/suspicious/noDoubleEquals: intended loose comparison
	return originalValue == comparedValue;
};

/**
 * Helper function to check wildcard pattern matching using regex.
 *
 * @param originalValue - The original value.
 * @param comparedValue - The value with wildcard pattern.
 * @returns boolean - Result of the wildcard pattern matching.
 */
export const isWildcardMatch = (
	originalValue:
		| string
		| number
		| boolean
		| null
		| (string | number | boolean | null)[],
	comparedValue:
		| string
		| number
		| boolean
		| null
		| (string | number | boolean | null)[],
): boolean => {
	const comparedValueStr = String(comparedValue);
	const originalValueStr = String(originalValue);
	if (
		!comparedValueStr.includes("%") &&
		(comparedValueStr === originalValueStr ||
			comparedValueStr.toLowerCase() === originalValueStr.toLowerCase())
	)
		return true;
	const wildcardPattern = `^${(
		comparedValueStr.includes("%") ? comparedValueStr : `%${comparedValueStr}%`
	).replace(/%/g, ".*")}$`;
	return new RegExp(wildcardPattern, "i").test(originalValueStr);
};

const regexCache = new Map();

/**
 * Retrieves a cached compiled regex or compiles and caches a new one.
 *
 * This function checks if a given regex pattern is already compiled and cached.
 * If it is, the cached instance is returned. If not, the function attempts to compile
 * the regex using RE2, caches the compiled instance, and then returns it. If the pattern
 * is invalid, it returns a fallback object with a `test` method that always returns `false`.
 *
 * @param {string} pattern - The regex pattern to compile or retrieve from the cache.
 * @returns {RE2} - The compiled regex instance or a fallback object on error.
 */
export const getCachedRegex = (pattern: string): RE2Instance => {
	if (regexCache.has(pattern)) {
		return regexCache.get(pattern);
	}
	try {
		const compiledRegex = new RE2(pattern, "u");
		regexCache.set(pattern, compiledRegex);
		return compiledRegex;
	} catch {
		return { test: (_str: string) => false } as unknown as RE2Instance;
	}
};
