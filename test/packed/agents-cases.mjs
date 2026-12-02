// Keep these small: the original live suite still builds the full Agents graph.
// These probes separate what jsDelivr cannot build from what the plugin must resolve.
export const agentsCases = [
  {
    // jsDelivr answers HTTP 200 with a stub that throws, because Agents imports async_hooks.
    // The plugin must warn, and a strict build must reject the missing export.
    id: "jsdelivr-esm-agents-export",
    provider: "jsdelivr-esm",
    source: 'import { McpAgent } from "agents/mcp"; globalThis.smokeResult = typeof McpAgent;',
    versions: { agents: "0.0.95" },
    buildOptions: { logOverride: { "import-is-undefined": "error" } },
    deny: /Import "McpAgent" will always be undefined/u,
    requiredWarnings: [/jsDelivr could not build .*agents@0\.0\.95\/mcp\/\+esm.*async_hooks/u],
  },
  {
    // jsDelivr builds the exported subpath; it answers 404 for the unexported dist file path.
    id: "jsdelivr-esm-mcp-server",
    provider: "jsdelivr-esm",
    source:
      'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"; export { McpServer };',
    format: "esm",
    versions: { "@modelcontextprotocol/sdk": "1.9.0" },
    inputs: [/@modelcontextprotocol\/sdk@1\.9\.0\/server\/mcp\.js\/\+esm$/u],
    forbiddenRequests: [/@modelcontextprotocol\/sdk@1\.9\.0\/dist\//u],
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
