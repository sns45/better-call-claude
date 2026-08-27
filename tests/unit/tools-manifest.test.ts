import { describe, it, expect } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import { TOOL_DEFINITIONS } from "../../src/tools";

describe("tools.json manifest", () => {
  it("matches the definitions the server actually serves", () => {
    // tools.json ships beside smithmark.yaml as the declared tool surface.
    // Hand-transcribing it is how it silently drifted before; regenerate with
    // `bun run tools:sync`.
    const manifest = JSON.parse(
      readFileSync(resolve(import.meta.dir, "../../tools.json"), "utf8")
    );
    const expected = TOOL_DEFINITIONS.map(({ name, inputSchema }) => ({ name, inputSchema }));
    expect(manifest.tools).toEqual(expected);
  });
});
