#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { addAbortSignal } from "node:stream";
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createDecisionEngine, type DecisionEngine } from "./engine.js";
import { DecisionError, type DecisionErrorCode } from "./errors.js";
import { packageVersion } from "./package-info.js";

const exitCodeHelp = `Exit codes: 0 success, 1 internal error, 2 usage or invalid input, 3 configuration error,
4 provider or decision failure, 5 validate found invalid state, 130 cancelled by SIGINT,
143 cancelled by SIGTERM.`;

// Every command, in help order. A command with a tool reads one JSON request in the
// input shape of that MCP tool.
type CommandHelp = { summary: string; tool?: string };

const commands: Record<string, CommandHelp> = {
  serve: { summary: "Start the MCP server on stdio." },
  decide: { tool: "decision_decide", summary: "Ask typed questions about a state." },
  classify: { tool: "decision_classify", summary: "Choose one label for a state." },
  boolean: { tool: "decision_boolean", summary: "Answer a yes or no question about a state." },
  score: { tool: "decision_score", summary: "Score a state against ordered criteria." },
  batch: { tool: "decision_batch", summary: "Ask the same questions about several states." },
  gate: { tool: "decision_gate", summary: "Apply a local allow, review or block policy." },
  run: { tool: "decision_run", summary: "Run a template with a state." },
  validate: { tool: "decision_validate", summary: "Check a state against a template." },
  cascade: { tool: "decision_cascade", summary: "Run a cascade routing profile." },
  consensus: { tool: "decision_consensus", summary: "Run a consensus routing profile." },
  "action-policy": {
    tool: "decision_action_policy",
    summary: "Evaluate a proposed tool call with the action policy.",
  },
  providers: { summary: "Report provider readiness." },
  templates: { summary: "List installed templates." },
};

const usage = `Usage: verdict <command> [--input <file>]
       verdict <command> --help
       verdict --version

Commands:
${Object.entries(commands)
  .map(([name, { summary }]) => `  ${name.padEnd(15)}${summary}`)
  .join("\n")}

Commands that take a request read JSON from --input or from stdin. Results go to stdout
as JSON, and diagnostics go to stderr.

${exitCodeHelp}`;

function commandUsage(name: string, { tool, summary }: CommandHelp) {
  if (tool === undefined) return `Usage: verdict ${name}\n\n${summary}\n\n${exitCodeHelp}`;
  return `Usage: verdict ${name} [--input <file>]

${summary}

Reads a JSON request from --input or from stdin, in the same shape as the input of the
${tool} MCP tool, and writes the result as JSON to stdout.

${exitCodeHelp}`;
}

const exitCodes = {
  ok: 0,
  internal: 1,
  usage: 2,
  configuration: 3,
  provider: 4,
  invalid: 5,
  cancelled: 130,
  terminated: 143,
} as const;

const errorExitCodes: Record<DecisionErrorCode, number> = {
  invalid_request: exitCodes.usage,
  configuration: exitCodes.configuration,
  cancelled: exitCodes.cancelled,
  timeout: exitCodes.provider,
  transport: exitCodes.provider,
  http: exitCodes.provider,
  invalid_response: exitCodes.provider,
  overload: exitCodes.provider,
  output_limit: exitCodes.provider,
};

class UsageError extends Error {}

const cancelled = () => new DecisionError("cancelled", "Decision cancelled.");

async function readInput(path: string | undefined, signal: AbortSignal): Promise<unknown> {
  let text: string;
  try {
    if (path === undefined) {
      // A signal destroys stdin, so a read that waits for more input ends.
      const chunks: Buffer[] = [];
      for await (const chunk of addAbortSignal(signal, process.stdin)) chunks.push(chunk as Buffer);
      text = Buffer.concat(chunks).toString("utf8");
    } else {
      text = await readFile(path, { encoding: "utf8", signal });
    }
  } catch {
    if (signal.aborted) throw cancelled();
    throw new UsageError("Could not read the input.");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new UsageError("The input is not valid JSON.");
  }
}

