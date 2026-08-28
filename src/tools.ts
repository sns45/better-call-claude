/**
 * MCP tool definitions
 *
 * Kept separate from both the daemon and the MCP shim so the shim can answer
 * ListTools instantly, without a running daemon. The shim is stateless: it
 * knows the tool surface, and forwards every call to the daemon.
 */

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  // ============================================
  // VOICE TOOLS
  // ============================================
  {
    name: "receive_inbound_call",
    description:
      "Check for and receive an incoming phone call from the user. Returns the user's spoken message if a call is waiting.",
    inputSchema: {
      type: "object",
      properties: {
        timeout_ms: {
          type: "number",
          description: "How long to wait for an incoming call (default: 5000ms)",
        },
      },
    },
  },
  {
    name: "initiate_call",
    description:
      "Start a phone call to the user to communicate status, ask questions, or request decisions. The call will connect and Claude can speak first.",
    inputSchema: {
      type: "object",
      properties: {
        message: {
          type: "string",
          description: "The message to speak when the user answers",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "continue_call",
    description:
      "Continue an active phone call by speaking a message and waiting for the user's response.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: {
          type: "string",
          description: "The ID of the active call conversation",
        },
        message: {
          type: "string",
          description: "The message to speak to the user",
        },
      },
      required: ["conversation_id", "message"],
    },
  },
  {
    name: "speak_to_user",
    description:
      "Speak to the user on an active call without waiting for a response. Good for acknowledgments or updates.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: {
          type: "string",
          description: "The ID of the active call conversation",
        },
        message: {
          type: "string",
          description: "The message to speak",
        },
      },
      required: ["conversation_id", "message"],
    },
  },
  {
    name: "end_call",
    description: "End an active phone call, optionally with a closing message.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: {
          type: "string",
          description: "The ID of the call conversation to end",
        },
        message: {
          type: "string",
          description: "Optional closing message before hanging up",
        },
      },
      required: ["conversation_id"],
    },
  },
  // ============================================
  // MESSAGING TOOLS
  // ============================================
  {
    name: "receive_inbound_message",
    description:
      "Check for incoming SMS or WhatsApp messages from the user. Returns the message content if one is waiting.",
    inputSchema: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          enum: ["sms", "whatsapp", "any"],
          description: "Which channel to check for messages (default: any)",
        },
        timeout_ms: {
          type: "number",
          description: "How long to wait for an incoming message (default: 5000ms)",
        },
      },
    },
  },
  {
    name: "send_sms",
    description: "Send an SMS message to the user. Can optionally wait for a reply.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "The message to send" },
        wait_for_reply: {
          type: "boolean",
          description: "Wait for user to reply (default: true)",
        },
        timeout_ms: {
          type: "number",
          description: "How long to wait for a reply (default: 180000ms / 3 minutes)",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "send_whatsapp",
    description: "Send a WhatsApp message to the user. Can optionally wait for a reply.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "The message to send" },
        wait_for_reply: {
          type: "boolean",
          description: "Wait for user to reply (default: true)",
        },
        timeout_ms: {
          type: "number",
          description: "How long to wait for a reply (default: 180000ms / 3 minutes)",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "reply_to_conversation",
    description:
      "Reply to an existing conversation (voice call, SMS, or WhatsApp). Continues the conversation thread.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: {
          type: "string",
          description: "The ID of the conversation to reply to",
        },
        message: { type: "string", description: "The message to send" },
        wait_for_reply: {
          type: "boolean",
          description: "Wait for user to reply (default: true)",
        },
        timeout_ms: { type: "number", description: "How long to wait for a reply" },
      },
      required: ["conversation_id", "message"],
    },
  },
  {
    name: "get_conversation_history",
    description:
      "Get the full message history for a conversation, including all messages exchanged.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "The ID of the conversation" },
      },
      required: ["conversation_id"],
    },
  },
  {
    name: "get_call_status",
    description:
      "Get the current status of a conversation (voice call, SMS or WhatsApp) without its full message history.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "The ID of the conversation" },
      },
      required: ["conversation_id"],
    },
  },
];

export const TOOL_NAMES = TOOL_DEFINITIONS.map((tool) => tool.name);
