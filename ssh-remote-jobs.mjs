#!/usr/bin/env node
// Keep stdout exclusively for the MCP protocol when started by a client.
const first = process.argv[2];
if (!first || first === "--project" || first.startsWith("--project=")) {
  await import("./mcp.mjs");
} else {
  await import("./cli.mjs");
}
