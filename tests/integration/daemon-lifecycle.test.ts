import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, existsSync, openSync, closeSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

/**
 * End-to-end coverage of the daemon / stateless-shim split.
 *
 * The daemon is spawned as a real subprocess so this exercises what actually
 * ships: port ownership, the bearer-token boundary, and the fact that the
 * daemon never writes into the caller's project directory.
 */

const ENTRY = resolve(import.meta.dir, "../../src/index.ts");

/**
 * Bun.spawn rather than child_process.spawn on purpose: other suites install a
 * process-wide mock.module("child_process", ...), which would otherwise hand
 * this test a fake process that never starts anything.
 */
function spawnDaemon(cwd: string, env: NodeJS.ProcessEnv, logPath: string) {
  const fd = openSync(logPath, "a");
  const proc = Bun.spawn(["bun", "run", ENTRY, "--daemon"], {
    cwd,
    env: env as Record<string, string>,
    stdin: "ignore",
    stdout: fd,
    stderr: fd,
  });
  return { proc, closeLog: () => closeSync(fd) };
}

function readLog(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "(no output)";
  }
}

/** Ask the OS for a port, then release it. */
async function freePort(): Promise<number> {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = server.port;
  server.stop(true);
  return port;
}

function daemonEnv(stateDir: string, port: number): NodeJS.ProcessEnv {
  return {
    ...process.env,
    BETTERCALLCLAUDE_PHONE_PROVIDER: "telnyx",
    BETTERCALLCLAUDE_PHONE_ACCOUNT_SID: "conn-test",
    BETTERCALLCLAUDE_PHONE_AUTH_TOKEN: "KEY_test",
    BETTERCALLCLAUDE_PHONE_NUMBER: "+15551234567",
    BETTERCALLCLAUDE_USER_PHONE_NUMBER: "+15559876543",
    BETTERCALLCLAUDE_OPENAI_API_KEY: "sk-test",
    BETTERCALLCLAUDE_PORT: String(port),
    BETTERCALLCLAUDE_STATE_DIR: stateDir,
    // Keep the test offline: no Tailscale probing, no WhatsApp socket.
    BETTERCALLCLAUDE_PUBLIC_URL: `http://127.0.0.1:${port}`,
    BETTERCALLCLAUDE_WHATSAPP_PROVIDER: "",
  };
}

async function waitForHealth(port: number, timeoutMs = 30000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (response.ok) return await response.json();
    } catch {
      // Not up yet.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`daemon on ${port} never became healthy`);
}

