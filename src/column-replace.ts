/** Edit raw line chunks before compression. Unchanged oversized cells stream
 * through without decoding or materialization. Output and backpressure use
 * 64 KiB chunks, including large replacements and extensions beyond EOF.
 */
export async function* replacementChunks(
	input: AsyncIterable<Buffer>,
	replacements: Record<number, unknown>,
): AsyncGenerator<Buffer> {
	const capacity = 64 * 1024;
	let output = Buffer.allocUnsafe(capacity),
		used = 0;
	let line = 1,
		content = false,
		skipLF = false;
	function* emit(bytes: Buffer): Generator<Buffer> {
		let offset = 0;
		while (offset < bytes.length) {
			const count = Math.min(capacity - used, bytes.length - offset);
			bytes.copy(output, used, offset, offset + count);
			used += count;
			offset += count;
			if (used === capacity) {
				yield output;
				output = Buffer.allocUnsafe(capacity);
				used = 0;
			}
		}
	}
	// Encode oversized caller-owned replacement strings in bounded pieces;
	// never split a surrogate pair across UTF-8 conversions.
	function* value(value: unknown): Generator<Buffer> {
		const text = String(value);
		for (let offset = 0; offset < text.length; ) {
			let end = Math.min(text.length, offset + 8192);
			const last = text.charCodeAt(end - 1);
			if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
			yield* emit(Buffer.from(text.slice(offset, end)));
			offset = end;
		}
	}
	const newline = Buffer.from("\n");
	function* finish(): Generator<Buffer> {
		if (Object.hasOwn(replacements, line)) yield* value(replacements[line]);
		yield* emit(newline);
		line++;
		content = false;
	}
	function* consume(chunk: Buffer): Generator<Buffer> {
		let start = 0;
		if (skipLF && chunk.length) {
			if (chunk[0] === 10) start++;
			skipLF = false;
		}
		for (let end = start; end < chunk.length; end++) {
			if (chunk[end] !== 10 && chunk[end] !== 13) continue;
			if (!Object.hasOwn(replacements, line))
				yield* emit(chunk.subarray(start, end));
			yield* finish();
			if (chunk[end] === 13) {
				if (end + 1 === chunk.length) skipLF = true;
				else if (chunk[end + 1] === 10) end++;
			}
			start = end + 1;
		}
		if (start < chunk.length) {
			content = true;
			if (!Object.hasOwn(replacements, line))
				yield* emit(chunk.subarray(start));
		}
	}
	for await (const chunk of input) yield* consume(chunk);
	if (content) yield* finish();
	// Preserve the existing EOF-extension convention (no final separator).
	const remaining = Object.keys(replacements)
		.map(Number)
		.sort((a, b) => a - b)
		.filter((n) => n >= line);
	for (let i = 0; i < remaining.length; i++) {
		const target = remaining[i];
		while (line < target) {
			yield* emit(newline);
			line++;
		}
		yield* value(replacements[target]);
		line++;
		if (i + 1 < remaining.length) yield* emit(newline);
	}
	if (used) yield output.subarray(0, used);
}

/** Drops whole lines (1-based) from raw line chunks, preserving the exact
 * bytes (including terminators) of every kept line. */
