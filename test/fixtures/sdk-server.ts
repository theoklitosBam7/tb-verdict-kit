import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { fixtureEngine } from "./engine.js";

void serveStdio(() => fixtureEngine().engine.createMcpServer());
