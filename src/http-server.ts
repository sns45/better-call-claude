/**
 * Runtime-agnostic HTTP server
 *
 * The package declares `engines: node >= 18` and is built with `--target node`,
 * but the previous code did `import { serve } from "bun"`, which the bundler
 * turned into `globalThis.Bun.serve`, a TypeError the moment anyone ran it on
 * Node. This picks Bun.serve when running under Bun and falls back to the Hono
 * Node adapter otherwise.
 */

import type { Hono } from "hono";

export interface RunningServer {
  port: number;
  stop(): Promise<void>;
}

/** Error code Node and Bun both use when a port is taken. */
export const PORT_IN_USE = "EADDRINUSE";

function isPortInUse(error: unknown): boolean {
  const code = (error as { code?: string } | undefined)?.code;
  if (code === PORT_IN_USE) return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(PORT_IN_USE) || message.includes("address already in use");
}

/** Normalize a listen failure so callers can branch on `.code`. */
function asListenError(error: unknown): Error & { code?: string } {
  const wrapped: Error & { code?: string } =
    error instanceof Error ? error : new Error(String(error));
  if (isPortInUse(error)) wrapped.code = PORT_IN_USE;
  return wrapped;
}

/**
 * Start `app` on `port`, bound to loopback only.
 *
 * Binding to 127.0.0.1 rather than 0.0.0.0 matters: the tunnel proxies to
 * localhost, so there is no reason to accept connections from the LAN.
 */
export async function serveHttp(app: Hono, port: number): Promise<RunningServer> {
  const bun = (globalThis as { Bun?: { serve: (options: unknown) => { stop(force?: boolean): void } } }).Bun;

  if (bun?.serve) {
    try {
      const server = bun.serve({
        port,
        hostname: "127.0.0.1",
        fetch: app.fetch,
      });
      return {
        port,
        stop: async () => {
          server.stop(true);
        },
      };
    } catch (error) {
      throw asListenError(error);
    }
  }

  const { serve } = await import("@hono/node-server");

  return new Promise<RunningServer>((resolve, reject) => {
    let settled = false;

    const server = serve(
      { fetch: app.fetch, port, hostname: "127.0.0.1" },
      () => {
        if (settled) return;
        settled = true;
        resolve({
          port,
          stop: () =>
            new Promise<void>((done) => {
              server.close(() => done());
            }),
        });
      }
    );

    server.on("error", (error: unknown) => {
      if (settled) {
        console.error("[HTTP] Server error:", error);
        return;
      }
      settled = true;
      reject(asListenError(error));
    });
  });
}
