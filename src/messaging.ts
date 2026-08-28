/**
 * Messaging Manager
 * Handles SMS and WhatsApp messaging via Telnyx (primary) or Twilio
 */

export interface MessagingConfig {
  phoneProvider: "telnyx" | "twilio";
  whatsappProvider?: "baileys";
  phoneAccountSid: string;
  phoneAuthToken: string;
  phoneNumber: string;
  whatsappNumber?: string;  // Separate WhatsApp number (e.g., Twilio Sandbox)
  /** Country code applied to bare national numbers. Defaults to "1" (US). */
  defaultCountryCode?: string;
  /** Telnyx messaging profile id, required for Telnyx WhatsApp sends. */
  telnyxMessagingProfileId?: string;
}

export interface InboundMessageData {
  type: "sms" | "whatsapp";
  messageId: string;
  from: string;
  to: string;
  content: string;
  timestamp?: Date;
}

/** Shape of the Telnyx `POST /v2/messages` success body we rely on. */
interface TelnyxMessageResponse {
  data?: { id?: string };
}

/** Shape of the Twilio Messages API success body we rely on. */
interface TwilioMessageResponse {
  sid?: string;
  status?: string;
}

export interface MessageStatusData {
  messageId: string;
  status: "queued" | "sent" | "delivered" | "failed" | "read";
  errorCode?: string;
  errorMessage?: string;
}

export class MessagingManager {
  private config: MessagingConfig;
  private baileysClient: { sendMessage(to: string, text: string): Promise<string> } | null = null;

  constructor(config: MessagingConfig) {
    this.config = config;
  }

  setBaileysClient(client: { sendMessage(to: string, text: string): Promise<string> }): void {
    this.baileysClient = client;
  }

  /**
   * Normalize a phone number to E.164 (+<country><subscriber>).
   *
   * The previous implementation assumed every number without a "+" was American
   * and unconditionally prefixed "+1", which corrupted any international number
   * (e.g. 919876543210 became +1919876543210). Only a bare national-length
   * number gets a default country code now, and that code is configurable.
   */
  private normalizePhoneNumber(phone: string): string {
    // Strip formatting, and any "whatsapp:" scheme prefix, keeping a leading +.
    const stripped = phone.trim().replace(/^whatsapp:/i, "");
    let digits = stripped.replace(/[^\d+]/g, "");

    // Already E.164, so keep exactly what the caller gave us.
    if (digits.startsWith("+")) {
      const normalized = "+" + digits.slice(1).replace(/\D/g, "");
      this.logNormalization(phone, normalized);
      return normalized;
    }

    // "00" is the international access prefix used across most of the world.
    if (digits.startsWith("00")) {
      const normalized = "+" + digits.slice(2);
      this.logNormalization(phone, normalized);
      return normalized;
    }

    const country = (this.config.defaultCountryCode || "1").replace(/\D/g, "");

    // A number long enough to already carry a country code is left intact;
    // only a bare national number gets the default country code prefixed.
    const NATIONAL_MAX_LENGTH = 10;
    const normalized =
      digits.length > NATIONAL_MAX_LENGTH ? `+${digits}` : `+${country}${digits}`;

    this.logNormalization(phone, normalized);
    return normalized;
  }

  private logNormalization(input: string, output: string): void {
    if (input !== output) {
      console.error(`[Messaging] Normalized phone: ${input} -> ${output}`);
    }
  }

  /**
   * Send an SMS message
   * @returns The message ID from the provider
   */
  async sendSMS(to: string, message: string): Promise<string> {
    const normalizedTo = this.normalizePhoneNumber(to);
    console.error(`[Messaging] Sending SMS to ${normalizedTo}: ${message.slice(0, 50)}...`);

    if (this.config.phoneProvider === "telnyx") {
      return this.sendTelnyxSMS(normalizedTo, message);
    } else {
      return this.sendTwilioSMS(normalizedTo, message);
    }
  }