describe("daemon lifecycle", () => {
  let stateDir: string;
  let projectDir: string;
  let port: number;
  let daemon: ReturnType<typeof spawnDaemon>;
  let token: string;
  let baseUrl: string;
  let daemonLog: string;

  beforeAll(async () => {
    stateDir = mkdtempSync(join(tmpdir(), "bcc-state-"));
    projectDir = mkdtempSync(join(tmpdir(), "bcc-project-"));
    port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    daemonLog = join(stateDir, "test-daemon.log");

    // Deliberately started from a "project" directory to prove nothing is
    // written there.
    daemon = spawnDaemon(projectDir, daemonEnv(stateDir, port), daemonLog);

    try {
      await waitForHealth(port);
    } catch (error) {
      throw new Error(`${(error as Error).message}\n--- daemon output ---\n${readLog(daemonLog)}`);
    }
    token = readFileSync(join(stateDir, "daemon-token"), "utf8").trim();
  }, 60000);

  afterAll(async () => {
    daemon?.proc.kill();
    daemon?.closeLog();
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  describe("state directory", () => {
    it("keeps all state out of the working directory", () => {
      // The original bug: a relative "data/baileys-auth" default meant every
      // project Claude Code opened got a stray data/ folder.
      expect(existsSync(join(projectDir, "data"))).toBe(false);
      expect(existsSync(join(projectDir, "daemon.log"))).toBe(false);
      expect(existsSync(join(projectDir, "baileys-auth"))).toBe(false);
    });

    it("stores the control token in the state directory", () => {
      expect(existsSync(join(stateDir, "daemon-token"))).toBe(true);
      expect(token).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  describe("/health", () => {
    it("identifies the service so the shim never adopts a stranger's port", async () => {
      const health = await (await fetch(`${baseUrl}/health`)).json();
      expect(health.service).toBe("better-call-claude");
      expect(health.status).toBe("ok");
    });

    it("withholds operational detail from unauthenticated callers", async () => {
      // /health is reachable through a public tunnel, so it must not leak
      // conversation state or message content.
      const health = await (await fetch(`${baseUrl}/health`)).json();
      expect(health.activeConversations).toBeUndefined();
      expect(health.baileys).toBeUndefined();
      expect(health.publicUrl).toBeUndefined();
    });

    it("returns full diagnostics to an authenticated caller", async () => {
      const health = await (
        await fetch(`${baseUrl}/health`, { headers: { Authorization: `Bearer ${token}` } })
      ).json();
      expect(health.activeConversations).toBeDefined();
      expect(health.publicUrl).toBe(baseUrl);
    });
  });

  describe("authentication", () => {
    it("rejects an unauthenticated control call", async () => {
      const response = await fetch(`${baseUrl}/control/tool`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "get_call_status", arguments: { conversation_id: "x" } }),
      });
      expect(response.status).toBe(401);
    });

    it("rejects a wrong token", async () => {
      const response = await fetch(`${baseUrl}/control/tool`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${"0".repeat(64)}` },
        body: JSON.stringify({ name: "get_call_status", arguments: { conversation_id: "x" } }),
      });
      expect(response.status).toBe(401);
    });

    it("rejects unauthenticated access to the spawned-task API", async () => {
      // Without this, anyone who learned the tunnel URL could send WhatsApp
      // messages and place phone calls as the user.
      for (const path of ["/api/whatsapp", "/api/sms", "/api/call"]) {
        const response = await fetch(`${baseUrl}${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "hello" }),
        });
        expect(response.status).toBe(401);
      }
    });
  });

  describe("/control/tool", () => {
    async function callTool(name: string, args: Record<string, unknown>, cwd = projectDir) {
      const response = await fetch(`${baseUrl}/control/tool`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name, arguments: args, cwd }),
      });
      expect(response.status).toBe(200);
      const result = await response.json();
      return { result, payload: JSON.parse(result.content[0].text) };
    }

    it("reports a missing conversation as a tool error, not an HTTP failure", async () => {
      const { result, payload } = await callTool("get_call_status", { conversation_id: "nope" });
      expect(result.isError).toBe(true);
      expect(payload.error).toContain("not found");
    });

    it("rejects an unknown tool by name", async () => {
      const { payload } = await callTool("not_a_tool", {});
      expect(payload.error).toContain("Unknown tool");
    });

    it("times out waiting for a message rather than hanging", async () => {
      const { payload } = await callTool("receive_inbound_message", {
        channel: "any",
        timeout_ms: 250,
      });
      expect(payload.success).toBe(false);
      expect(payload.error).toContain("timeout");
    });

    it("adopts the caller's working directory", async () => {
      await callTool("get_call_status", { conversation_id: "nope" }, projectDir);
      const health = await (
        await fetch(`${baseUrl}/health`, { headers: { Authorization: `Bearer ${token}` } })
      ).json();
      expect(health.workingDir).toBe(projectDir);
    });
  });

  describe("single instance", () => {
    it("makes a second daemon on the same port stand down", async () => {
      const secondLog = join(stateDir, "second-daemon.log");
      const second = spawnDaemon(projectDir, daemonEnv(stateDir, port), secondLog);

      const code = await Promise.race([
        second.proc.exited,
        new Promise<number>((r) => setTimeout(() => { second.proc.kill(); r(-1); }, 30000)),
      ]);
      second.closeLog();

      expect(code).toBe(0);
      expect(readLog(secondLog)).toContain("already in use");

      // The original daemon is untouched.
      const health = await (await fetch(`${baseUrl}/health`)).json();
      expect(health.service).toBe("better-call-claude");
    }, 40000);
  });

  describe("shutdown", () => {
    it("stops on an authenticated shutdown request", async () => {
      const response = await fetch(`${baseUrl}/control/shutdown`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);

      const deadline = Date.now() + 15000;
      let alive = true;
      while (Date.now() < deadline && alive) {
        await new Promise((r) => setTimeout(r, 200));
        try {
          await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(500) });
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
    }, 20000);
  });
});