async function execute(
  command: string,
  engine: DecisionEngine,
  input: string | undefined,
  signal: AbortSignal,
): Promise<number> {
  // Some results report a cancellation, such as a partial batch or a failed action
  // policy. A cancelled CLI call writes no result, so its exit code is the only outcome.
  const write = (value: unknown) => {
    if (signal.aborted) throw cancelled();
    process.stdout.write(JSON.stringify(value, null, 2) + "\n");
  };
  switch (command) {
    case "decide":
      write(await engine.decide((await readInput(input, signal)) as never, { signal }));
      return exitCodes.ok;
    case "classify":
      write(await engine.classify((await readInput(input, signal)) as never, { signal }));
      return exitCodes.ok;
    case "boolean":
      write(await engine.boolean((await readInput(input, signal)) as never, { signal }));
      return exitCodes.ok;
    case "score":
      write(await engine.score((await readInput(input, signal)) as never, { signal }));
      return exitCodes.ok;
    case "batch":
      write(await engine.batch((await readInput(input, signal)) as never, { signal }));
      return exitCodes.ok;
    case "gate":
      write(engine.gate((await readInput(input, signal)) as never));
      return exitCodes.ok;
    case "cascade":
      write(await engine.cascade((await readInput(input, signal)) as never, { signal }));
      return exitCodes.ok;
    case "consensus":
      write(await engine.consensus((await readInput(input, signal)) as never, { signal }));
      return exitCodes.ok;
    case "action-policy":
      write(await engine.actionPolicy((await readInput(input, signal)) as never, { signal }));
      return exitCodes.ok;
    case "run":
      write(await engine.run((await readInput(input, signal)) as never, { signal }));
      return exitCodes.ok;
    case "validate": {
      const result = await engine.validate((await readInput(input, signal)) as never);
      write(result);
      return result.valid ? exitCodes.ok : exitCodes.invalid;
    }
    case "providers":
      write(await engine.providers({ signal }));
      return exitCodes.ok;
    case "templates":
      write(engine.templates());
      return exitCodes.ok;
    default:
      throw new UsageError(usage);
  }
}

async function main(): Promise<number> {
  let command: string | undefined;
  let input: string | undefined;
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        input: { type: "string" },
        help: { type: "boolean" },
        version: { type: "boolean" },
      },
    });
    // Help and the version need no settings, so they never load the engine.
    if (values.version && positionals.length === 0) {
      process.stdout.write(packageVersion + "\n");
      return exitCodes.ok;
    }
    if (values.help) {
      // One known command gets its own help; anything else gets the general usage.
      const [name] = positionals;
      const known = positionals.length === 1 && Object.hasOwn(commands, name);
      process.stdout.write((known ? commandUsage(name, commands[name]) : usage) + "\n");
      return exitCodes.ok;
    }
    if (positionals.length !== 1) throw new UsageError(usage);
    if (values.version) throw new UsageError(usage);
    [command] = positionals;
    input = values.input;
  } catch (error) {
    console.error(error instanceof UsageError ? error.message : usage);
    return exitCodes.usage;
  }

  const controller = new AbortController();
  // The first signal decides the exit code: 128 plus the signal number, as shells report.
  let cancelExitCode: number = exitCodes.cancelled;
  const cancelOn = (signal: NodeJS.Signals, exitCode: number) =>
    process.once(signal, () => {
      if (!controller.signal.aborted) cancelExitCode = exitCode;
      controller.abort();
    });
  try {
    const engine = createDecisionEngine();
    if (command === "serve") {
      if (input !== undefined) throw new UsageError(usage);
      void serveStdio(() => engine.createMcpServer());
      console.error("Decision Models MCP server running on stdio");
      return exitCodes.ok;
    }
    cancelOn("SIGINT", exitCodes.cancelled);
    cancelOn("SIGTERM", exitCodes.terminated);
    return await execute(command, engine, input, controller.signal);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(error.message);
      return exitCodes.usage;
    }
    if (error instanceof DecisionError) {
      console.error(error.message);
      return error.code === "cancelled" ? cancelExitCode : errorExitCodes[error.code];
    }
    if (controller.signal.aborted) {
      console.error("Decision cancelled.");
      return cancelExitCode;
    }
    console.error("Decision failed.");
    return exitCodes.internal;
  }
}

process.exitCode = await main();