  private async sendTelnyxSMS(to: string, message: string): Promise<string> {
    const response = await fetch("https://api.telnyx.com/v2/messages", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.phoneAuthToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: this.config.phoneNumber,
        to,
        text: message,
        type: "SMS",
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Telnyx SMS failed: ${error}`);
    }

    const data = (await response.json()) as TelnyxMessageResponse;
    const messageId = data.data?.id;
    if (!messageId) {
      throw new Error("Telnyx SMS response did not include a message id");
    }
    console.error(`[Messaging] Telnyx SMS sent: ${messageId}`);
    return messageId;
  }

  private async sendTwilioSMS(to: string, message: string): Promise<string> {
    const auth = Buffer.from(
      `${this.config.phoneAccountSid}:${this.config.phoneAuthToken}`
    ).toString("base64");

    // Normalize the from number too
    const normalizedFrom = this.normalizePhoneNumber(this.config.phoneNumber);

    console.error(`[Messaging] Twilio SMS: From=${normalizedFrom}, To=${to}`);

    const response = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${this.config.phoneAccountSid}/Messages.json`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          From: normalizedFrom,
          To: to,
          Body: message,
        }),
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      let errorDetail = errorText;
      try {
        const errorJson = JSON.parse(errorText);
        errorDetail = `${errorJson.code}: ${errorJson.message}`;
      } catch {}
      console.error(`[Messaging] Twilio SMS failed: ${errorDetail}`);
      throw new Error(`Twilio SMS failed: ${errorDetail}`);
    }

    const data = (await response.json()) as TwilioMessageResponse;
    if (!data.sid) {
      throw new Error("Twilio SMS response did not include a message SID");
    }
    console.error(`[Messaging] Twilio SMS sent: ${data.sid}, status: ${data.status}`);
    return data.sid;
  }

  /**
   * Send a WhatsApp message
   * @returns The message ID from the provider
   */
  async sendWhatsApp(to: string, message: string): Promise<string> {
    const normalizedTo = this.normalizePhoneNumber(to);
    console.error(`[Messaging] Sending WhatsApp to ${normalizedTo}: ${message.slice(0, 50)}...`);

    // Baileys takes priority when configured
    if (this.config.whatsappProvider === "baileys" && this.baileysClient) {
      return this.sendBaileysWhatsApp(normalizedTo, message);
    }

    if (this.config.phoneProvider === "telnyx") {
      return this.sendTelnyxWhatsApp(normalizedTo, message);
    } else {
      return this.sendTwilioWhatsApp(normalizedTo, message);
    }
  }

  private async sendBaileysWhatsApp(to: string, message: string): Promise<string> {
    if (!this.baileysClient) {
      throw new Error("Baileys client not initialized");
    }

    // Retry with backoff; the Baileys WebSocket may temporarily disconnect
    const maxRetries = 3;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const messageId = await this.baileysClient.sendMessage(to, message);
        console.error(`[Messaging] Baileys WhatsApp sent: ${messageId}`);
        return messageId;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (attempt < maxRetries && errMsg.includes("not connected")) {
          const delay = attempt * 3000; // 3s, 6s
          console.error(`[Messaging] Baileys not connected, retry ${attempt}/${maxRetries} in ${delay}ms...`);
          await new Promise(r => setTimeout(r, delay));
        } else {
          throw err;
        }
      }
    }
    throw new Error("Baileys send failed after retries");
  }

  private async sendTelnyxWhatsApp(to: string, message: string): Promise<string> {
    // Telnyx WhatsApp API
    // Note: Requires WhatsApp Business setup in Telnyx portal
    const response = await fetch("https://api.telnyx.com/v2/messages", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.phoneAuthToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: this.config.phoneNumber,
        to,
        text: message,
        type: "whatsapp",
        // A messaging profile id is a distinct credential from the account SID;
        // fall back to the SID only for older configs that reused it.
        messaging_profile_id:
          this.config.telnyxMessagingProfileId || this.config.phoneAccountSid,
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Telnyx WhatsApp failed: ${error}`);
    }

    const data = (await response.json()) as TelnyxMessageResponse;
    const messageId = data.data?.id;
    if (!messageId) {
      throw new Error("Telnyx WhatsApp response did not include a message id");
    }
    console.error(`[Messaging] Telnyx WhatsApp sent: ${messageId}`);
    return messageId;
  }

  private async sendTwilioWhatsApp(to: string, message: string): Promise<string> {
    const auth = Buffer.from(
      `${this.config.phoneAccountSid}:${this.config.phoneAuthToken}`
    ).toString("base64");

    // Use separate WhatsApp number if configured (e.g., for Twilio Sandbox)
    const fromNumber = this.config.whatsappNumber || this.config.phoneNumber;

    console.error(`[Messaging] WhatsApp config: whatsappNumber="${this.config.whatsappNumber}", phoneNumber="${this.config.phoneNumber}", using="${fromNumber}"`);

    // Twilio WhatsApp requires "whatsapp:" prefix
    const whatsappTo = to.startsWith("whatsapp:") ? to : `whatsapp:${to}`;
    const whatsappFrom = fromNumber.startsWith("whatsapp:")
      ? fromNumber
      : `whatsapp:${fromNumber}`;

    console.error(`[Messaging] Twilio WhatsApp: From=${whatsappFrom}, To=${whatsappTo}`);

    const response = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${this.config.phoneAccountSid}/Messages.json`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          From: whatsappFrom,
          To: whatsappTo,
          Body: message,
        }),
      }
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Twilio WhatsApp failed: ${error}`);
    }

    const data = (await response.json()) as TwilioMessageResponse;
    if (!data.sid) {
      throw new Error("Twilio WhatsApp response did not include a message SID");
    }
    console.error(`[Messaging] Twilio WhatsApp sent: ${data.sid}`);
    return data.sid;
  }

  /**
   * Parse an inbound message webhook
   */
  parseInboundMessage(provider: "telnyx" | "twilio", body: any): InboundMessageData | null {
    if (provider === "telnyx") {
      return this.parseTelnyxInboundMessage(body);
    } else {
      return this.parseTwilioInboundMessage(body);
    }
  }

  private parseTelnyxInboundMessage(body: any): InboundMessageData | null {
    const eventType = body?.data?.event_type || "";
    const payload = body?.data?.payload || {};

    // Handle both SMS and WhatsApp inbound
    if (eventType !== "message.received") {
      return null;
    }

    const type = payload.type === "whatsapp" ? "whatsapp" : "sms";

    return {
      type,
      messageId: payload.id || "",
      from: payload.from?.phone_number || payload.from || "",
      to: payload.to?.[0]?.phone_number || payload.to || "",
      content: payload.text || "",
      timestamp: payload.received_at ? new Date(payload.received_at) : new Date(),
    };
  }

  private parseTwilioInboundMessage(body: any): InboundMessageData | null {
    // Twilio sends form-encoded data for inbound messages
    if (!body?.Body) {
      return null;
    }

    // Detect WhatsApp from the "whatsapp:" prefix
    const from = body.From || "";
    const type = from.startsWith("whatsapp:") ? "whatsapp" : "sms";

    return {
      type,
      messageId: body.MessageSid || "",
      from: from.replace("whatsapp:", ""),
      to: (body.To || "").replace("whatsapp:", ""),
      content: body.Body || "",
      timestamp: new Date(),
    };
  }

  /**
   * Parse a message status webhook
   */
  parseStatusWebhook(provider: "telnyx" | "twilio", body: any): MessageStatusData | null {
    if (provider === "telnyx") {
      return this.parseTelnyxStatusWebhook(body);
    } else {
      return this.parseTwilioStatusWebhook(body);
    }
  }

  private parseTelnyxStatusWebhook(body: any): MessageStatusData | null {
    const eventType = body?.data?.event_type || "";
    const payload = body?.data?.payload || {};

    const statusMap: Record<string, MessageStatusData["status"]> = {
      "message.sent": "sent",
      "message.delivered": "delivered",
      "message.finalized": "delivered",
      "message.failed": "failed",
      // WhatsApp specific
      "whatsapp.message.sent": "sent",
      "whatsapp.message.delivered": "delivered",
      "whatsapp.message.read": "read",
      "whatsapp.message.failed": "failed",
    };

    const status = statusMap[eventType];
    if (!status) {
      return null;
    }

    return {
      messageId: payload.id || "",
      status,
      errorCode: payload.errors?.[0]?.code,
      errorMessage: payload.errors?.[0]?.detail,
    };
  }

  private parseTwilioStatusWebhook(body: any): MessageStatusData | null {
    const twilioStatus = body?.MessageStatus || body?.SmsStatus || "";

    const statusMap: Record<string, MessageStatusData["status"]> = {
      queued: "queued",
      sent: "sent",
      delivered: "delivered",
      failed: "failed",
      undelivered: "failed",
      read: "read",
    };

    const status = statusMap[twilioStatus];
    if (!status) {
      return null;
    }

    return {
      messageId: body.MessageSid || body.SmsSid || "",
      status,
      errorCode: body.ErrorCode,
      errorMessage: body.ErrorMessage,
    };
  }
}
