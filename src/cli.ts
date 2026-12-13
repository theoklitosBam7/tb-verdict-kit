#!/usr/bin/env node
import { createReadStream } from "node:fs";
import { addAbortSignal } from "node:stream";
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createDecisionEngine, type CallOptions, type DecisionEngine } from "./engine.js";
import {
  formatConfigReport,
  formatDoctorReport,
  formatModelsReport,
  inspectConfig,
  listModels,
  runDoctor,
} from "./diagnostics.js";
import { DecisionError, type DecisionErrorCode } from "./errors.js";
import { EvalUsageError, runEvalCommand } from "./eval/cli.js";
import { chooseProvider, envExample } from "./init.js";
import {
  applyHook,
  formatApplied,
  formatPiPreview,
  formatPreview,
  chooseHookFile,
  hostIds,
  hostSpecs,
  isHostId,
  piCommands,
  planHook,
  readHostVersion,
  setupReport,
  type HostId,
} from "./setup.js";
import { packageVersion } from "./package-info.js";
import { jsonSchemaFor, schemaCatalog } from "./schema-catalog.js";
import { MAX_PAYLOAD_BYTES } from "./schemas.js";

const exitCodeHelp = `Exit codes: 0 success, 1 internal error, 2 usage or invalid input, 3 configuration error,
4 provider or decision failure, 5 validate found invalid state, 6 doctor found a failed
check, 130 cancelled by SIGINT, 143 cancelled by SIGTERM.`;

// Every command, in help order. A command with a tool reads one JSON request in the
// input shape of that MCP tool. A command with an answer writes what the answer returns
// and exits 0. main() runs a standalone command before it loads the engine, and
// execute() handles the others.
type Command = {
  summary: string;
  tool?: string;
  // The engine validates the request, so the CLI passes the parsed JSON through.
  answer?: (engine: DecisionEngine, request: never, call: CallOptions) => unknown;
  // A standalone command loads only what it needs, so a diagnostic command can report
  // invalid settings, and returns its exit code.
  standalone?: (options: StandaloneOptions) => number | Promise<number>;
  // The options a standalone command accepts, as its help shows them.
  options?: Option[];
  // A command that parses its own flags and prints its own help. main() passes it every
  // argument after its name, before any other parsing, and it returns its exit code.
  arguments?: (args: string[], signal: AbortSignal) => Promise<number>;
};

// Every option of a standalone command, as help shows it.
const optionFlags = {
  json: "--json",
  "no-discovery": "--no-discovery",
  provider: "--provider <id>",
  scope: "--scope <scope>",
  file: "--file <path>",
  apply: "--apply",
  host: "--host <host>",
} as const;

type Option = (typeof optionFlags)[keyof typeof optionFlags];

type StandaloneOptions = {
  json: boolean;
  discovery: boolean;
  provider?: string;
  hookScope?: string;
  file?: string;
  apply: boolean;
  host?: string;
  signal: AbortSignal;
};

