import { runEvalCommand } from "../src/eval/cli.js";

// `pnpm eval` exits 1 for every error, including a usage error.
try {
  process.exitCode = await runEvalCommand(process.argv.slice(2), "pnpm eval", 1);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Evaluation failed.");
  process.exitCode = 1;
}
