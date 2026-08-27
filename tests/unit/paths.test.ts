import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { homedir } from "os";
import { join, isAbsolute } from "path";
import { stateDir, statePath, resolveStatePath } from "../../src/paths";

describe("paths", () => {
  const saved: Record<string, string | undefined> = {};
  const keys = ["BETTERCALLCLAUDE_STATE_DIR", "XDG_STATE_HOME"];

  beforeEach(() => {
    for (const key of keys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key]!;
    }
  });

  describe("stateDir", () => {
    it("defaults to ~/.better-call-claude", () => {
      expect(stateDir()).toBe(join(homedir(), ".better-call-claude"));
    });

    it("honours XDG_STATE_HOME", () => {
      process.env.XDG_STATE_HOME = "/xdg/state";
      expect(stateDir()).toBe(join("/xdg/state", "better-call-claude"));
    });

    it("lets BETTERCALLCLAUDE_STATE_DIR win over XDG_STATE_HOME", () => {
      process.env.XDG_STATE_HOME = "/xdg/state";
      process.env.BETTERCALLCLAUDE_STATE_DIR = "/explicit/state";
      expect(stateDir()).toBe("/explicit/state");
    });

    it("is always absolute, even when the override is relative", () => {
      // A relative state dir would resolve against the user's project cwd,
      // which is exactly the stray-data/-directory bug this guards against.
      process.env.BETTERCALLCLAUDE_STATE_DIR = "relative-state";
      expect(isAbsolute(stateDir())).toBe(true);
    });
  });

  describe("resolveStatePath", () => {
    it("keeps absolute paths untouched", () => {
      expect(resolveStatePath("/var/lib/bcc")).toBe("/var/lib/bcc");
    });

    it("anchors relative paths to the state dir, never to cwd", () => {
      process.env.BETTERCALLCLAUDE_STATE_DIR = "/state";
      expect(resolveStatePath("baileys-auth")).toBe("/state/baileys-auth");
      expect(resolveStatePath("baileys-auth").startsWith(process.cwd())).toBe(false);
    });
  });

  describe("statePath", () => {
    it("joins segments under the state dir", () => {
      process.env.BETTERCALLCLAUDE_STATE_DIR = "/state";
      expect(statePath("daemon.log")).toBe("/state/daemon.log");
      expect(statePath("a", "b")).toBe("/state/a/b");
    });
  });
});