export async function* removeLineChunks(
	input: AsyncIterable<Buffer>,
	deleteSet: Set<number>,
): AsyncGenerator<Buffer> {
	const capacity = 64 * 1024;
	let output = Buffer.allocUnsafe(capacity),
		used = 0;
	let line = 1,
		skipLF = false;
	function* emit(bytes: Buffer): Generator<Buffer> {
		let offset = 0;
		while (offset < bytes.length) {
			const count = Math.min(capacity - used, bytes.length - offset);
			bytes.copy(output, used, offset, offset + count);
			used += count;
			offset += count;
			if (used === capacity) {
				yield output;
				output = Buffer.allocUnsafe(capacity);
				used = 0;
			}
		}
	}
	function* consume(chunk: Buffer): Generator<Buffer> {
		let start = 0;
		if (skipLF && chunk.length) {
			if (chunk[0] === 10) start++;
			skipLF = false;
		}
		let keep = !deleteSet.has(line);
		for (let end = start; end < chunk.length; end++) {
			if (chunk[end] !== 10 && chunk[end] !== 13) continue;
			if (keep) yield* emit(chunk.subarray(start, end));
			let next = end + 1;
			if (chunk[end] === 13) {
				if (end + 1 >= chunk.length) {
					skipLF = true;
					if (keep) yield* emit(chunk.subarray(end, end + 1));
				} else if (chunk[end + 1] === 10) {
					if (keep) yield* emit(chunk.subarray(end, end + 2));
					next = end + 2;
				} else if (keep) yield* emit(chunk.subarray(end, end + 1));
			} else if (keep) yield* emit(chunk.subarray(end, end + 1));
			line++;
			keep = !deleteSet.has(line);
			start = next;
			end = next - 1;
		}
		if (start < chunk.length && !deleteSet.has(line))
			yield* emit(chunk.subarray(start));
	}
	for await (const chunk of input) yield* consume(chunk);
	if (used) yield output.subarray(0, used);
}

/** Replaces every line with the same text (terminated lines keep a trailing
 * newline; a final unterminated line stays unterminated, like `sed`). */
export async function* replaceAllChunks(
	input: AsyncIterable<Buffer>,
	valueText: string,
): AsyncGenerator<Buffer> {
	const capacity = 64 * 1024;
	let output = Buffer.allocUnsafe(capacity),
		used = 0;
	let content = false,
		skipLF = false;
	function* emit(bytes: Buffer): Generator<Buffer> {
		let offset = 0;
		while (offset < bytes.length) {
			const count = Math.min(capacity - used, bytes.length - offset);
			bytes.copy(output, used, offset, offset + count);
			used += count;
			offset += count;
			if (used === capacity) {
				yield output;
				output = Buffer.allocUnsafe(capacity);
				used = 0;
			}
		}
	}
	function* value(): Generator<Buffer> {
		for (let offset = 0; offset < valueText.length; ) {
			let end = Math.min(valueText.length, offset + 8192);
			const last = valueText.charCodeAt(end - 1);
			if (end < valueText.length && last >= 0xd800 && last <= 0xdbff) end--;
			yield* emit(Buffer.from(valueText.slice(offset, end)));
			offset = end;
		}
	}
	const newline = Buffer.from("\n");
	function* consume(chunk: Buffer): Generator<Buffer> {
		let start = 0;
		if (skipLF && chunk.length) {
			if (chunk[0] === 10) start++;
			skipLF = false;
		}
		for (let end = start; end < chunk.length; end++) {
			if (chunk[end] !== 10 && chunk[end] !== 13) continue;
			yield* value();
			yield* emit(newline);
			content = false;
			if (chunk[end] === 13) {
				if (end + 1 >= chunk.length) skipLF = true;
				else if (chunk[end + 1] === 10) end++;
			}
			start = end + 1;
		}
		if (start < chunk.length) content = true;
	}
	for await (const chunk of input) yield* consume(chunk);
	if (content) yield* value();
	if (used) yield output.subarray(0, used);
}

/** Backpressured compressor input for asynchronous cell/overlay scans. */
export async function* batchCells(
	input: AsyncIterable<string>,
): AsyncGenerator<Buffer> {
	const capacity = 65536;
	let buffer = Buffer.allocUnsafe(capacity),
		used = 0;
	for await (const text of input) {
		for (let start = 0; start < text.length; ) {
			let end = Math.min(text.length, start + 8192);
			const last = text.charCodeAt(end - 1);
			if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
			const bytes = Buffer.from(text.slice(start, end));
			let offset = 0;
			while (offset < bytes.length) {
				const count = Math.min(capacity - used, bytes.length - offset);
				bytes.copy(buffer, used, offset, offset + count);
				used += count;
				offset += count;
				if (used === capacity) {
					yield buffer;
					buffer = Buffer.allocUnsafe(capacity);
					used = 0;
				}
			}
			start = end;
		}
	}
	if (used) yield buffer.subarray(0, used);
}
