import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { collectEvaluations } from "./data.js";

const source = new URL("./", import.meta.url);
const output = new URL("dist/", source);

rmSync(output, { recursive: true, force: true });
mkdirSync(output);
for (const name of ["index.html", "style.css", "fonts"]) {
  cpSync(new URL(name, source), new URL(name, output), { recursive: true });
}
for (const name of ["app", "interval"]) {
  const script = readFileSync(new URL(`${name}.ts`, source), "utf8");
  writeFileSync(new URL(`${name}.js`, output), stripTypeScriptTypes(script));
}
const data = collectEvaluations(new URL("../", source));
writeFileSync(new URL("data.json", output), JSON.stringify(data));
console.error(`Wrote the evaluation page to ${fileURLToPath(output)}`);
