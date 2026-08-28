/**
 * Transport Layer - Tailscale Funnel
 * Provides public URLs via Tailscale Funnel (free, unlimited tunnels).
 *
 * Tailscale is entirely optional. When it is missing, logged out, or Funnel is
 * not permitted, start() throws a descriptive error and the daemon falls back to
 * localhost. WhatsApp over Baileys keeps working; only provider webhooks stop.
 *
 * This runs inside a background daemon, so it is strictly NON-INTERACTIVE: it
 * never launches `tailscale up`, never opens the Tailscale app, and never waits
 * on a browser login. It prints what to run and gets out of the way.
 */

import { execFile, spawn } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

/** Candidate locations for the CLI when it isn't on PATH. */
const TAILSCALE_PATHS = [
  "/usr/local/bin/tailscale",
  "/opt/homebrew/bin/tailscale",
  "/usr/bin/tailscale",
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
];

/** Every Tailscale invocation is capped so a hung CLI can't stall startup. */
const CLI_TIMEOUT_MS = 10_000;

export interface TailscaleStatus {
  installed: boolean;
  running: boolean;
  authenticated: boolean;
  funnelEnabled: boolean;
  hostname?: string;
  binary?: string;
  error?: string;
}

/**
 * Transport Manager
 * Uses Tailscale Funnel for public webhook access
 */
export class TransportManager {
  private publicUrl: string = "";
  private hostname: string = "";
  private port: number = 0;
  /** Resolved CLI path. Bare "tailscale" is never assumed to be on PATH. */
  private binary: string = "";

  async start(port: number): Promise<string> {
    console.error("[Tailscale] Checking setup...");

    const status = await this.checkTailscaleStatus();

    if (!status.installed) {
      this.printInstallInstructions();
      throw new Error("Tailscale is not installed");
    }

    this.binary = status.binary || "tailscale";

    if (!status.running) {
      this.printDaemonInstructions();
      throw new Error("Tailscale daemon is not running");
    }

    if (!status.authenticated) {
      console.error("[Tailscale] Not logged in. Run: tailscale up");
      throw new Error("Tailscale is not logged in");
    }

    this.hostname = status.hostname || (await this.getHostname());
    console.error(`[Tailscale] Hostname: ${this.hostname}`);

    if (!status.funnelEnabled) {
      this.printFunnelInstructions();
      throw new Error("Tailscale Funnel is not enabled on this tailnet");
    }

    this.port = port;
    console.error("[Tailscale] Starting Funnel...");
    await this.enableFunnel(port);

    this.publicUrl = `https://${this.hostname}/bcc`;
    console.error(`[Tailscale] Funnel active: ${this.publicUrl}`);
    return this.publicUrl;
  }

