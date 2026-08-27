/**
 * Better Call Claude daemon
 *
 * The long-lived half of the system. It owns everything that must outlive a
 * single Claude Code session: the HTTP server for provider webhooks, the
 * Baileys WhatsApp socket, the conversation store, and the spawned Claude
 * child processes.
 *
 * MCP servers are stateless and short-lived: one is started per Claude Code
 * session and dies with its stdio pipe. Keeping this state inside the MCP
 * process meant every new session fought over the port and stole the WhatsApp
 * connection from the previous one. The MCP entrypoint is now a thin shim
 * (src/index.ts) that forwards tool calls here over loopback HTTP.
 */

import { Hono } from "hono";
import { timingSafeEqual } from "crypto";
import { existsSync } from "fs";
import { cp, mkdir } from "fs/promises";
import { homedir } from "os";
import { join } from "path";

import { TransportManager } from "./transport.js";
import { PhoneCallManager } from "./phone-call.js";
import {
  ConversationManager,
  ConversationState,
  ConversationDirection,
  ChannelType,
  type Conversation,
} from "./conversation-manager.js";
import { MessagingManager } from "./messaging.js";
import { WebhookSecurity } from "./webhook-security.js";
import { createPhoneAPI } from "./phone-api.js";
import { TaskExecutor } from "./task-executor.js";
import { updateTwilioWebhooks } from "./twilio-webhook-updater.js";
import { loadConfig, validateConfig, isBaileysOnly, hasPhoneProvider } from "./config.js";
import { WhatsAppChatManager } from "./whatsapp-chat.js";
import { serveHttp, PORT_IN_USE, type RunningServer } from "./http-server.js";
import { readOrCreateToken, writePidFile, removePidFile, DAEMON_SERVICE_ID } from "./daemon-client.js";
import { PACKAGE_VERSION } from "./version.js";
import type { InboundMessageData } from "./messaging.js";
import type { BaileysClient } from "./baileys.js";

const config = loadConfig();
const baileysOnly = isBaileysOnly(config);
const phoneProviderConfigured = hasPhoneProvider(config);

// ============================================
// STATE
// ============================================

const conversationManager = new ConversationManager();
const webhookSecurity = new WebhookSecurity(config);

let phoneCallManager: PhoneCallManager | null = null;
let messagingManager: MessagingManager;
let transportManager: TransportManager | null = null;
let publicUrl = "";
let localUrl = "";
let taskExecutor: TaskExecutor;
let phoneAPI: ReturnType<typeof createPhoneAPI>;
let baileysClient: BaileysClient | null = null;
let whatsappChatManager: WhatsAppChatManager | null = null;
let controlToken = "";

/**
 * Working directory for webhook-triggered tasks.
 *
 * The daemon deliberately runs with its state directory as cwd, so it can never
 * write into a user project. Tool calls carry the cwd of the Claude Code
 * session that made them, and the most recent one becomes the default for work
 * that arrives out of band (an inbound call, a WhatsApp message).
 */
let lastKnownCwd = homedir();

/** Timestamp of the last meaningful interaction, for optional idle shutdown. */
let lastActivity = Date.now();

function touch(): void {
  lastActivity = Date.now();
}

const app = new Hono();

// ============================================
// AUTH
// ============================================

/**
 * Constant-time bearer token check.
 *
 * /api and /control were previously unauthenticated. That was safe only while
 * they stayed on localhost, but a Tailscale Funnel publishes the whole server,
 * so anyone who learned the URL could place calls and send messages as the user.
 */
