import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DecisionError } from "./errors.js";

const MAX_FILES = 64;
const MAX_FILE_BYTES = 131_072;
const MAX_TOTAL_BYTES = 2_097_152;
const MAX_DEPTH = 32;

function nestingDepth(value: unknown): number {
  let deepest = 0;
  const pending: Array<[unknown, number]> = [[value, 1]];
  while (pending.length > 0) {
    const [current, depth] = pending.pop()!;
    if (typeof current !== "object" || current === null) continue;
    deepest = Math.max(deepest, depth);
    for (const child of Object.values(current)) pending.push([child, depth + 1]);
  }
  return deepest;
}

// Reads the JSON definitions in an operator's profile directory, such as DECISION_POLICY_DIR.
// The directory is trusted, but its files are still validated: the caller parses each one.
// Errors name the setting only, so file contents and system paths stay out of diagnostics.
export function readProfileDirectory(setting: string, directory: string | undefined): unknown[] {
  if (!directory) return [];
  const fail = (message: string) => new DecisionError("configuration", message);
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true }).filter((entry) =>
      entry.name.endsWith(".json"),
    );
  } catch {
    throw fail(`Could not read ${setting}.`);
  }
  if (entries.length > MAX_FILES) throw fail(`${setting} may hold at most 64 files.`);

  let totalBytes = 0;
  return entries.map((entry): unknown => {
    let bytes: Buffer;
    let text: string;
    try {
      // readdirSync does not follow symlinks, so a symlink is not a regular file here.
      if (!entry.isFile()) throw new Error();
      const path = join(directory, entry.name);
      if (statSync(path).size > MAX_FILE_BYTES) throw fail(sizeMessage(setting));
      bytes = readFileSync(path);
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (error) {
      if (error instanceof DecisionError) throw error;
      throw fail(`Each .json entry in ${setting} must be a regular UTF-8 JSON file.`);
    }
    if (bytes.byteLength > MAX_FILE_BYTES) throw fail(sizeMessage(setting));
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw fail(`The files in ${setting} must be at most 2 MiB in total.`);
    }
    let definition: unknown;
    try {
      definition = JSON.parse(text);
    } catch {
      throw fail(`Each .json entry in ${setting} must be a regular UTF-8 JSON file.`);
    }
    if (nestingDepth(definition) > MAX_DEPTH) {
      throw fail(`Each file in ${setting} may nest at most 32 levels.`);
    }
    return definition;
  });
}

function sizeMessage(setting: string) {
  return `Each file in ${setting} must be at most 128 KiB.`;
}
