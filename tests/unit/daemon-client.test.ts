import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  readOrCreateToken,
  readTokenIfPresent,
  tokenFile,
  daemonBaseUrl,
  probeDaemon,
  DAEMON_SERVICE_ID,
} from "../../src/daemon-client";

describe("daemon-client", () => {
  let dir: string;
  let savedStateDir: string | undefined;

  beforeEach(() => {
    savedStateDir = process.env.BETTERCALLCLAUDE_STATE_DIR;
    dir = mkdtempSync(join(tmpdir(), "bcc-client-"));
    process.env.BETTERCALLCLAUDE_STATE_DIR = dir;
  });

  afterEach(() => {
    if (savedStateDir === undefined) delete process.env.BETTERCALLCLAUDE_STATE_DIR;
    else process.env.BETTERCALLCLAUDE_STATE_DIR = savedStateDir;
    rmSync(dir, { recursive: true, force: true });
  });

  describe("control token", () => {
    it("creates a token on first use and reuses it afterwards", () => {
      const first = readOrCreateToken();
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(readOrCreateToken()).toBe(first);
    });

    it("writes the token owner-readable only", () => {
      readOrCreateToken();
      // The token authorises placing calls and sending messages as the user.
      expect(statSync(tokenFile()).mode & 0o077).toBe(0);
    });

    it("returns null before a token exists, without creating one", () => {
      expect(readTokenIfPresent()).toBeNull();
      expect(() => readFileSync(tokenFile())).toThrow();
    });

    it("adopts a token another process wrote first", () => {
      writeFileSync(tokenFile(), "pre-existing-token\n", { mode: 0o600 });
      expect(readOrCreateToken()).toBe("pre-existing-token");
    });
  });

  describe("daemonBaseUrl", () => {
    it("binds discovery to loopback", () => {
      expect(daemonBaseUrl(3333)).toBe("http://127.0.0.1:3333");
    });
  });

  describe("probeDaemon", () => {
    it("returns null when nothing is listening", async () => {
      // Port 1 is privileged and never ours.
      expect(await probeDaemon(1, 300)).toBeNull();
    });

    it("rejects an unrelated service squatting on the port", async () => {
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => Response.json({ service: "something-else", status: "ok" }),
      });
      try {
        expect(await probeDaemon(server.port, 1000)).toBeNull();
      } finally {
        server.stop(true);
      }
    });

    it("accepts our own daemon", async () => {
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => Response.json({ service: DAEMON_SERVICE_ID, status: "ok", pid: 42 }),
      });
      try {
        const health = await probeDaemon(server.port, 1000);
        expect(health?.pid).toBe(42);
      } finally {
        server.stop(true);
      }
    });
  });
});
