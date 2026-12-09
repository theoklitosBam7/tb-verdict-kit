import { createRequire } from "node:module";

// src/ and dist/ both sit one level below the package root, and the published package
// always contains package.json, so the same relative path works from source and build.
const { version, engines } = createRequire(import.meta.url)("../package.json") as {
  version: string;
  engines: { node: string };
};

export const packageVersion = version;

// The Node.js range that the package supports, such as ">=24".
export const nodeRequirement = engines.node;