  /** Run the Tailscale CLI without a shell, with a hard timeout. */
  private async run(args: string[], binary?: string): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync(binary || this.binary || "tailscale", args, {
      timeout: CLI_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    });
  }

  /** Locate the CLI, returning its path or null when it isn't installed. */
  private async findBinary(): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync("which", ["tailscale"], { timeout: CLI_TIMEOUT_MS });
      const found = stdout.trim().split("\n")[0];
      if (found) return found;
    } catch {
      // Not on PATH, so check the usual install locations.
    }

    for (const candidate of TAILSCALE_PATHS) {
      try {
        await execFileAsync(candidate, ["version"], { timeout: CLI_TIMEOUT_MS });
        return candidate;
      } catch {
        continue;
      }
    }

    return null;
  }

  async checkTailscaleStatus(): Promise<TailscaleStatus> {
    const status: TailscaleStatus = {
      installed: false,
      running: false,
      authenticated: false,
      funnelEnabled: false,
    };

    const binary = await this.findBinary();
    if (!binary) return status;

    status.installed = true;
    status.binary = binary;

    try {
      const { stdout } = await this.run(["status", "--json"], binary);
      const tsStatus = JSON.parse(stdout);

      status.running = true;
      status.authenticated = tsStatus.BackendState === "Running";
      status.hostname = tsStatus.Self?.DNSName?.replace(/\.$/, "");
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : String(e);

      if (errorMsg.includes("NeedsLogin") || errorMsg.includes("Logged out")) {
        status.running = true;
        status.authenticated = false;
      } else {
        // Anything else (daemon down, connection refused, timeout) means we
        // cannot talk to tailscaled.
        status.running = false;
        status.error = errorMsg;
      }
      return status;
    }

    if (status.authenticated) {
      status.funnelEnabled = await this.checkFunnelAllowed(binary);
    }

    return status;
  }

  /** Whether the tailnet policy permits Funnel for this node. */
  private async checkFunnelAllowed(binary: string): Promise<boolean> {
    const disallowed = ["not enabled", "funnel is not available", "policy does not allow"];
    try {
      const { stdout, stderr } = await this.run(["funnel", "status"], binary);
      const output = (stdout + stderr).toLowerCase();
      return !disallowed.some((needle) => output.includes(needle));
    } catch (e) {
      const message = (e instanceof Error ? e.message : String(e)).toLowerCase();
      // "no serve config" style errors mean Funnel is allowed but idle.
      return !disallowed.some((needle) => message.includes(needle));
    }
  }

  private printInstallInstructions(): void {
    const platform = process.platform;
    console.error("[Tailscale] Not installed, so provider webhooks will be unavailable.");
    if (platform === "darwin") {
      console.error("[Tailscale]   brew install tailscale   (or https://tailscale.com/download/mac)");
    } else if (platform === "linux") {
      console.error("[Tailscale]   curl -fsSL https://tailscale.com/install.sh | sh");
    } else if (platform === "win32") {
      console.error("[Tailscale]   https://tailscale.com/download/windows");
    } else {
      console.error("[Tailscale]   https://tailscale.com/download");
    }
    console.error("[Tailscale] Or set BETTERCALLCLAUDE_PUBLIC_URL to a tunnel you already run.");
  }

  private printDaemonInstructions(): void {
    console.error("[Tailscale] Installed but the daemon is not reachable.");
    if (process.platform === "darwin") {
      console.error("[Tailscale]   Open the Tailscale app, or: sudo tailscaled install-system-daemon");
    } else if (process.platform === "linux") {
      console.error("[Tailscale]   sudo systemctl start tailscaled");
    }
  }

  private printFunnelInstructions(): void {
    console.error("[Tailscale] Funnel is not enabled for this tailnet.");
    console.error("[Tailscale]   1. https://login.tailscale.com/admin/acls");
    console.error('[Tailscale]   2. Add: "nodeAttrs": [{ "target": ["autogroup:member"], "attr": ["funnel"] }]');
    console.error("[Tailscale]   3. Save, then restart the daemon.");
  }

  private async getHostname(): Promise<string> {
    const envHostname = process.env.TAILSCALE_HOSTNAME;
    if (envHostname) {
      console.error("[Tailscale] Using hostname from TAILSCALE_HOSTNAME env");
      return envHostname;
    }

    const { stdout } = await this.run(["status", "--json"]);
    const status = JSON.parse(stdout);
    const hostname = status.Self?.DNSName?.replace(/\.$/, "");

    if (!hostname) {
      throw new Error("Could not determine Tailscale hostname");
    }

    return hostname;
  }

  /**
   * Read current serve config to avoid overwriting other paths (e.g. /dc from dear-claude).
   */
  private async getServeConfig(): Promise<Record<string, any> | null> {
    try {
      const { stdout } = await this.run(["serve", "status", "--json"]);
      const config = JSON.parse(stdout);
      if (!config || Object.keys(config).length === 0) return null;
      return config;
    } catch {
      return null;
    }
  }

  /** Write a serve config document to tailscaled via stdin. */
  private async writeServeConfig(config: Record<string, any>): Promise<void> {
    const configJson = JSON.stringify(config);
    await new Promise<void>((resolve, reject) => {
      const child = spawn(this.binary || "tailscale", ["serve", "--set-raw"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("tailscale serve --set-raw timed out"));
      }, CLI_TIMEOUT_MS);

      child.stderr?.on("data", (d) => {
        stderr += d.toString();
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`tailscale serve --set-raw failed (${code}): ${stderr}`));
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.stdin?.write(configJson);
      child.stdin?.end();
    });
  }

  /**
   * Set serve config by merging our /bcc path into existing config,
   * preserving other paths (e.g. /dc from dear-claude).
   */
  private async setMergedFunnelConfig(port: number): Promise<void> {
    const hostPort = `${this.hostname}:443`;
    const existing = (await this.getServeConfig()) || {};

    const tcp = existing.TCP || {};
    tcp["443"] = { HTTPS: true };

    // Preserve existing paths, add/update /bcc
    const web = existing.Web || {};
    const handlers = web[hostPort]?.Handlers || {};
    handlers["/bcc"] = { Proxy: `http://127.0.0.1:${port}` };
    web[hostPort] = { Handlers: handlers };

    const allowFunnel = existing.AllowFunnel || {};
    allowFunnel[hostPort] = true;

    await this.writeServeConfig({ ...existing, TCP: tcp, Web: web, AllowFunnel: allowFunnel });
  }

  private async enableFunnel(port: number): Promise<void> {
    try {
      // Merge-aware config first, so other tools' paths survive.
      try {
        await this.setMergedFunnelConfig(port);
        console.error("[Tailscale Funnel] Config merged: /bcc set, other paths preserved");
        return;
      } catch (mergeErr) {
        const msg = mergeErr instanceof Error ? mergeErr.message : String(mergeErr);
        console.error(`[Tailscale] Merge-aware config failed (${msg}), falling back to CLI...`);
      }

      // Fallback for older Tailscale builds without --set-raw.
      const { stdout, stderr } = await this.run([
        "funnel",
        "--bg",
        "--set-path=/bcc",
        String(port),
      ]);
      const output = stdout + stderr;

      if (output.toLowerCase().includes("error") && !output.includes("Available on the internet")) {
        throw new Error(output);
      }

      console.error(`[Tailscale Funnel] ${output.trim()}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      if (message.includes("not enabled") || message.includes("policy")) {
        this.printFunnelInstructions();
        throw new Error("Tailscale Funnel not enabled on your tailnet");
      }

      throw new Error(`Failed to start Tailscale Funnel: ${message}`);
    }
  }

  /**
   * Remove only our /bcc path, preserving other paths (e.g. /dc).
   */
  async stop(): Promise<void> {
    if (!this.port) return;

    console.error("[Tailscale] Removing /bcc path...");
    try {
      const existing = await this.getServeConfig();
      const hostPort = `${this.hostname}:443`;
      const handlers = existing?.Web?.[hostPort]?.Handlers;

      if (existing && handlers && handlers["/bcc"]) {
        delete handlers["/bcc"];

        // Only tear down the shared bits when nothing else is served.
        if (Object.keys(handlers).length === 0) {
          delete existing.Web[hostPort];
          if (Object.keys(existing.Web).length === 0) delete existing.Web;
          if (existing.AllowFunnel) {
            delete existing.AllowFunnel[hostPort];
            if (Object.keys(existing.AllowFunnel).length === 0) delete existing.AllowFunnel;
          }
          if (existing.TCP) {
            delete existing.TCP["443"];
            if (Object.keys(existing.TCP).length === 0) delete existing.TCP;
          }
        }

        await this.writeServeConfig(existing);
      }
    } catch {
      // Cleanup is best effort; never block shutdown on it.
    }
    this.port = 0;
  }

  getPublicUrl(): string {
    return this.publicUrl;
  }
}
