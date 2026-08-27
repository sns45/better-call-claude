import { describe, it, expect } from "bun:test";
import { TOOL_DEFINITIONS, TOOL_NAMES } from "../../src/tools";

describe("tool definitions", () => {
  it("has unique names", () => {
    expect(new Set(TOOL_NAMES).size).toBe(TOOL_NAMES.length);
  });

  it("gives every tool a description and an object schema", () => {
    for (const tool of TOOL_DEFINITIONS) {
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.properties).toBeDefined();
    }
  });

  it("only marks properties that actually exist as required", () => {
    for (const tool of TOOL_DEFINITIONS) {
      const properties = Object.keys(
        (tool.inputSchema.properties as Record<string, unknown>) ?? {}
      );
      const required = (tool.inputSchema.required as string[]) ?? [];
      for (const key of required) {
        expect(properties).toContain(key);
      }
    }
  });

  it("covers every channel the README documents", () => {
    for (const name of [
      "receive_inbound_call",
      "initiate_call",
      "continue_call",
      "speak_to_user",
      "end_call",
      "receive_inbound_message",
      "send_sms",
      "send_whatsapp",
      "reply_to_conversation",
      "get_conversation_history",
      "get_call_status",
    ]) {
      expect(TOOL_NAMES).toContain(name);
    }
  });
});
