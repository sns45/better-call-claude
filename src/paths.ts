/**
 * Filesystem paths
 * Resolves the persistent state directory for the daemon.
 *
 * IMPORTANT: never derive state paths from process.cwd(). The MCP shim is
 * launched by Claude Code with the user's *project* directory as the cwd, so a
 * relative path like "data/baileys-auth" would litter every project the user
 * ever opens. Everything lives under a single per-user state directory.
 */

import { homedir } from "os";
import { join, isAbsolute, resolve } from "path";

/**
 * Per-user state directory.
 *
 * Resolution order:
 *   1. BETTERCALLCLAUDE_STATE_DIR
 *   2. $XDG_STATE_HOME/better-call-claude
 *   3. ~/.better-call-claude
 */
export function stateDir(): string {
  const override = process.env.BETTERCALLCLAUDE_STATE_DIR;
  if (override) return isAbsolute(override) ? override : resolve(override);

  const xdg = process.env.XDG_STATE_HOME;
  if (xdg) return join(xdg, "better-call-claude");

  return join(homedir(), ".better-call-claude");
}

/** Absolute path inside the state directory. */
export function statePath(...segments: string[]): string {
  return join(stateDir(), ...segments);
}

/** Resolve a user-supplied path against the state dir when it is relative. */
export function resolveStatePath(value: string): string {
  return isAbsolute(value) ? value : join(stateDir(), value);
}
