/**
 * Daemon client
 * Used by the stateless MCP shim to reach the long-lived Better Call Claude
 * daemon: discovers it, starts it if it isn't running, and forwards tool calls.
 */

import { spawn } from "child_process";
import { existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { randomBytes } from "crypto";
import { statePath, stateDir } from "./paths.js";

export const DAEMON_SERVICE_ID = "better-call-claude";

export interface DaemonHealth {
  service?: string;
  status?: string;
  version?: string;
  pid?: number;
  publicUrl?: string;
  [key: string]: unknown;
}

export function tokenFile(): string {
  return statePath("daemon-token");
}

export function pidFile(): string {
  return statePath("daemon.pid");
}

export function logFile(): string {
  return statePath("daemon.log");
}

function ensureStateDir(): void {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
}

/**
 * Read the shared control token, creating it on first use.
 * The token authenticates the MCP shim (and spawned Claude sessions) to the
 * daemon's HTTP surface, which may be publicly reachable via a tunnel.
 */
export function readOrCreateToken(): string {
  ensureStateDir();
  const file = tokenFile();
  try {
    const existing = readFileSync(file, "utf8").trim();
    if (existing) return existing;
  } catch {
    // Not created yet, so fall through.
  }

  const token = randomBytes(32).toString("hex");
  try {
    writeFileSync(file, token + "\n", { mode: 0o600, flag: "wx" });
    return token;
  } catch {
    // Lost a race with another process; whatever landed on disk wins.
    const raced = readFileSync(file, "utf8").trim();
    if (!raced) throw new Error(`Control token at ${file} is empty`);
    return raced;
  }
}

/** Read the token without creating one. Returns null when absent. */
export function readTokenIfPresent(): string | null {
  try {
    const token = readFileSync(tokenFile(), "utf8").trim();
    return token || null;
  } catch {
    return null;
  }
}

export function daemonBaseUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/** Probe the daemon's health endpoint. Returns null when nothing answers. */
export async function probeDaemon(port: number, timeoutMs = 1500): Promise<DaemonHealth | null> {
  try {
    const response = await fetch(`${daemonBaseUrl(port)}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const health = (await response.json()) as DaemonHealth;
    // Refuse to talk to some unrelated service squatting on the port.
    return health?.service === DAEMON_SERVICE_ID ? health : null;
  } catch {
    return null;
  }
}

/**
 * Spawn the daemon as a detached background process.
 * Its stdio goes to a log file so it survives this process exiting.
 */
export function spawnDaemon(): number | undefined {
  ensureStateDir();
  readOrCreateToken(); // make sure the daemon and shim agree on a token

  const entry = process.argv[1];
  if (!entry) throw new Error("Cannot locate the Better Call Claude entrypoint to start the daemon");

  const out = openSync(logFile(), "a");
  const child = spawn(process.execPath, [entry, "--daemon"], {
    detached: true,
    stdio: ["ignore", out, out],
    // The daemon must not inherit the shim's project cwd; that is what used to
    // create a stray data/ directory in whatever project Claude Code opened.
    cwd: stateDir(),
    env: {
      ...process.env,
      // Where a pre-3.2 ./data/baileys-auth would live, if the user has one.
      BETTERCALLCLAUDE_LEGACY_DATA_DIR: process.env.BETTERCALLCLAUDE_LEGACY_DATA_DIR || process.cwd(),
    },
  });
  child.unref();
  return child.pid;
}

/**
 * Return a healthy daemon, starting one if needed.
 * Concurrent shims race harmlessly: the loser fails to bind the port and exits,
 * and both end up polling the same winner.
 */
export async function ensureDaemon(port: number, startupTimeoutMs = 30000): Promise<DaemonHealth> {
  const existing = await probeDaemon(port);
  if (existing) return existing;

  console.error("[MCP] No daemon running, starting one in the background...");
  spawnDaemon();

  const deadline = Date.now() + startupTimeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const health = await probeDaemon(port);
    if (health) {
      console.error(`[MCP] Daemon ready (pid ${health.pid ?? "?"})`);
      return health;
    }
  }

  throw new Error(
    `Better Call Claude daemon did not become healthy within ${startupTimeoutMs}ms. ` +
      `Check ${logFile()} for details.`
  );
}

export interface ToolCallResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
  /** The MCP SDK's ServerResult is an open shape; keep this assignable to it. */
  [key: string]: unknown;
}

/**
 * Forward one MCP tool call to the daemon.
 * `cwd` travels with the call so spawned Claude sessions work in the directory
 * of the Claude Code session that asked, not the daemon's own directory.
 */
export async function callDaemonTool(
  port: number,
  name: string,
  args: Record<string, unknown> | undefined,
  cwd: string,
): Promise<ToolCallResult> {
  const token = readOrCreateToken();

  // Tool calls block for as long as they wait on a human; give them room.
  const requested = typeof args?.timeout_ms === "number" ? args.timeout_ms : 180000;
  const timeoutMs = Math.max(60000, requested + 30000);

  const response = await fetch(`${daemonBaseUrl(port)}/control/tool`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ name, arguments: args ?? {}, cwd }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (response.status === 401 || response.status === 403) {
    throw new Error(
      `Daemon rejected the control token. Delete ${tokenFile()} and restart the daemon to re-pair.`
    );
  }

  if (!response.ok) {
    throw new Error(`Daemon returned ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }

  return (await response.json()) as ToolCallResult;
}

/** Ask a running daemon to shut down. Returns false when none was running. */
export async function stopDaemon(port: number): Promise<boolean> {
  const token = readTokenIfPresent();
  if (!token) return false;
  try {
    const response = await fetch(`${daemonBaseUrl(port)}/control/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export function writePidFile(): void {
  ensureStateDir();
  writeFileSync(pidFile(), String(process.pid), { mode: 0o600 });
}

export function removePidFile(): void {
  try {
    if (existsSync(pidFile())) unlinkSync(pidFile());
  } catch {
    // best effort
  }
}
