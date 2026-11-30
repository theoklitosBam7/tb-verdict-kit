import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createDecisionEngine } from "./engine.js";
import { DecisionError } from "./errors.js";

try {
  const engine = createDecisionEngine();
  void serveStdio(() => engine.createMcpServer());
  console.error("Decision Models MCP server running on stdio");
} catch (error) {
  console.error(
    error instanceof DecisionError
      ? error.message
      : "Could not initialize the Decision Models MCP server.",
  );
  process.exitCode = 1;
}
