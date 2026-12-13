// Writes schemas/<id>.json for every entry of the schema catalog in the build. Run
// `pnpm schemas:write`, which builds first and formats the files; test/schemas.test.ts
// fails when they are out of date.
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { jsonSchemaFor, schemaCatalog } from "../dist/schema-catalog.js";

const directory = new URL("../schemas/", import.meta.url);
mkdirSync(directory, { recursive: true });
for (const name of readdirSync(directory)) {
  if (name.endsWith(".json")) rmSync(new URL(name, directory));
}
for (const entry of schemaCatalog) {
  const file = new URL(`${entry.id}.json`, directory);
  writeFileSync(file, JSON.stringify(jsonSchemaFor(entry)) + "\n");
}