function isAuthorized(header: string | undefined): boolean {
  if (!controlToken) return false;
  const presented = (header || "").replace(/^Bearer\s+/i, "").trim();
  if (!presented) return false;

  const a = Buffer.from(presented);
  const b = Buffer.from(controlToken);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function requireAuth(c: any, next: () => Promise<void>) {
  if (!isAuthorized(c.req.header("authorization"))) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  touch();
  await next();
}

// ============================================
// WEBHOOK SIGNATURE VERIFICATION
// ============================================

app.use("/webhook/*", async (c, next) => {
  const body = await c.req.text();
  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((value, key) => {
    headers[key] = value;
  });

  if (!webhookSecurity.verifyRequest(headers, body, c.req.url)) {
    console.error("[Security] Invalid webhook signature");
    return c.json({ error: "Invalid signature" }, 403);
  }

  // Parse once here so handlers don't have to re-read the consumed stream.
  let parsed: unknown = {};
  if (body) {
    try {
      parsed = JSON.parse(body);
    } catch {
      // Twilio posts form-encoded bodies.
      parsed = Object.fromEntries(new URLSearchParams(body));
    }
  }
  (c as any).parsedBody = parsed;

  touch();
  await next();
});

function bodyOf(c: any): any {
  return (c as any).parsedBody || {};
}

// ============================================
// SHARED VOICE LOGIC
// ============================================

/**
 * Route a spoken/typed utterance from a voice call.
 * @returns "answered-question" when it satisfied a pending /api/ask,
 *          "spawned" when it started a new Claude session,
 *          "working" when a session is already running.
 */
function handleVoiceUserInput(
  conversationId: string,
  transcript: string
): "answered-question" | "spawned" | "working" {
  conversationManager.addMessage(conversationId, "user", transcript);

  if (phoneAPI?.resolveQuestion(conversationId, transcript)) {
    console.error(`[Voice] Resolved pending question for ${conversationId.slice(0, 8)}`);
    return "answered-question";
  }

  const existingExecution = taskExecutor.getExecution(conversationId);
  if (!existingExecution) {
    const context = taskExecutor.getTaskContext(conversationId);
    if (context) {
      console.error(`[Voice] Found prior context: ${context.completionSummary.slice(0, 50)}...`);
    }
    console.error(`[Voice] Spawning Claude for: ${transcript}`);
    taskExecutor.executeTask(
      conversationId,
      transcript,
      context?.workingDir || lastKnownCwd,
      context
    );
    return "spawned";
  }

  return "working";
}

const GREETING = "Hello! This is Claude. What would you like me to work on?";

/** Seed the WhatsApp chat session with what a finished voice call accomplished. */
function carryVoiceContextToWhatsApp(conversationId: string): void {
  if (!whatsappChatManager) return;
  const taskContext = taskExecutor?.getTaskContext(conversationId);
  if (!taskContext) return;
  whatsappChatManager.setVoiceContext(
    `Task: "${taskContext.originalTask}"\nResult: "${taskContext.completionSummary}"\nWorking dir: ${taskContext.workingDir}`
  );
}

// ============================================
// TELNYX VOICE (Call Control, command driven)
// ============================================

/**
 * Telnyx sends every event for a call to the Call Control App's single webhook
 * URL, so this is a router rather than a per-step handler. Nothing here returns
 * TwiML: Telnyx ignores response bodies, and the call is driven by REST commands.
 */
async function handleTelnyxCallEvent(body: any): Promise<void> {
  if (!phoneCallManager) return;

  const eventType = body?.data?.event_type || "";
  const payload = body?.data?.payload || {};
  const callControlId: string = payload.call_control_id || "";
  if (!callControlId) return;

  const existing = conversationManager.getConversationByProviderId(callControlId);

  switch (eventType) {
    case "call.initiated": {
      // Only inbound calls need answering; our own outbound dials report this too.
      if (payload.direction && payload.direction !== "incoming") return;

      whatsappChatManager?.resetForVoiceCall();

      if (existing) {
        console.error(`[Telnyx] Duplicate call.initiated for ${existing.id}`);
        return;
      }

      const conversationId = crypto.randomUUID();
      conversationManager.createConversation(
        conversationId,
        ChannelType.VOICE,
        ConversationDirection.INBOUND,
        callControlId,
        { from: payload.from, to: payload.to }
      );

      await phoneCallManager.answerCall(callControlId, GREETING);
      return;
    }

    case "call.answered": {
      if (existing) conversationManager.updateState(existing.id, ConversationState.ACTIVE);
      await phoneCallManager.onCallAnswered(callControlId);
      return;
    }

    case "call.gather.ended":
    case "call.transcription": {
      if (!existing) return;
      const { transcript } = phoneCallManager.parseSpeechResult("telnyx", body);
      if (!transcript) return;

      console.error(`[Telnyx] Transcript for ${existing.id.slice(0, 8)}: "${transcript}"`);
      const outcome = handleVoiceUserInput(existing.id, transcript);

      if (outcome === "spawned") {
        await phoneCallManager
          .speakToCall(callControlId, "Got it. Let me think about that...", false)
          .catch((err) => console.error("[Telnyx] Acknowledgement failed:", err));
      }
      return;
    }

    case "call.hangup": {
      if (!existing) return;
      conversationManager.updateState(existing.id, ConversationState.ENDED);
      carryVoiceContextToWhatsApp(existing.id);
      phoneCallManager.clearPendingGreeting(callControlId);
      return;
    }

    default:
      return;
  }
}

// ============================================
// VOICE WEBHOOKS
// ============================================

app.post("/webhook/:provider/inbound", async (c) => {
  const provider = c.req.param("provider") as "telnyx" | "twilio";
  const body = bodyOf(c);
  console.error(`[Inbound] Received call from ${provider}:`, JSON.stringify(body).slice(0, 200));

  if (!phoneCallManager) {
    return c.text("Voice is not configured", 503);
  }

  try {
    if (provider === "telnyx") {
      await handleTelnyxCallEvent(body);
      return c.text("OK", 200);
    }

    const callData = phoneCallManager.parseInboundWebhook(provider, body);

    if (callData.type !== "call.initiated") {
      return c.text("OK", 200);
    }

    whatsappChatManager?.resetForVoiceCall();

    // Twilio retries webhooks; reuse the conversation rather than duplicating it.
    const existing = conversationManager.getConversationByProviderId(callData.providerCallId);
    const conversationId = existing?.id ?? crypto.randomUUID();

    if (existing) {
      console.error(`[Inbound] Using existing conversation: ${conversationId}`);
    } else {
      conversationManager.createConversation(
        conversationId,
        ChannelType.VOICE,
        ConversationDirection.INBOUND,
        callData.providerCallId,
        { from: callData.from, to: callData.to }
      );
    }

    const twiml = phoneCallManager.generateAnswerTwiML(
      GREETING,
      `${publicUrl}/webhook/${provider}/gather/${conversationId}`
    );
    return c.text(twiml, 200, { "Content-Type": "text/xml" });
  } catch (error) {
    console.error("[Inbound] Error processing webhook:", error);
    return c.text("Error", 500);
  }
});

// Twilio speech gather. Telnyx never reaches this route.
app.post("/webhook/:provider/gather/:conversationId", async (c) => {
  const provider = c.req.param("provider") as "telnyx" | "twilio";
  const conversationId = c.req.param("conversationId");
  const body = bodyOf(c);
  console.error(`[Gather] Speech input for conversation ${conversationId}`);

  if (!phoneCallManager) return c.text("Voice is not configured", 503);

  try {
    const { transcript } = phoneCallManager.parseSpeechResult(provider, body);
    const holdUrl = `${publicUrl}/webhook/${provider}/hold/${conversationId}`;

    if (!transcript) {
      const twiml = phoneCallManager.generateGatherTwiML(
        "I didn't catch that. Could you please repeat?",
        `${publicUrl}/webhook/${provider}/gather/${conversationId}`
      );
      return c.text(twiml, 200, { "Content-Type": "text/xml" });
    }

    console.error(`[Gather] Transcript: "${transcript}"`);
    const outcome = handleVoiceUserInput(conversationId, transcript);

    // Hold the line while Claude works; it speaks through /api/say and /api/ask.
    const twiml =
      outcome === "spawned"
        ? phoneCallManager.generateHoldTwiML("Got it. Let me think about that...", holdUrl, 10)
        : phoneCallManager.generateHoldTwiML("", holdUrl, 30);

    return c.text(twiml, 200, { "Content-Type": "text/xml" });
  } catch (error) {
    console.error("[Gather] Error:", error);
    return c.text("Error", 500);
  }
});

// Hold webhook - keeps a Twilio call alive while Claude works
app.post("/webhook/:provider/hold/:conversationId", async (c) => {
  const provider = c.req.param("provider") as "telnyx" | "twilio";
  const conversationId = c.req.param("conversationId");

  if (!phoneCallManager) return c.text("Voice is not configured", 503);

  const twiml = phoneCallManager.generateHoldTwiML(
    "",
    `${publicUrl}/webhook/${provider}/hold/${conversationId}`,
    30
  );
  return c.text(twiml, 200, { "Content-Type": "text/xml" });
});

// Call status webhook
app.post("/webhook/:provider/status/:conversationId", async (c) => {
  const provider = c.req.param("provider") as "telnyx" | "twilio";
  const conversationId = c.req.param("conversationId");
  const body = bodyOf(c);
  console.error(`[Status] Conversation ${conversationId} status update`);

  if (!phoneCallManager) return c.text("Voice is not configured", 503);

  try {
    // Telnyx routes outbound-call events here; they still need driving.
    if (provider === "telnyx") {
      await handleTelnyxCallEvent(body);
    }

    const status = phoneCallManager.parseStatusWebhook(provider, body);

    if (status.state === "completed" || status.state === "failed") {
      conversationManager.updateState(conversationId, ConversationState.ENDED);
      carryVoiceContextToWhatsApp(conversationId);
    } else if (status.state === "answered") {
      conversationManager.updateState(conversationId, ConversationState.ACTIVE);
    }

    return c.text("OK", 200);
  } catch (error) {
    console.error("[Status] Error:", error);
    return c.text("Error", 500);
  }
});

// ============================================
// SMS WEBHOOKS
// ============================================

app.post("/webhook/:provider/sms", async (c) => {
  const provider = c.req.param("provider") as "telnyx" | "twilio";
  const body = bodyOf(c);
  console.error(`[SMS] Received from ${provider}:`, JSON.stringify(body).slice(0, 200));

  try {
    const message = messagingManager.parseInboundMessage(provider, body);

    if (message && message.type === "sms") {
      const conversation = conversationManager.findOrCreateConversation(
        ChannelType.SMS,
        message.messageId,
        message.from,
        message.to
      );
      conversationManager.addMessage(conversation.id, "user", message.content);
      console.error(`[SMS] Added message to conversation ${conversation.id}`);
    }

    return c.text("OK", 200);
  } catch (error) {
    console.error("[SMS] Error:", error);
    return c.text("Error", 500);
  }
});

// ============================================
// SHARED WHATSAPP INBOUND HANDLER
// ============================================

function handleInboundWhatsApp(message: InboundMessageData): void {
  touch();

  const conversation = conversationManager.findOrCreateConversation(
    ChannelType.WHATSAPP,
    message.messageId,
    message.from,
    message.to
  );

  conversationManager.addMessage(conversation.id, "user", message.content);
  console.error(`[WhatsApp] Added message to conversation ${conversation.id}`);

  // Priority 1: a Claude session is blocked on /api/whatsapp-wait
  if (phoneAPI?.hasPendingWhatsAppWait() && phoneAPI.resolveWhatsAppWait(message.content)) {
    console.error(`[WhatsApp] Routed message to waiting Claude session`);
    return;
  }

  // Priority 2: a spawned Claude asked a question and is waiting on the answer
  if (phoneAPI?.resolveQuestion(conversation.id, message.content)) {
    console.error(`[WhatsApp] Resolved pending question for ${conversation.id.slice(0, 8)}`);
    return;
  }

  // Priority 3: a task is already running for this conversation
  const existingExecution = taskExecutor?.getExecution(conversation.id);
  if (existingExecution && existingExecution.status === "running") {
    console.error(`[WhatsApp] Claude already running for ${conversation.id.slice(0, 8)}`);
    return;
  }

  // Priority 4: the always-on chat session
  if (whatsappChatManager) {
    console.error(
      `[WhatsApp] Routing to ChatManager (session ${whatsappChatManager
        .getSessionId()
        .slice(0, 8)}): ${message.content}`
    );
    whatsappChatManager.handleMessage(message.content);
    return;
  }

  // Fallback: one-shot task (non-Baileys mode)
  const voiceContext = taskExecutor?.getLatestTaskContext();
  if (voiceContext) {
    console.error(
      `[WhatsApp] Found voice context from ${voiceContext.conversationId?.slice(
        0,
        8
      )}: ${voiceContext.originalTask.slice(0, 50)}...`
    );
  }

  console.error(`[WhatsApp] Spawning Claude for: ${message.content}`);
  taskExecutor?.executeTask(
    conversation.id,
    message.content,
    voiceContext?.workingDir || lastKnownCwd,
    voiceContext,
    "whatsapp"
  );
}

// ============================================
// WHATSAPP WEBHOOKS
// ============================================

app.post("/webhook/:provider/whatsapp", async (c) => {
  const provider = c.req.param("provider") as "telnyx" | "twilio";
  const body = bodyOf(c);
  console.error(`[WhatsApp] Received from ${provider}:`, JSON.stringify(body).slice(0, 200));

  try {
    const message = messagingManager.parseInboundMessage(provider, body);
    if (message && message.type === "whatsapp") {
      handleInboundWhatsApp(message);
    }
    return c.text("OK", 200);
  } catch (error) {
    console.error("[WhatsApp] Error:", error);
    return c.text("Error", 500);
  }
});

app.post("/webhook/:provider/message-status/:conversationId", async (c) => {
  const provider = c.req.param("provider") as "telnyx" | "twilio";
  const conversationId = c.req.param("conversationId");
  const body = bodyOf(c);

  try {
    const status = messagingManager.parseStatusWebhook(provider, body);
    if (status) {
      console.error(
        `[MessageStatus] ${conversationId}: message ${status.messageId} is ${status.status}`
      );
    }
    return c.text("OK", 200);
  } catch (error) {
    console.error("[MessageStatus] Error:", error);
    return c.text("Error", 500);
  }
});

// ============================================
// HEALTH
// ============================================

/**
 * Unauthenticated health is intentionally minimal: it is how the MCP shim
 * discovers the daemon, and it is reachable through the public tunnel. Anything
 * that could leak message content requires the control token.
 */
app.get("/health", (c) => {
  const base = {
    service: DAEMON_SERVICE_ID,
    status: "ok",
    version: PACKAGE_VERSION,
    pid: process.pid,
  };

  if (!isAuthorized(c.req.header("authorization"))) {
    return c.json(base);
  }

  return c.json({
    ...base,
    publicUrl,
    localUrl,
    transport: transportManager ? "tailscale" : "localhost",
    phoneProvider: phoneProviderConfigured ? config.phoneProvider : null,
    whatsappProvider: config.whatsappProvider ?? (phoneProviderConfigured ? config.phoneProvider : null),
    lastActivity: new Date(lastActivity).toISOString(),
    workingDir: lastKnownCwd,
    activeConversations: {
      voice: conversationManager.getActiveConversations(ChannelType.VOICE).length,
      sms: conversationManager.getActiveConversations(ChannelType.SMS).length,
      whatsapp: conversationManager.getActiveConversations(ChannelType.WHATSAPP).length,
    },
    baileys: {
      connected: baileysClient?.isConnected() ?? false,
      debugLog: baileysClient?.getDebugLog?.() ?? [],
      chatManagerSession: whatsappChatManager?.getSessionId()?.slice(0, 8) ?? null,
      chatManagerProcessing: whatsappChatManager?.getIsProcessing() ?? false,
      chatManagerPending: whatsappChatManager?.getPendingCount() ?? 0,
      chatManagerHistory: whatsappChatManager?.getHistory()?.length ?? 0,
    },
  });
});

// ============================================
// MCP TOOL DISPATCH
// ============================================

function ok(payload: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function describeConversation(conversation: Conversation) {
  const duration = conversation.endedAt
    ? (conversation.endedAt.getTime() - conversation.startedAt.getTime()) / 1000
    : (Date.now() - conversation.startedAt.getTime()) / 1000;

  return {
    conversation_id: conversation.id,
    channel: conversation.channel,
    state: conversation.state,
    direction: conversation.direction,
    duration_seconds: Math.round(duration),
  };
}

function requirePhoneCallManager(): PhoneCallManager {
  if (!phoneCallManager) {
    throw new Error(
      "Voice calling is not configured. Set BETTERCALLCLAUDE_PHONE_ACCOUNT_SID, " +
        "BETTERCALLCLAUDE_PHONE_AUTH_TOKEN and BETTERCALLCLAUDE_PHONE_NUMBER."
    );
  }
  return phoneCallManager;
}

/** Load a conversation, or throw a message the model can act on. */
function requireConversation(conversationId: string): Conversation {
  const conversation = conversationManager.getConversation(conversationId);
  if (!conversation) throw new Error(`Conversation ${conversationId} not found`);
  return conversation;
}

export async function executeTool(
  name: string,
  args: Record<string, any>
): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
  switch (name) {
    // ---------- voice ----------
    case "receive_inbound_call": {
      const timeoutMs = (args?.timeout_ms as number) || 5000;
      const conversation =
        conversationManager.getPendingInbound(ChannelType.VOICE) ??
        (await conversationManager.waitForInbound(timeoutMs, ChannelType.VOICE));

      if (!conversation) {
        return ok({ success: false, error: "No incoming call received within timeout" });
      }

      const lastMessage = conversation.messages[conversation.messages.length - 1];
      return ok({
        success: true,
        conversation_id: conversation.id,
        channel: "voice",
        user_message: lastMessage?.content || "",
        direction: "inbound",
      });
    }

    case "initiate_call": {
      const message = args?.message as string;
      if (!message) throw new Error("Message is required");

      const manager = requirePhoneCallManager();
      const conversationId = crypto.randomUUID();

      const providerCallId = await manager.initiateCall(
        config.userPhoneNumber,
        message,
        `${publicUrl}/webhook/${config.phoneProvider}/status/${conversationId}`,
        `${publicUrl}/webhook/${config.phoneProvider}/gather/${conversationId}`
      );

      conversationManager.createConversation(
        conversationId,
        ChannelType.VOICE,
        ConversationDirection.OUTBOUND,
        providerCallId,
        { to: config.userPhoneNumber }
      );
      conversationManager.addMessage(conversationId, "assistant", message);

      const response = await conversationManager.waitForResponse(
        conversationId,
        config.transcriptTimeoutMs
      );

      return ok({
        success: true,
        conversation_id: conversationId,
        channel: "voice",
        response: response || "User did not respond",
      });
    }

    case "continue_call": {
      const conversationId = args?.conversation_id as string;
      const message = args?.message as string;
      if (!conversationId || !message) {
        throw new Error("conversation_id and message are required");
      }

      const manager = requirePhoneCallManager();
      const conversation = requireConversation(conversationId);

      if (conversation.channel !== ChannelType.VOICE) {
        throw new Error(`Conversation ${conversationId} is not a voice call`);
      }
      if (conversation.state === ConversationState.ENDED) {
        throw new Error(`Call ${conversationId} has already ended`);
      }

      const gatherUrl = `${publicUrl}/webhook/${config.phoneProvider}/gather/${conversationId}`;
      await manager.speakToCall(conversation.providerConversationId, message, true, gatherUrl);
      conversationManager.addMessage(conversationId, "assistant", message);

      const response = await conversationManager.waitForResponse(
        conversationId,
        config.transcriptTimeoutMs
      );

      return ok({
        success: true,
        conversation_id: conversationId,
        response: response || "User did not respond",
      });
    }

    case "speak_to_user": {
      const conversationId = args?.conversation_id as string;
      const message = args?.message as string;
      if (!conversationId || !message) {
        throw new Error("conversation_id and message are required");
      }

      const manager = requirePhoneCallManager();
      const conversation = requireConversation(conversationId);

      if (conversation.state === ConversationState.ENDED) {
        throw new Error(`Conversation ${conversationId} has ended`);
      }
      if (conversation.channel !== ChannelType.VOICE) {
        throw new Error(`Conversation ${conversationId} is not a voice call`);
      }

      await manager.speakToCall(conversation.providerConversationId, message, false);
      conversationManager.addMessage(conversationId, "assistant", message);

      return ok({
        success: true,
        conversation_id: conversationId,
        message: "Message delivered",
      });
    }

    case "end_call": {
      const conversationId = args?.conversation_id as string;
      const message = args?.message as string;
      if (!conversationId) throw new Error("conversation_id is required");

      const manager = requirePhoneCallManager();
      const conversation = requireConversation(conversationId);

      if (message) {
        await manager.speakToCall(conversation.providerConversationId, message, false);
        conversationManager.addMessage(conversationId, "assistant", message);
      }

      await manager.endCall(conversation.providerConversationId);
      conversationManager.updateState(conversationId, ConversationState.ENDED);

      return ok({ success: true, conversation_id: conversationId, message: "Call ended" });
    }

    // ---------- messaging ----------
    case "receive_inbound_message": {
      const channelArg = (args?.channel as string) || "any";
      const timeoutMs = (args?.timeout_ms as number) || 5000;

      // "any" means any *messaging* channel. Passing undefined would also match
      // voice calls and consume them, then report that no message arrived.
      const channels =
        channelArg === "sms"
          ? [ChannelType.SMS]
          : channelArg === "whatsapp"
          ? [ChannelType.WHATSAPP]
          : [ChannelType.SMS, ChannelType.WHATSAPP];

      const conversation =
        conversationManager.getPendingInbound(channels) ??
        (await conversationManager.waitForInbound(timeoutMs, channels));

      if (!conversation) {
        return ok({ success: false, error: "No incoming message received within timeout" });
      }

      const lastMessage = conversation.messages[conversation.messages.length - 1];
      return ok({
        success: true,
        conversation_id: conversation.id,
        channel: conversation.channel,
        user_message: lastMessage?.content || "",
        direction: "inbound",
      });
    }

    case "send_sms":
    case "send_whatsapp": {
      const isSms = name === "send_sms";
      const channel = isSms ? ChannelType.SMS : ChannelType.WHATSAPP;
      const message = args?.message as string;
      const waitForReply = args?.wait_for_reply !== false;
      const timeoutMs = (args?.timeout_ms as number) || config.transcriptTimeoutMs;

      if (!message) throw new Error("Message is required");

      const conversationId = crypto.randomUUID();
      const messageId = isSms
        ? await messagingManager.sendSMS(config.userPhoneNumber, message)
        : await messagingManager.sendWhatsApp(config.userPhoneNumber, message);

      conversationManager.createConversation(
        conversationId,
        channel,
        ConversationDirection.OUTBOUND,
        messageId,
        { to: config.userPhoneNumber }
      );
      conversationManager.addMessage(conversationId, "assistant", message);
      if (!isSms) whatsappChatManager?.recordAssistantMessage(message);

      if (!waitForReply) {
        return ok({
          success: true,
          conversation_id: conversationId,
          channel,
          message: isSms ? "SMS sent" : "WhatsApp message sent",
        });
      }

      const response = await conversationManager.waitForResponse(conversationId, timeoutMs);
      return ok({
        success: true,
        conversation_id: conversationId,
        channel,
        response: response || "No reply received",
      });
    }

    case "reply_to_conversation": {
      const conversationId = args?.conversation_id as string;
      const message = args?.message as string;
      const waitForReply = args?.wait_for_reply !== false;
      const timeoutMs = (args?.timeout_ms as number) || config.transcriptTimeoutMs;

      if (!conversationId || !message) {
        throw new Error("conversation_id and message are required");
      }

      const conversation = requireConversation(conversationId);
      if (conversation.state === ConversationState.ENDED) {
        throw new Error(`Conversation ${conversationId} has ended`);
      }

      switch (conversation.channel) {
        case ChannelType.VOICE: {
          const manager = requirePhoneCallManager();
          const gatherUrl = waitForReply
            ? `${publicUrl}/webhook/${config.phoneProvider}/gather/${conversationId}`
            : undefined;
          await manager.speakToCall(
            conversation.providerConversationId,
            message,
            waitForReply,
            gatherUrl
          );
          break;
        }
        case ChannelType.SMS:
          await messagingManager.sendSMS(
            conversation.metadata?.from || config.userPhoneNumber,
            message
          );
          break;
        case ChannelType.WHATSAPP:
          await messagingManager.sendWhatsApp(
            conversation.metadata?.from || config.userPhoneNumber,
            message
          );
          whatsappChatManager?.recordAssistantMessage(message);
          break;
      }

      conversationManager.addMessage(conversationId, "assistant", message);

      if (!waitForReply) {
        return ok({
          success: true,
          conversation_id: conversationId,
          channel: conversation.channel,
          message: "Message sent",
        });
      }

      const response = await conversationManager.waitForResponse(conversationId, timeoutMs);
      return ok({
        success: true,
        conversation_id: conversationId,
        channel: conversation.channel,
        response: response || "No reply received",
      });
    }

    case "get_conversation_history": {
      const conversationId = args?.conversation_id as string;
      if (!conversationId) throw new Error("conversation_id is required");
      const conversation = requireConversation(conversationId);
      return ok({ ...describeConversation(conversation), messages: conversation.messages });
    }

    case "get_call_status": {
      const conversationId = args?.conversation_id as string;
      if (!conversationId) throw new Error("conversation_id is required");
      const conversation = requireConversation(conversationId);
      return ok({
        ...describeConversation(conversation),
        active: conversation.state !== ConversationState.ENDED,
        message_count: conversation.messages.length,
      });
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ============================================
// CONTROL API (used by the stateless MCP shim)
// ============================================

const control = new Hono();
control.use("*", requireAuth);

control.post("/tool", async (c) => {
  const { name, arguments: args, cwd } = await c.req.json();

  // Remember where the calling Claude Code session lives so out-of-band work
  // (an inbound call, a WhatsApp message) runs in a sensible directory.
  if (typeof cwd === "string" && cwd && existsSync(cwd)) {
    lastKnownCwd = cwd;
    whatsappChatManager?.setWorkingDir(cwd);
  }

  try {
    const result = await executeTool(name, args || {});
    return c.json(result);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`[Tool] Error in ${name}:`, errorMessage);
    return c.json({
      content: [{ type: "text", text: JSON.stringify({ success: false, error: errorMessage }) }],
      isError: true,
    });
  }
});

control.post("/shutdown", async (c) => {
  console.error("[Daemon] Shutdown requested via control API");
  setTimeout(() => void shutdown("control API"), 50);
  return c.json({ ok: true });
});

app.route("/control", control);

// ============================================
// STARTUP
// ============================================

/**
 * Copy a pre-3.2 auth directory into the state dir.
 *
 * Older builds defaulted BAILEYS_AUTH_DIR to the relative path
 * "data/baileys-auth", which resolved against whatever project Claude Code was
 * opened in. Without this, upgrading silently loses the WhatsApp pairing.
 *
 * Only two locations are considered, both of which the user actually pointed at:
 * BETTERCALLCLAUDE_LEGACY_DATA_DIR (the shim passes its own project directory)
 * and the daemon's own cwd, for someone running `--daemon` by hand from the old
 * project. Guessing at other paths would be copying credentials the user never
 * mentioned. Set BETTERCALLCLAUDE_NO_MIGRATE=1 to skip entirely.
 */
async function migrateLegacyAuthDir(): Promise<void> {
  if (process.env.BETTERCALLCLAUDE_NO_MIGRATE) return;
  if (existsSync(join(config.baileysAuthDir, "creds.json"))) return;

  const hinted = process.env.BETTERCALLCLAUDE_LEGACY_DATA_DIR;
  const candidates = [
    hinted ? join(hinted, "data", "baileys-auth") : "",
    join(process.cwd(), "data", "baileys-auth"),
  ].filter(Boolean);

  for (const legacy of candidates) {
    if (!existsSync(join(legacy, "creds.json"))) continue;
    console.error(`[Init] Migrating WhatsApp session from ${legacy}`);
    console.error(`[Init]   -> ${config.baileysAuthDir}`);
    console.error(`[Init]   The original is copied, not moved, and left untouched.`);
    await mkdir(config.baileysAuthDir, { recursive: true, mode: 0o700 });
    // Copy rather than move: a failed upgrade must never cost the pairing.
    await cp(legacy, config.baileysAuthDir, { recursive: true });
    return;
  }
}

let httpServer: RunningServer | null = null;
let idleTimer: ReturnType<typeof setInterval> | null = null;
let cleanupTimer: ReturnType<typeof setInterval> | null = null;
let shuttingDown = false;

async function shutdown(reason: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  console.error(`[Shutdown] ${reason}, cleaning up...`);
  if (idleTimer) clearInterval(idleTimer);
  if (cleanupTimer) clearInterval(cleanupTimer);

  baileysClient?.disconnect();
  taskExecutor?.killAllRunning();
  await httpServer?.stop().catch(() => {});
  if (transportManager) await transportManager.stop().catch(() => {});
  removePidFile();

  process.exit(0);
}

export async function runDaemon(): Promise<void> {
  console.error(`[Init] Starting Better Call Claude daemon v${PACKAGE_VERSION}...`);

  validateConfig(config);
  console.error("[Init] Configuration validated");

  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  controlToken = readOrCreateToken();
  localUrl = `http://127.0.0.1:${config.port}`;

  // Claim the port first: it is the daemon's identity. Losing this race means
  // another daemon is already serving, so there is nothing for us to do.
  try {
    httpServer = await serveHttp(app, config.port);
    console.error(`[Init] HTTP server listening on 127.0.0.1:${config.port}`);
  } catch (error) {
    if ((error as { code?: string }).code === PORT_IN_USE) {
      console.error(`[Init] Port ${config.port} already in use by another daemon. Exiting.`);
      process.exit(0);
    }
    throw error;
  }

  writePidFile();

  // --- WhatsApp via Baileys (non-blocking so the daemon is usable immediately)
  if (config.whatsappProvider === "baileys") {
    await migrateLegacyAuthDir();

    const { BaileysClient } = await import("./baileys.js");
    const hasAuth = existsSync(join(config.baileysAuthDir, "creds.json"));

    if (hasAuth) {
      baileysClient = new BaileysClient(config.baileysAuthDir);
      console.error("[Init] Connecting to WhatsApp via Baileys (session found)...");
      baileysClient
        .connect()
        .then(() => console.error(`[Init] Baileys connected (auth: ${config.baileysAuthDir})`))
        .catch((err) => {
          console.error("[Init] Baileys connection failed:", err instanceof Error ? err.message : err);
          console.error("[Init] WhatsApp unavailable. Re-pair with: bunx tsx scripts/baileys-pair.ts");
        });
    } else {
      console.error(`[Init] Baileys configured but no session at ${config.baileysAuthDir}`);
      console.error("[Init] Run: bunx tsx scripts/baileys-pair.ts");
    }
  }

  // --- Public URL for provider webhooks
  if (config.publicUrlOverride) {
    publicUrl = config.publicUrlOverride;
    console.error(`[Init] Using BETTERCALLCLAUDE_PUBLIC_URL: ${publicUrl}`);
  } else if (baileysOnly) {
    publicUrl = localUrl;
    console.error("[Init] Baileys-only mode, no tunnel needed");
  } else {
    try {
      transportManager = new TransportManager();
      publicUrl = await transportManager.start(config.port);
      console.error(`[Init] Tailscale Funnel ready: ${publicUrl}`);
    } catch (err) {
      transportManager = null;
      publicUrl = localUrl;
      console.error(`[Init] No public tunnel: ${err instanceof Error ? err.message : err}`);
      console.error("[Init] Voice/SMS webhooks are unavailable; WhatsApp over Baileys still works.");
      console.error("[Init] Set BETTERCALLCLAUDE_PUBLIC_URL if you run your own tunnel.");
    }
  }

  // --- Providers
  if (phoneProviderConfigured) {
    phoneCallManager = new PhoneCallManager({
      ...config,
      telnyxConnectionId: config.telnyxConnectionId,
    });

    if (config.phoneProvider === "twilio" && transportManager) {
      await updateTwilioWebhooks(
        {
          accountSid: config.phoneAccountSid,
          authToken: config.phoneAuthToken,
          phoneNumber: config.phoneNumber,
          whatsappNumber: config.whatsappNumber || undefined,
        },
        publicUrl
      );
    }
  }

  messagingManager = new MessagingManager({
    ...config,
    whatsappProvider: config.whatsappProvider,
    whatsappNumber: config.whatsappNumber || undefined,
  });

  if (baileysClient) {
    messagingManager.setBaileysClient(baileysClient);
  }

  const channels: string[] = [];
  if (phoneProviderConfigured) channels.push("Voice", "SMS");
  if (config.whatsappProvider === "baileys") channels.push("WhatsApp (Baileys)");
  else if (phoneProviderConfigured) channels.push("WhatsApp");
  console.error(`[Init] Phone provider: ${phoneProviderConfigured ? config.phoneProvider : "none"}`);
  console.error(`[Init] Channels enabled: ${channels.join(", ") || "none"}`);

  // Spawned Claude sessions run on this machine, so they talk to the daemon over
  // loopback. Routing them through the public tunnel would send local traffic out
  // to the internet and back, and would break entirely without a tunnel.
  taskExecutor = new TaskExecutor(localUrl, controlToken);

  if (config.whatsappProvider === "baileys") {
    whatsappChatManager = new WhatsAppChatManager(
      taskExecutor,
      localUrl,
      lastKnownCwd,
      config.whatsappChatHistorySize,
      controlToken
    );
    console.error(
      `[Init] WhatsApp Chat Manager ready (session ${whatsappChatManager.getSessionId().slice(0, 8)})`
    );
  }

  phoneAPI = createPhoneAPI(
    phoneCallManager,
    conversationManager,
    { phoneProvider: config.phoneProvider, userPhoneNumber: config.userPhoneNumber },
    () => publicUrl,
    taskExecutor,
    messagingManager,
    whatsappChatManager || undefined
  );

  // The spawned-Claude API is reachable through the tunnel too, so it needs the
  // same bearer token as the control plane.
  app.use("/api/*", requireAuth);
  app.route("/api", phoneAPI.api);
  console.error(`[Init] Task API ready at ${localUrl}/api/*`);

  if (baileysClient) {
    baileysClient.onInboundMessage(handleInboundWhatsApp);
    console.error("[Init] Baileys inbound handler registered");
  }

  if (phoneProviderConfigured && transportManager) {
    console.error(`[Init] Webhooks:`);
    console.error(`       Voice:    ${publicUrl}/webhook/${config.phoneProvider}/inbound`);
    console.error(`       SMS:      ${publicUrl}/webhook/${config.phoneProvider}/sms`);
    if (config.whatsappProvider !== "baileys") {
      console.error(`       WhatsApp: ${publicUrl}/webhook/${config.phoneProvider}/whatsapp`);
    }
  }

  process.on("SIGINT", () => void shutdown("Received SIGINT"));
  process.on("SIGTERM", () => void shutdown("Received SIGTERM"));

  cleanupTimer = setInterval(() => {
    conversationManager.cleanupOld();
    taskExecutor.cleanup();
  }, 3600000);
  cleanupTimer.unref?.();

  if (config.daemonIdleTimeoutMs > 0) {
    idleTimer = setInterval(() => {
      const idleFor = Date.now() - lastActivity;
      const busy =
        conversationManager.getActiveConversations().length > 0 ||
        whatsappChatManager?.getIsProcessing() ||
        phoneAPI.hasPendingWhatsAppWait();
      if (!busy && idleFor > config.daemonIdleTimeoutMs) {
        void shutdown(`Idle for ${Math.round(idleFor / 1000)}s`);
      }
    }, 60000);
    idleTimer.unref?.();
  }

  console.error("[Init] Daemon ready");
}
