import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";

void test("node-domexception override hands fetch-blob the native DOMException", () => {
  const pnpmDir = resolve(import.meta.dirname, "../node_modules/.pnpm");
  const fetchBlobDir = readdirSync(pnpmDir).find((d) => d.startsWith("fetch-blob@"));
  assert.ok(fetchBlobDir, "fetch-blob not found in the pnpm store");
  const requireFromFetchBlob = createRequire(
    resolve(pnpmDir, fetchBlobDir, "node_modules/fetch-blob/package.json"),
  );
  assert.equal(requireFromFetchBlob("node-domexception"), globalThis.DOMException);
});
