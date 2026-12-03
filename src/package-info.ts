import { createRequire } from "node:module";

// src/ and dist/ both sit one level below the package root, and the published package
// always contains package.json, so the same relative path works from source and build.
const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

export const packageVersion = version;
