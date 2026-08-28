#!/usr/bin/env node
/**
 * Better Call Claude entrypoint
 *
 * Two roles live behind this one file:
 *
 *   default    a STATELESS MCP server. It holds no conversations, opens no
 *              sockets and binds no ports; it answers ListTools from a static
 *              table and forwards every tool call to the daemon over loopback.
 *              Starting, stopping or restarting it costs nothing.
 *
 *   --daemon   the stateful background process that actually owns the phone
 *              line, the WhatsApp socket and the conversation store.
 *
 * The shim starts the daemon on first use, so nothing extra to run by hand.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { TOOL_DEFINITIONS } from "./tools.js";
import { loadConfig } from "./config.js";
import { PACKAGE_VERSION } from "./version.js";
import {
  ensureDaemon,
  callDaemonTool,
  probeDaemon,
  stopDaemon,
  logFile,
  type ToolCallResult,
} from "./daemon-client.js";
import { stateDir } from "./paths.js";

const config = loadConfig();

function toolError(message: string): ToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify({ success: false, error: message }) }],
    isError: true,
  };
}

async function runMcpShim(): Promise<void> {
  const server = new Server(
    {
      name: "better-call-claude",
      version: PACKAGE_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  // Answered locally so the tool list is available even before the daemon runs.
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_DEFINITIONS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    try {
      await ensureDaemon(config.port);
      // The daemon runs from its own state directory, so tell it where this
      // Claude Code session lives; spawned work happens there.
      return await callDaemonTool(config.port, name, args, process.cwd());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[MCP] Tool ${name} failed:`, message);
      return toolError(message);
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[MCP] better-call-claude v${PACKAGE_VERSION} ready (stateless shim)`);

  // Exiting on stdin close keeps the shim from lingering, and deliberately does
  // NOT stop the daemon: other sessions may still be using it, and inbound
  // calls and WhatsApp messages must keep arriving.
  const exit = () => {
    void server.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", exit);
  process.on("SIGTERM", exit);
  process.stdin.on("end", exit);
  process.stdin.on("close", exit);
}

async function printDaemonStatus(): Promise<void> {
  const health = await probeDaemon(config.port, 3000);
  if (!health) {
    console.log(`daemon: not running (port ${config.port})`);
    console.log(`state:  ${stateDir()}`);
    console.log(`log:    ${logFile()}`);
    process.exit(1);
  }
  console.log(`daemon:  running (pid ${health.pid ?? "?"}, v${health.version ?? "?"})`);
  console.log(`port:    ${config.port}`);
  console.log(`state:   ${stateDir()}`);
  console.log(`log:     ${logFile()}`);
}

function printHelp(): void {
  console.log(`better-call-claude v${PACKAGE_VERSION}

Usage:
  better-call-claude               Run the MCP server (stdio). Starts the daemon on demand.
  better-call-claude --daemon      Run the background daemon in the foreground.
  better-call-claude --status      Show whether the daemon is running.
  better-call-claude --stop        Ask a running daemon to shut down.
  better-call-claude --pair        Pair WhatsApp by scanning a QR code (Baileys).
  better-call-claude --version     Print the version.

State directory: ${stateDir()}
Daemon log:      ${logFile()}`);
}

/**
 * Pair WhatsApp by scanning a QR code.
 *
 * Exposed as a flag because `scripts/` is not part of the published package;
 * an npm install previously had no way to pair at all.
 */
async function pairWhatsApp(): Promise<void> {
  if ((globalThis as { Bun?: unknown }).Bun) {
    console.error(
      "[Pair] Warning: Baileys pairing needs Node's WebSocket 'upgrade' event, " +
        "which Bun does not emit. If the QR never appears, retry with: node $(which better-call-claude) --pair"
    );
  }

  const { BaileysClient } = await import("./baileys.js");
  const authDir = config.baileysAuthDir;

  console.log("=== Baileys WhatsApp Pairing ===");
  console.log(`Auth directory: ${authDir}`);
  console.log("");
  console.log("1. Open WhatsApp on your phone");
  console.log("2. Go to Settings > Linked Devices > Link a Device");
  console.log("3. Scan the QR code below");
  console.log("");

  const client = new BaileysClient(authDir, { printQR: true });
  try {
    await client.connect();
    // Let the credential writes flush before we tear the socket down.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    console.log("\nPaired successfully. Session saved.");
    console.log("Restart the daemon to pick it up: better-call-claude --stop");
  } finally {
    client.disconnect();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    return;
  }

  if (args.includes("--version") || args.includes("-v")) {
    console.log(PACKAGE_VERSION);
    return;
  }

  if (args.includes("--status") || args.includes("--daemon-status")) {
    await printDaemonStatus();
    return;
  }

  if (args.includes("--stop") || args.includes("--daemon-stop")) {
    const stopped = await stopDaemon(config.port);
    console.log(stopped ? "daemon: shutting down" : "daemon: not running");
    return;
  }

  if (args.includes("--pair")) {
    await pairWhatsApp();
    return;
  }

  if (args.includes("--daemon")) {
    const { runDaemon } = await import("./daemon.js");
    await runDaemon();
    return;
  }

  await runMcpShim();
}

main().catch((error) => {
  console.error("[Fatal] Failed to start:", error);
  process.exit(1);
});
