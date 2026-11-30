#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createDecisionEngine, type DecisionEngine } from "./engine.js";
import { DecisionError, type DecisionErrorCode } from "./errors.js";

const usage = `Usage: decision-models <command> [--input <file>]

Commands:
  serve       Start the MCP server on stdio.
  decide      Run decision_decide with a JSON request.
  run         Run decision_run with a JSON request.
  validate    Run decision_validate with a JSON request.
  providers   Report provider readiness.
  templates   List installed templates.

decide, run and validate read JSON from --input or from stdin. Results go to stdout as
JSON, and diagnostics go to stderr.

Exit codes: 0 success, 1 internal error, 2 usage or invalid input, 3 configuration error,
4 provider or decision failure, 5 validate found invalid state, 130 cancelled.`;

const exitCodes = {
  ok: 0,
  internal: 1,
  usage: 2,
  configuration: 3,
  provider: 4,
  invalid: 5,
  cancelled: 130,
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

async function readInput(path: string | undefined): Promise<unknown> {
  let text: string;
  try {
    if (path === undefined) {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      text = Buffer.concat(chunks).toString("utf8");
    } else {
      text = await readFile(path, "utf8");
    }
  } catch {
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
  const write = (value: unknown) => process.stdout.write(JSON.stringify(value, null, 2) + "\n");
  switch (command) {
    case "decide":
      write(await engine.decide((await readInput(input)) as never, { signal }));
      return exitCodes.ok;
    case "run":
      write(await engine.run((await readInput(input)) as never, { signal }));
      return exitCodes.ok;
    case "validate": {
      const result = await engine.validate((await readInput(input)) as never);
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
      options: { input: { type: "string" }, help: { type: "boolean" } },
    });
    if (values.help) {
      process.stdout.write(usage + "\n");
      return exitCodes.ok;
    }
    if (positionals.length !== 1) throw new UsageError(usage);
    [command] = positionals;
    input = values.input;
  } catch (error) {
    console.error(error instanceof UsageError ? error.message : usage);
    return exitCodes.usage;
  }

  const controller = new AbortController();
  try {
    const engine = createDecisionEngine();
    if (command === "serve") {
      if (input !== undefined) throw new UsageError(usage);
      void serveStdio(() => engine.createMcpServer());
      console.error("Decision Models MCP server running on stdio");
      return exitCodes.ok;
    }
    process.once("SIGINT", () => controller.abort());
    return await execute(command, engine, input, controller.signal);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(error.message);
      return exitCodes.usage;
    }
    if (error instanceof DecisionError) {
      console.error(error.message);
      return errorExitCodes[error.code];
    }
    if (controller.signal.aborted) {
      console.error("Decision cancelled.");
      return exitCodes.cancelled;
    }
    console.error("Decision failed.");
    return exitCodes.internal;
  }
}

process.exitCode = await main();
