import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { DecisionError } from "./errors.js";
import { getProviderRegistry } from "./providers/index.js";
import { createServer } from "./server.js";

try {
  const registry = getProviderRegistry();
  void serveStdio(() => createServer(registry));
  console.error("Decision Models MCP server running on stdio");
} catch (error) {
  console.error(error instanceof DecisionError ? error.message : "Invalid provider configuration.");
  process.exitCode = 1;
}
