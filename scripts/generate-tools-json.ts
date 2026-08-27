#!/usr/bin/env bun
/**
 * Regenerate tools.json from the canonical definitions in src/tools.ts.
 *
 * tools.json is the static tool listing that ships beside smithmark.yaml. It
 * used to be transcribed by hand from the inline schemas in src/index.ts, which
 * is exactly how it drifted out of date. Run `bun run tools:sync` after
 * changing a tool; tests/unit/tools-manifest.test.ts fails if they disagree.
 */

import { writeFileSync } from "fs";
import { resolve } from "path";
import { TOOL_DEFINITIONS } from "../src/tools.js";

export function buildManifest() {
  return {
    tools: TOOL_DEFINITIONS.map(({ name, inputSchema }) => ({ name, inputSchema })),
  };
}

const target = resolve(import.meta.dir, "../tools.json");
writeFileSync(target, JSON.stringify(buildManifest(), null, 2) + "\n");
console.log(`Wrote ${TOOL_DEFINITIONS.length} tools to ${target}`);
