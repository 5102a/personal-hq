import readline from "node:readline";
import { createFactoryKernel, type SoftwareFactoryKernel } from "../kernel/kernel.js";
import { handleMcpJsonRpc, type JsonRpcRequest } from "./handler.js";

export { handleMcpJsonRpc, MCP_PROTOCOL_VERSION, MCP_TOOLS, type JsonRpcRequest, type JsonRpcResponse } from "./handler.js";

export interface McpStdioOptions {
  kernel?: SoftwareFactoryKernel;
  homeDir?: string;
}

/**
 * Starts a clean JSON-RPC 2.0 MCP Server over newline-delimited stdin/stdout.
 * All diagnostic logging is strictly routed to stderr so stdout remains valid JSON-RPC.
 */
export function startMcpStdioServer(opts?: McpStdioOptions): Promise<void> {
  const kernel = opts?.kernel ?? createFactoryKernel({ homeDir: opts?.homeDir });

  return new Promise<void>((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    });

    const writeResponse = (obj: unknown) => {
      process.stdout.write(JSON.stringify(obj) + "\n");
    };

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      void (async () => {
        try {
          const parsed = JSON.parse(trimmed) as JsonRpcRequest;
          const resp = await handleMcpJsonRpc(kernel, parsed);
          if (resp) {
            writeResponse(resp);
          }
        } catch (err) {
          writeResponse({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32700,
              message: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
            },
          });
        }
      })();
    });

    rl.on("close", () => {
      resolve();
    });
  });
}
