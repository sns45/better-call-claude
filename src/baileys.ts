/**
 * Baileys WhatsApp Client
 * Connects to WhatsApp Web protocol via WebSocket using @whiskeysockets/baileys.
 * Enables free, personal WhatsApp messaging without Twilio/Telnyx.
 */

import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  Browsers,
  type WASocket,
  type BaileysEventMap,
  type proto,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import pino from "pino";
import qrcode from "qrcode-terminal";
import { mkdir } from "fs/promises";
import type { InboundMessageData } from "./messaging.js";

/**
 * Convert E.164 phone number (+1234567890) to WhatsApp JID (1234567890@s.whatsapp.net)
 */
export function toJid(phone: string): string {
  const digits = phone.replace(/[^\d]/g, "");
  return `${digits}@s.whatsapp.net`;
}

/**
 * Convert WhatsApp JID (1234567890@s.whatsapp.net) to E.164 phone number (+1234567890)
 */
export function fromJid(jid: string): string {
  const digits = jid.split("@")[0];
  return `+${digits}`;
}

/**
 * Extract text content from a Baileys message
 */
export function extractMessageText(msg: proto.IMessage | null | undefined): string | null {
  if (!msg) return null;
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    null
  );
}

type InboundHandler = (message: InboundMessageData) => void;

export interface BaileysClientOptions {
  /** Print QR code directly to terminal (true for standalone scripts, false for MCP) */
  printQR?: boolean;
}

export class BaileysClient {
  private socket: WASocket | null = null;
  private authDir: string;
  private inboundHandler: InboundHandler | null = null;
  private connected = false;
  private intentionalDisconnect = false;
  private printQR: boolean;
  /** IDs of messages we sent, used to filter echo in self-chat */
  private sentMessageIds: Set<string> = new Set();
  /** IDs of messages already processed; dedups repeated upserts for one message */
  private processedMessageIds: Set<string> = new Set();
  /** Debug log of recent messages.upsert events (ring buffer for diagnostics) */
  private debugLog: Array<{ ts: number; type: string; count: number; details: string }> = [];
  /** In-flight connect(), so concurrent callers share one socket. */
  private connecting: Promise<void> | null = null;
  /** Consecutive failed attempts, for exponential backoff. */
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(authDir: string, options?: BaileysClientOptions) {
    this.authDir = authDir;
    this.printQR = options?.printQR ?? false;
  }

  /** Get recent debug events (for /health diagnostics) */
  getDebugLog(): typeof this.debugLog {
    return this.debugLog;
  }

  /**
   * Connect to WhatsApp, resolving once the socket is open.
   *
   * Reconnects are handled internally by scheduleReconnect(): the old socket is
   * always torn down first so its listeners cannot keep firing. Calling connect()
   * again while a connect is in flight joins the existing attempt rather than
   * opening a second socket.
   */
  async connect(): Promise<void> {
    if (this.connecting) return this.connecting;

    this.intentionalDisconnect = false;
    this.connecting = this.openSocket().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  /** Close and unwire the current socket without triggering a reconnect. */
  private teardownSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.connected = false;
    if (!socket) return;

    // Drop listeners first so a close event from this socket cannot race with
    // the replacement socket we are about to create. Each step is isolated so a
    // half-built socket still gets closed.
    try {
      socket.ev.removeAllListeners?.("connection.update");
      socket.ev.removeAllListeners?.("creds.update");
      socket.ev.removeAllListeners?.("messages.upsert");
    } catch {
      // Listener bookkeeping is best effort.
    }

    try {
      socket.end(undefined);
    } catch {
      // Already dead, so nothing to clean up.
    }
  }