function writeJson(value: unknown) {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

// `verdict setup codex` and `verdict setup claude-code`. --file overrides --scope.
function setupHook(host: HostId): Command {
  return {
    summary: `Preview or apply the action-policy hook for ${hostSpecs[host].label}.`,
    options: ["--scope <scope>", "--file <path>", "--apply", "--json"],
    standalone: ({ hookScope, file, apply, json }) => {
      const version = readHostVersion(host);
      const plan = planHook(host, chooseHookFile(host, { hookScope, file }, process.cwd()));
      const applied = apply && !plan.present ? applyHook(plan) : undefined;
      if (json) writeJson(setupReport(plan, version, applied));
      else {
        const report =
          applied === undefined ? formatPreview(plan, version) : formatApplied(host, applied);
        process.stdout.write(report + "\n");
      }
      return exitCodes.ok;
    },
  };
}

const commands: Record<string, Command> = {
  serve: { summary: "Start the MCP server on stdio." },
  decide: {
    tool: "decision_decide",
    summary: "Ask typed questions about a state.",
    answer: (engine, request, call) => engine.decide(request, call),
  },
  classify: {
    tool: "decision_classify",
    summary: "Choose one label for a state.",
    answer: (engine, request, call) => engine.classify(request, call),
  },
  boolean: {
    tool: "decision_boolean",
    summary: "Answer a yes or no question about a state.",
    answer: (engine, request, call) => engine.boolean(request, call),
  },
  score: {
    tool: "decision_score",
    summary: "Score a state against ordered criteria.",
    answer: (engine, request, call) => engine.score(request, call),
  },
  batch: {
    tool: "decision_batch",
    summary: "Ask the same questions about several states.",
    answer: (engine, request, call) => engine.batch(request, call),
  },
  gate: {
    tool: "decision_gate",
    summary: "Apply a local allow, review or block policy.",
    answer: (engine, request) => engine.gate(request),
  },
  run: {
    tool: "decision_run",
    summary: "Run a template with a state.",
    answer: (engine, request, call) => engine.run(request, call),
  },
  validate: { tool: "decision_validate", summary: "Check a state against a template." },
  cascade: {
    tool: "decision_cascade",
    summary: "Run a cascade routing profile.",
    answer: (engine, request, call) => engine.cascade(request, call),
  },
  consensus: {
    tool: "decision_consensus",
    summary: "Run a consensus routing profile.",
    answer: (engine, request, call) => engine.consensus(request, call),
  },
  "action-policy": {
    tool: "decision_action_policy",
    summary: "Evaluate a proposed tool call with the action policy.",
    answer: (engine, request, call) => engine.actionPolicy(request, call),
  },
  providers: { summary: "Report provider readiness." },
  templates: { summary: "List installed templates." },
  profiles: {
    summary: "List installed policy and routing profiles.",
    standalone: () => {
      writeJson(createDecisionEngine().profiles());
      return exitCodes.ok;
    },
  },
  "config show": {
    summary: "Show each setting, its source and its redacted value.",
    options: ["--json"],
    standalone: ({ json }) => {
      const report = inspectConfig(process.env);
      if (json) writeJson(report);
      else process.stdout.write(formatConfigReport(report) + "\n");
      return report.valid ? exitCodes.ok : exitCodes.configuration;
    },
  },
  doctor: {
    summary: "Check the runtime, the settings and each provider's readiness.",
    options: ["--json", "--no-discovery", "--host <host>"],
    standalone: async ({ json, discovery, host, signal }) => {
      if (host !== undefined && !isHostId(host)) {
        throw new DecisionError("invalid_request", `Choose --host ${hostIds.join(", ")}.`);
      }
      const report = await runDoctor({ env: process.env, discovery, signal, host });
      if (json) writeJson(report);
      else process.stdout.write(formatDoctorReport(report) + "\n");
      const invalid = report.checks.some(
        ({ name, status }) => name === "configuration" && status === "fail",
      );
      if (invalid) return exitCodes.configuration;
      return report.ok ? exitCodes.ok : exitCodes.unhealthy;
    },
  },
  init: {
    summary: "Write an example environment for one provider to stdout.",
    options: ["--provider <id>"],
    standalone: async ({ provider, signal }) => {
      process.stdout.write(envExample(await chooseProvider(provider, signal)) + "\n");
      return exitCodes.ok;
    },
  },
  "setup codex": setupHook("codex"),
  "setup claude-code": setupHook("claude-code"),
  "setup pi": {
    summary: "Preview the MCP server and policy extension commands for Pi.",
    options: ["--json"],
    standalone: ({ json }) => {
      const version = readHostVersion("pi");
      if (json) writeJson({ host: "pi", ...version, commands: piCommands() });
      else process.stdout.write(formatPiPreview(version) + "\n");
      return exitCodes.ok;
    },
  },
  eval: {
    summary: "Run an evaluation dataset, or compare two reports with eval compare.",
    arguments: async (args, signal) => {
      try {
        return await runEvalCommand(args, "verdict eval", exitCodes.usage, signal);
      } catch (error) {
        if (error instanceof EvalUsageError) throw new UsageError(error.message);
        // A cancellation exits with the code of its signal.
        if (error instanceof DecisionError && error.code === "cancelled") throw error;
        console.error(error instanceof Error ? error.message : "Evaluation failed.");
        return exitCodes.internal;
      }
    },
  },
  schema: {
    summary: "List the JSON Schemas of requests, results and definitions, or show one.",
    arguments: async (args) => {
      const [action, id, ...extra] = args;
      if (action === "--help") {
        process.stdout.write(schemaUsage + "\n");
        return exitCodes.ok;
      }
      if (action === "list" && id === undefined) {
        writeJson(schemaCatalog.map(({ id, title, kind }) => ({ id, title, kind })));
        return exitCodes.ok;
      }
      if (action === "show" && id !== undefined && extra.length === 0) {
        const entry = schemaCatalog.find((candidate) => candidate.id === id);
        if (entry === undefined) {
          throw new UsageError(`Unknown schema ID: ${id}. Run verdict schema list.`);
        }
        writeJson(jsonSchemaFor(entry));
        return exitCodes.ok;
      }
      throw new UsageError(schemaUsage);
    },
  },
  "models list": {
    summary: "List the models each provider reports, with their readiness.",
    options: ["--json"],
    standalone: async ({ json, signal }) => {
      const report = await listModels(createDecisionEngine(), signal);
      if (json) writeJson(report);
      else process.stdout.write(formatModelsReport(report) + "\n");
      return exitCodes.ok;
    },
  },
};

const schemaUsage = `Usage: verdict schema list
       verdict schema show <id>

list writes the ID, title and kind of each JSON Schema as JSON: the request and result of
each command, and the template and profile definition files. show writes one schema. The
package has the same schemas in schemas/<id>.json.

${exitCodeHelp}`;

// Two spaces separate the longest command name from its summary.
const nameWidth = Math.max(...Object.keys(commands).map((name) => name.length)) + 2;

const usage = `Usage: verdict <command> [--input <file>]
       verdict <command> --help
       verdict --version

Commands:
${Object.entries(commands)
  .map(([name, { summary }]) => `  ${name.padEnd(nameWidth)}${summary}`)
  .join("\n")}

Commands that take a request read JSON from --input or from stdin. Results go to stdout
as JSON, and diagnostics go to stderr.

${exitCodeHelp}`;

function commandUsage(name: string, { tool, summary, options = [] }: Command) {
  if (tool === undefined) {
    const synopsis = options.map((option) => ` [${option}]`).join("");
    return `Usage: verdict ${name}${synopsis}\n\n${summary}\n\n${exitCodeHelp}`;
  }
  return `Usage: verdict ${name} [--input <file>]

${summary}

Reads a JSON request from --input or from stdin, in the same shape as the input of the
${tool} MCP tool, and writes the result as JSON to stdout.
The input must be valid UTF-8 and at most 4 MiB.

${exitCodeHelp}`;
}

const exitCodes = {
  ok: 0,
  internal: 1,
  usage: 2,
  configuration: 3,
  provider: 4,
  invalid: 5,
  unhealthy: 6,
  cancelled: 130,
  terminated: 143,
} as const;

// A cancelled call exits with the code of the signal that cancelled it, so main() maps
// the cancelled code itself.
const errorExitCodes: Record<Exclude<DecisionErrorCode, "cancelled">, number> = {
  invalid_request: exitCodes.usage,
  configuration: exitCodes.configuration,
  timeout: exitCodes.provider,
  transport: exitCodes.provider,
  http: exitCodes.provider,
  invalid_response: exitCodes.provider,
  overload: exitCodes.provider,
  output_limit: exitCodes.provider,
};

class UsageError extends Error {}

const cancelled = () => new DecisionError("cancelled", "Decision cancelled.");

// Every request schema rejects a request whose compact JSON is over MAX_PAYLOAD_BYTES (1 MiB).
// Indented JSON can be larger on disk, so the raw input may be up to 4 MiB.
const MAX_INPUT_BYTES = 4 * MAX_PAYLOAD_BYTES;

// Reads the file or stdin and stops at MAX_INPUT_BYTES, before it parses anything, so an
// oversized or endless input fails without a provider call.
async function readInput(path: string | undefined, signal: AbortSignal): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    const source = path === undefined ? process.stdin : createReadStream(path);
    // A signal destroys the stream, so a read that waits for more input ends.
    for await (const chunk of addAbortSignal(signal, source)) {
      size += (chunk as Buffer).byteLength;
      if (size > MAX_INPUT_BYTES) {
        source.destroy();
        throw new UsageError("The input is larger than 4 MiB.");
      }
      chunks.push(chunk as Buffer);
    }
  } catch (error) {
    if (error instanceof UsageError) throw error;
    if (signal.aborted) throw cancelled();
    throw new UsageError("Could not read the input.");
  }
  let text: string;
  try {
    // ignoreBOM keeps a byte order mark, which JSON.parse rejects, as before.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new UsageError("The input is not valid UTF-8.");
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
  const answer = Object.hasOwn(commands, command) ? commands[command].answer : undefined;
  if (answer !== undefined) {
    write(await answer(engine, (await readInput(input, signal)) as never, { signal }));
    return exitCodes.ok;
  }
  switch (command) {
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

// Runs a command and maps its error to an exit code. The command calls cancelOnSignals
// when SIGINT and SIGTERM should cancel it through the signal.
async function runCommand(
  task: (signal: AbortSignal, cancelOnSignals: () => void) => Promise<number>,
): Promise<number> {
  const controller = new AbortController();
  // The first signal decides the exit code: 128 plus the signal number, as shells report.
  let cancelExitCode: number = exitCodes.cancelled;
  const cancelOn = (signal: NodeJS.Signals, exitCode: number) =>
    process.once(signal, () => {
      if (!controller.signal.aborted) cancelExitCode = exitCode;
      controller.abort();
    });
  const cancelOnSignals = () => {
    cancelOn("SIGINT", exitCodes.cancelled);
    cancelOn("SIGTERM", exitCodes.terminated);
  };
  try {
    return await task(controller.signal, cancelOnSignals);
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

async function main(): Promise<number> {
  const [first, ...rest] = process.argv.slice(2);
  const ownArguments =
    first !== undefined && Object.hasOwn(commands, first) ? commands[first].arguments : undefined;
  if (ownArguments !== undefined) {
    return runCommand((signal, cancelOnSignals) => {
      cancelOnSignals();
      return ownArguments(rest, signal);
    });
  }
  let command: string | undefined;
  let input: string | undefined;
  let standaloneOptions: Omit<StandaloneOptions, "signal"> = {
    json: false,
    discovery: true,
    apply: false,
  };
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        input: { type: "string" },
        help: { type: "boolean" },
        version: { type: "boolean" },
        json: { type: "boolean" },
        "no-discovery": { type: "boolean" },
        provider: { type: "string" },
        scope: { type: "string" },
        file: { type: "string" },
        apply: { type: "boolean" },
        host: { type: "string" },
      },
    });
    // Help and the version need no settings, so they never load the engine.
    if (values.version && positionals.length === 0) {
      process.stdout.write(packageVersion + "\n");
      return exitCodes.ok;
    }
    // A command name can have two words, such as `config show`.
    const name = positionals.join(" ");
    const known = Object.hasOwn(commands, name);
    if (values.help) {
      // One known command gets its own help; anything else gets the general usage.
      process.stdout.write((known ? commandUsage(name, commands[name]) : usage) + "\n");
      return exitCodes.ok;
    }
    if (!known || values.version) throw new UsageError(usage);
    const accepted = commands[name].options ?? [];
    // A standalone command takes no request, so --input is an unknown option for it.
    if (values.input !== undefined && commands[name].standalone !== undefined) {
      throw new UsageError(usage);
    }
    for (const [option, flag] of Object.entries(optionFlags)) {
      const given = values[option as keyof typeof optionFlags];
      if (given !== undefined && given !== false && !accepted.includes(flag)) {
        throw new UsageError(usage);
      }
    }
    command = name;
    input = values.input;
    standaloneOptions = {
      json: values.json === true,
      discovery: values["no-discovery"] !== true,
      provider: values.provider,
      hookScope: values.scope,
      file: values.file,
      apply: values.apply === true,
      host: values.host,
    };
  } catch (error) {
    console.error(error instanceof UsageError ? error.message : usage);
    return exitCodes.usage;
  }

  const name = command;
  return runCommand(async (signal, cancelOnSignals) => {
    const { standalone } = commands[name];
    if (standalone !== undefined) {
      cancelOnSignals();
      return await standalone({ ...standaloneOptions, signal });
    }
    const engine = createDecisionEngine();
    if (name === "serve") {
      if (input !== undefined) throw new UsageError(usage);
      void serveStdio(() => engine.createMcpServer());
      console.error("Decision Models MCP server running on stdio");
      return exitCodes.ok;
    }
    cancelOnSignals();
    return await execute(name, engine, input, signal);
  });
}

process.exitCode = await main();
