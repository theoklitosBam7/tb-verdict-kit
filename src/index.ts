import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { readTelemetryConfig } from "./config.js";
import { DecisionError } from "./errors.js";
import { createTelemetrySink } from "./telemetry/sink.js";
import { readPolicyAdapterMode } from "./policy/events.js";
import { loadPolicyProfile } from "./policy/registry.js";
import { getProviderRegistry } from "./providers/index.js";
import { loadCascadeRegistry } from "./routing/cascade.js";
import { loadActionPolicyConsensus, loadConsensusRegistry } from "./routing/consensus.js";
import { createServer } from "./server.js";
import { loadTemplateRegistry } from "./templates/registry.js";

try {
  const registry = getProviderRegistry();
  const templates = loadTemplateRegistry(process.env.DECISION_TEMPLATE_DIR);
  const profile = loadPolicyProfile(process.env.DECISION_POLICY_PROFILE, templates);
  const mode = readPolicyAdapterMode(process.env.DECISION_ACTION_POLICY_MODE);
  const cascades = loadCascadeRegistry(templates);
  const telemetry = createTelemetrySink(readTelemetryConfig(process.env));
  const consensuses = loadConsensusRegistry(templates);
  const actionConsensus = loadActionPolicyConsensus(
    process.env.DECISION_ACTION_POLICY_CONSENSUS,
    consensuses,
    profile,
    registry,
  );
  void serveStdio(() =>
    createServer(
      registry,
      templates,
      profile,
      mode,
      cascades,
      consensuses,
      actionConsensus,
      telemetry,
    ),
  );
  console.error("Decision Models MCP server running on stdio");
} catch (error) {
  console.error(
    error instanceof DecisionError
      ? error.message
      : "Could not initialize the Decision Models MCP server.",
  );
  process.exitCode = 1;
}
