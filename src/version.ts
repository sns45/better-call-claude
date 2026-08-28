/**
 * Package version
 *
 * Read from package.json rather than hard-coded. The MCP server used to
 * advertise a literal "2.0.0" while package.json said 3.1.3, so clients were
 * told the wrong version on every release.
 *
 * The relative path resolves the same way from src/version.ts and from the
 * bundled dist/index.js, since both sit one directory below the package root.
 */

import { readFileSync } from "fs";
import { fileURLToPath } from "url";

/** Last-resort value if package.json cannot be read (e.g. odd bundling). */
const FALLBACK_VERSION = "0.0.0";

function readVersion(): string {
  try {
    const packageJsonPath = fileURLToPath(new URL("../package.json", import.meta.url));
    const parsed = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { version?: string };
    return parsed.version || FALLBACK_VERSION;
  } catch {
    return FALLBACK_VERSION;
  }
}

export const PACKAGE_VERSION = readVersion();