  /** Schedule a reconnect with capped exponential backoff. */
  private scheduleReconnect(): void {
    if (this.intentionalDisconnect) return;
    if (this.reconnectTimer) return;

    this.reconnectAttempts += 1;
    const delay = Math.min(60_000, 2000 * 2 ** Math.min(this.reconnectAttempts - 1, 5));
    console.error(`[Baileys] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.intentionalDisconnect) return;
      this.connect().catch((err) => {
        console.error("[Baileys] Reconnect failed:", err instanceof Error ? err.message : err);
        this.scheduleReconnect();
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async openSocket(): Promise<void> {
    await mkdir(this.authDir, { recursive: true });
    this.teardownSocket();

    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);

    const logger = pino({ level: this.printQR ? "warn" : "silent" });

    // Fetch latest WhatsApp Web version; stale versions cause 405 rejection
    const { version } = await fetchLatestBaileysVersion();

    const socket = makeWASocket({
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      version,
      logger,
      // printQRInTerminal is deprecated in Baileys 6.7+; we render the QR
      // ourselves from the connection.update event below.
      browser: Browsers.macOS("Chrome"),
    });
    this.socket = socket;

    return new Promise<void>((resolve, reject) => {
      let settled = false;

      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        fn();
      };

      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("Baileys connection timed out after 120s"));
        }
      }, 120_000);
      timeout.unref?.();

      socket.ev.on("creds.update", saveCreds);

      socket.ev.on("connection.update", (update) => {
        // Ignore events from a socket we have already replaced.
        if (this.socket !== socket) return;

        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          // Render QR to stderr (stdout is reserved for MCP stdio transport)
          process.stderr.write("\n[Baileys] Scan this QR code with WhatsApp:\n\n");
          qrcode.generate(qr, { small: true }, (qrString: string) => {
            process.stderr.write(qrString + "\n");
          });
        }

        if (connection === "open") {
          this.connected = true;
          this.reconnectAttempts = 0;
          console.error("[Baileys] Connected to WhatsApp");
          settle(resolve);
        }

        if (connection === "close") {
          this.connected = false;

          if (this.intentionalDisconnect) return;

          const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;

          if (statusCode === DisconnectReason.loggedOut) {
            console.error(`[Baileys] Logged out. Delete ${this.authDir} and re-pair`);
            this.intentionalDisconnect = true;
            this.teardownSocket();
            settle(() => reject(new Error("WhatsApp logged out")));
            return;
          }

          console.error(`[Baileys] Disconnected (code ${statusCode})`);
          this.teardownSocket();

          if (settled) {
            // Already handed a connection to the caller, so recover in background.
            this.scheduleReconnect();
          } else {
            // Never connected: fail this attempt so the caller learns about it,
            // then keep retrying in the background.
            settle(() => reject(new Error(`Baileys disconnected before connecting (code ${statusCode})`)));
            this.scheduleReconnect();
          }
        }
      });

      socket.ev.on("messages.upsert", (upsert) => {
        if (this.socket !== socket) return;
        this.handleUpsert(upsert);
      });
    });
  }

  private handleUpsert(upsert: BaileysEventMap["messages.upsert"]): void {
    // Debug: log ALL upsert events (even non-notify) to diagnose inbound issues
    const ownJid = this.socket?.user?.id?.split(":")[0] || "";
    const debugEntry = {
      ts: Date.now(),
      type: upsert.type,
      count: upsert.messages.length,
      details: upsert.messages.map(m => {
        const remote = m.key.remoteJid?.split("@")[0] || "?";
        const text = extractMessageText(m.message);
        return `from=${remote} own=${ownJid} fromMe=${m.key.fromMe} id=${m.key.id?.slice(0, 8)} echo=${m.key.id ? this.sentMessageIds.has(m.key.id) : false} text=${text?.slice(0, 30) || "(none)"}`;
      }).join("; "),
    };
    this.debugLog.push(debugEntry);
    if (this.debugLog.length > 20) this.debugLog.shift();
    console.error(`[Baileys:upsert] type=${upsert.type} msgs=${upsert.messages.length} ${debugEntry.details}`);

    if (upsert.type !== "notify") return;

    for (const msg of upsert.messages) {
      // Skip messages we sent ourselves (echo filtering for self-chat)
      if (msg.key.id && this.sentMessageIds.has(msg.key.id)) {
        console.error(`[Baileys] Skipping echo for sent message ${msg.key.id}`);
        continue;
      }

      // Deduplicate: WhatsApp may deliver the same message multiple times
      // (e.g., via both phone-number JID and LID JID)
      if (msg.key.id && this.processedMessageIds.has(msg.key.id)) {
        continue;
      }

      // Skip group messages and broadcasts
      if (msg.key.remoteJid?.endsWith("@g.us")) continue;
      if (msg.key.remoteJid === "status@broadcast") continue;

      // Only process messages sent by the logged-in user (fromMe=true).
      // This covers self-chat ("Message Yourself") regardless of whether
      // WhatsApp uses phone-number JIDs or LID (Linked Identity) JIDs.
      if (!msg.key.fromMe) continue;

      const text = extractMessageText(msg.message);
      if (!text) continue;

      // Mark as processed to prevent duplicate handling
      if (msg.key.id) {
        const id = msg.key.id;
        this.processedMessageIds.add(id);
        const t = setTimeout(() => this.processedMessageIds.delete(id), 120_000);
        t.unref?.();
      }

      const from = fromJid(msg.key.remoteJid || "");
      const to = fromJid(this.socket?.user?.id || "");

      const inbound: InboundMessageData = {
        type: "whatsapp",
        messageId: msg.key.id || crypto.randomUUID(),
        from,
        to,
        content: text,
        timestamp: msg.messageTimestamp
          ? new Date(Number(msg.messageTimestamp) * 1000)
          : new Date(),
      };

      console.error(`[Baileys] Inbound from ${from}: ${text.slice(0, 80)}`);
      try {
        this.inboundHandler?.(inbound);
      } catch (err) {
        // A throwing handler must not kill the socket's event loop.
        console.error("[Baileys] Inbound handler threw:", err instanceof Error ? err.message : err);
      }
    }
  }

  async sendMessage(to: string, text: string): Promise<string> {
    if (!this.socket || !this.connected) {
      throw new Error("Baileys not connected");
    }
    const jid = toJid(to);
    const result = await this.socket.sendMessage(jid, { text });
    const messageId = result?.key?.id || crypto.randomUUID();
    // Track sent message ID so we can filter the echo in messages.upsert
    this.sentMessageIds.add(messageId);
    const expiry = setTimeout(() => this.sentMessageIds.delete(messageId), 60_000);
    expiry.unref?.();
    console.error(`[Baileys] Sent to ${to}: ${text.slice(0, 80)} (id: ${messageId})`);
    return messageId;
  }

  onInboundMessage(handler: InboundHandler): void {
    this.inboundHandler = handler;
  }

  isConnected(): boolean {
    return this.connected;
  }

  disconnect(): void {
    this.intentionalDisconnect = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.teardownSocket();
    console.error("[Baileys] Disconnected");
  }
}
