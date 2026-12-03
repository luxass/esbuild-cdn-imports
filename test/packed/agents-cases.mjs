// Keep these small: the original live suite still builds the full Agents graph.
// These probes separate missing transforms from extensionless raw imports.
export const agentsCases = [
  {
    id: "jsdelivr-esm-agents-export",
    provider: "jsdelivr-esm",
    source: 'import { McpAgent } from "agents/mcp"; globalThis.smokeResult = typeof McpAgent;',
    versions: { agents: "0.0.95" },
    buildOptions: { logOverride: { "import-is-undefined": "error" } },
    issue: "jsDelivr can return HTTP 200 with a throw stub instead of the named export.",
  },
  {
    id: "jsdelivr-esm-mcp-server",
    provider: "jsdelivr-esm",
    source:
      'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"; export { McpServer };',
    format: "esm",
    versions: { "@modelcontextprotocol/sdk": "1.9.0" },
    issue: "The published MCP server file exists, but its transformed /+esm URL returns 404.",
  },
  ...["jsdelivr-raw", "unpkg-raw"].map((provider) => ({
    id: `${provider}-opentelemetry-extensionless`,
    provider,
    source:
      'import { trace } from "@opentelemetry/api"; globalThis.smokeResult = typeof trace.getTracer;',
    versions: { "@opentelemetry/api": "1.9.0" },
    expected: "function",
    ...(provider === "jsdelivr-raw"
      ? { issue: "The raw build requests baggage/utils instead of baggage/utils.js." }
      : {}),
  })),
];
