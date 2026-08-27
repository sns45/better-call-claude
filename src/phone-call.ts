/**
 * Phone Call Manager
 * Handles phone calls via Telnyx (Call Control) or Twilio (TwiML)
 * Integrates with OpenAI for TTS/STT
 *
 * The two providers are genuinely different protocols and are treated as such:
 *   - Twilio  : the webhook *response body* drives the call (TwiML).
 *   - Telnyx  : webhooks are notifications; the call is driven by REST commands
 *               issued through the Telnyx SDK. Returning TwiML to Telnyx does
 *               nothing at all.
 */

import Telnyx from "telnyx";
import OpenAI, { toFile } from "openai";

/** Languages the Telnyx speak/gather commands accept. */
const TELNYX_LANGUAGES = [
  "arb", "cmn-CN", "cy-GB", "da-DK", "de-DE", "en-AU", "en-GB", "en-GB-WLS",
  "en-IN", "en-US", "es-ES", "es-MX", "es-US", "fr-CA", "fr-FR", "hi-IN",
  "is-IS", "it-IT", "ja-JP", "ko-KR", "nb-NO", "nl-NL", "pl-PL", "pt-BR",
  "pt-PT", "ro-RO", "ru-RU", "sv-SE", "tr-TR",
] as const;

export type TelnyxLanguage = (typeof TELNYX_LANGUAGES)[number];

export function normalizeTelnyxLanguage(value: string | undefined): TelnyxLanguage {
  return (TELNYX_LANGUAGES as readonly string[]).includes(value ?? "")
    ? (value as TelnyxLanguage)
    : "en-US";
}

export interface PhoneCallConfig {
  phoneProvider: "telnyx" | "twilio";
  phoneAccountSid: string;
  phoneAuthToken: string;
  phoneNumber: string;
  openaiApiKey: string;
  ttsVoice: string;
  telnyxVoice?: string;
  telnyxLanguage?: string;
  /** Telnyx Call Control App id. Falls back to phoneAccountSid. */
  telnyxConnectionId?: string;
  sttSilenceDurationMs: number;
}

export interface InboundWebhookData {
  type: "call.initiated" | "call.answered" | "call.hangup" | "unknown";
  providerCallId: string;
  from: string;
  to: string;
}

export interface SpeechResult {
  transcript: string | null;
  confidence?: number;
}

export interface StatusResult {
  state: "ringing" | "answered" | "completed" | "failed" | "busy" | "no-answer";
}

export class PhoneCallManager {
  private config: PhoneCallConfig;
  private telnyx: Telnyx | null = null;
  private openai: OpenAI;
  /**
   * Telnyx dials asynchronously and cannot carry a greeting in the dial
   * command, so outbound greetings are held here until `call.answered` arrives.
   */
  private pendingGreetings: Map<string, string> = new Map();

  constructor(config: PhoneCallConfig) {
    this.config = config;

    this.openai = new OpenAI({
      apiKey: config.openaiApiKey,
    });

    if (config.phoneProvider === "telnyx") {
      // Telnyx v5 takes an options object; passing a bare string silently
      // produced a client with no credentials on older code.
      this.telnyx = new Telnyx({ apiKey: config.phoneAuthToken });
    }
  }

  /** True when the provider is driven by TwiML webhook responses (Twilio only). */
  usesTwiml(): boolean {
    return this.config.phoneProvider === "twilio";
  }

  private requireTelnyx(): Telnyx {
    if (!this.telnyx) throw new Error("Telnyx client not initialized");
    return this.telnyx;
  }

  private get telnyxVoice(): string {
    return this.config.telnyxVoice || "female";
  }

  private get telnyxLanguage(): TelnyxLanguage {
    return normalizeTelnyxLanguage(this.config.telnyxLanguage);
  }

  /**
   * Initiate an outbound call
   */
  async initiateCall(
    to: string,
    message: string,
    statusUrl: string,
    gatherUrl: string
  ): Promise<string> {
    console.error(`[PhoneCall] Initiating call to ${to}`);

    if (this.config.phoneProvider === "telnyx") {
      return this.initiateTelnyxCall(to, message, statusUrl, gatherUrl);
    } else {
      return this.initiateTwilioCall(to, message, statusUrl, gatherUrl);
    }
  }

  private async initiateTelnyxCall(
    to: string,
    message: string,
    statusUrl: string,
    _gatherUrl: string
  ): Promise<string> {
    const telnyx = this.requireTelnyx();
    const connectionId = this.config.telnyxConnectionId || this.config.phoneAccountSid;

    if (!connectionId) {
      throw new Error(
        "Telnyx requires a Call Control App id. Set BETTERCALLCLAUDE_TELNYX_CONNECTION_ID."
      );
    }

    try {
      const response = await telnyx.calls.dial({
        connection_id: connectionId,
        to,
        from: this.config.phoneNumber,
        answering_machine_detection: "detect",
        webhook_url: statusUrl,
      });

      const callControlId = response.data?.call_control_id;
      if (!callControlId) {
        throw new Error("No call_control_id returned from Telnyx");
      }

      // Telnyx cannot speak during dial. Hold the greeting until call.answered.
      this.pendingGreetings.set(callControlId, message);
      console.error(`[PhoneCall] Telnyx call created: ${callControlId} (greeting queued)`);

      return callControlId;
    } catch (error) {
      console.error("[PhoneCall] Telnyx call error:", error);
      throw error;
    }
  }

  private async initiateTwilioCall(
    to: string,
    message: string,
    statusUrl: string,
    gatherUrl: string
  ): Promise<string> {
    const auth = Buffer.from(
      `${this.config.phoneAccountSid}:${this.config.phoneAuthToken}`
    ).toString("base64");

    const twiml = this.generateTwiML(message, gatherUrl);

    const response = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${this.config.phoneAccountSid}/Calls.json`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          To: to,
          From: this.config.phoneNumber,
          Twiml: twiml,
          StatusCallback: statusUrl,
        }),
      }
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Twilio call failed: ${error}`);
    }

    const data = (await response.json()) as { sid: string };
    console.error(`[PhoneCall] Twilio call created: ${data.sid}`);
    return data.sid;
  }

  /**
   * Answer a ringing inbound Telnyx call.
   * Twilio answers implicitly by returning TwiML, so this is a no-op there.
   */
  async answerCall(providerCallId: string, greeting?: string): Promise<void> {
    if (this.config.phoneProvider !== "telnyx") return;

    const telnyx = this.requireTelnyx();
    if (greeting) this.pendingGreetings.set(providerCallId, greeting);

    await telnyx.calls.actions.answer(providerCallId, {});
    console.error(`[PhoneCall] Answered Telnyx call ${providerCallId}`);
  }

  /**
   * Drive a Telnyx call once it has been answered: speak the queued greeting
   * and start listening. Safe to call more than once for the same call.
   */
  async onCallAnswered(providerCallId: string): Promise<void> {
    if (this.config.phoneProvider !== "telnyx") return;

    const greeting = this.pendingGreetings.get(providerCallId);
    this.pendingGreetings.delete(providerCallId);

    if (greeting) {
      await this.speakToCall(providerCallId, greeting, true);
    } else {
      await this.startTelnyxListening(providerCallId);
    }
  }

  /** Discard a queued greeting, e.g. when the call failed before answering. */
  clearPendingGreeting(providerCallId: string): void {
    this.pendingGreetings.delete(providerCallId);
  }

  hasPendingGreeting(providerCallId: string): boolean {
    return this.pendingGreetings.has(providerCallId);
  }

  /**
   * Speak to an active call
   * @param gatherUrl - Required for Twilio when waitForResponse is true
   */
  async speakToCall(
    providerCallId: string,
    message: string,
    waitForResponse: boolean,
    gatherUrl?: string
  ): Promise<void> {
    console.error(`[PhoneCall] Speaking to call ${providerCallId}: ${message.slice(0, 50)}...`);

    if (this.config.phoneProvider === "telnyx") {
      await this.speakToTelnyxCall(providerCallId, message, waitForResponse);
    } else {
      await this.speakToTwilioCall(providerCallId, message, waitForResponse, gatherUrl);
    }
  }

  private async speakToTelnyxCall(
    callControlId: string,
    message: string,
    waitForResponse: boolean
  ): Promise<void> {
    const telnyx = this.requireTelnyx();

    try {
      if (waitForResponse) {
        // One command speaks the prompt and collects DTMF, so the caller can
        // press # to hand control back. Speech arrives separately via
        // transcription webhooks.
        await telnyx.calls.actions.gatherUsingSpeak(callControlId, {
          payload: message,
          voice: this.telnyxVoice,
          language: this.telnyxLanguage,
          minimum_digits: 1,
          maximum_digits: 128,
          terminating_digit: "#",
          timeout_millis: this.config.sttSilenceDurationMs,
        });
        await this.startTelnyxListening(callControlId);
      } else {
        await telnyx.calls.actions.speak(callControlId, {
          payload: message,
          voice: this.telnyxVoice,
          language: this.telnyxLanguage,
        });
      }

      console.error(`[PhoneCall] Spoke to Telnyx call ${callControlId}`);
    } catch (error) {
      console.error("[PhoneCall] Telnyx speak error:", error);
      throw error;
    }
  }

  /**
   * Start Telnyx real-time transcription so spoken replies reach the
   * call.transcription webhook. Failures are non-fatal: DTMF still works.
   */
  private async startTelnyxListening(callControlId: string): Promise<void> {
    const telnyx = this.requireTelnyx();
    try {
      await telnyx.calls.actions.startTranscription(callControlId, {
        transcription_engine: "Telnyx",
        transcription_tracks: "inbound",
      });
    } catch (error) {
      console.error(
        `[PhoneCall] Telnyx transcription unavailable for ${callControlId}: ${
          error instanceof Error ? error.message : error
        }`
      );
    }
  }

  /**
   * Speak to an active Twilio call using the Modify Call API
   * This injects new TwiML into an in-progress call
   */
  private async speakToTwilioCall(
    callSid: string,
    message: string,
    waitForResponse: boolean,
    gatherUrl?: string
  ): Promise<void> {
    const auth = Buffer.from(
      `${this.config.phoneAccountSid}:${this.config.phoneAuthToken}`
    ).toString("base64");

    let twiml: string;
    if (waitForResponse && gatherUrl) {
      twiml = this.generateGatherTwiML(message, gatherUrl);
    } else {
      twiml = this.generateSayTwiML(message);
    }

    const response = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${this.config.phoneAccountSid}/Calls/${callSid}.json`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          Twiml: twiml,
        }),
      }
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Twilio speak failed: ${error}`);
    }

    console.error(`[PhoneCall] Spoke to Twilio call ${callSid}`);
  }

  /**
   * End an active call
   */
  async endCall(providerCallId: string): Promise<void> {
    console.error(`[PhoneCall] Ending call ${providerCallId}`);
    this.pendingGreetings.delete(providerCallId);

    if (this.config.phoneProvider === "telnyx") {
      await this.endTelnyxCall(providerCallId);
    } else {
      await this.endTwilioCall(providerCallId);
    }
  }

  private async endTelnyxCall(callControlId: string): Promise<void> {
    const telnyx = this.requireTelnyx();

    try {
      await telnyx.calls.actions.hangup(callControlId, {});
      console.error(`[PhoneCall] Telnyx call ${callControlId} ended`);
    } catch (error) {
      console.error("[PhoneCall] Telnyx hangup error:", error);
      throw error;
    }
  }

  private async endTwilioCall(callSid: string): Promise<void> {
    const auth = Buffer.from(
      `${this.config.phoneAccountSid}:${this.config.phoneAuthToken}`
    ).toString("base64");

    const response = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${this.config.phoneAccountSid}/Calls/${callSid}.json`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          Status: "completed",
        }),
      }
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Twilio hangup failed: ${error}`);
    }

    console.error(`[PhoneCall] Twilio call ${callSid} ended`);
  }

  /**
   * Parse inbound webhook data
   */
  parseInboundWebhook(
    provider: "telnyx" | "twilio",
    body: any
  ): InboundWebhookData {
    if (provider === "telnyx") {
      return this.parseTelnyxInboundWebhook(body);
    } else {
      return this.parseTwilioInboundWebhook(body);
    }
  }

  private parseTelnyxInboundWebhook(body: any): InboundWebhookData {
    const eventType = body?.data?.event_type || "";
    const payload = body?.data?.payload || {};

    let type: InboundWebhookData["type"] = "unknown";
    if (eventType === "call.initiated") {
      type = "call.initiated";
    } else if (eventType === "call.answered") {
      type = "call.answered";
    } else if (eventType === "call.hangup") {
      type = "call.hangup";
    }

    return {
      type,
      providerCallId: payload.call_control_id || "",
      from: payload.from || "",
      to: payload.to || "",
    };
  }

  private parseTwilioInboundWebhook(body: any): InboundWebhookData {
    const callStatus = body?.CallStatus || "";

    let type: InboundWebhookData["type"] = "unknown";
    if (callStatus === "ringing") {
      type = "call.initiated";
    } else if (callStatus === "in-progress") {
      type = "call.answered";
    } else if (callStatus === "completed") {
      type = "call.hangup";
    }

    return {
      type,
      providerCallId: body?.CallSid || "",
      from: body?.From || "",
      to: body?.To || "",
    };
  }

  /**
   * Parse speech result from gather webhook
   */
  parseSpeechResult(provider: "telnyx" | "twilio", body: any): SpeechResult {
    if (provider === "telnyx") {
      return this.parseTelnyxSpeechResult(body);
    } else {
      return this.parseTwilioSpeechResult(body);
    }
  }

  private parseTelnyxSpeechResult(body: any): SpeechResult {
    const payload = body?.data?.payload || {};

    // Telnyx delivers spoken input on call.transcription and keypresses on
    // call.gather.ended. A trailing "#" is the terminating digit, not content.
    const transcriptionData = payload.transcription_data || {};

    // Telnyx streams interim results before the final one. Acting on an interim
    // transcript would spawn a task from half a sentence.
    if (transcriptionData.is_final === false) {
      return { transcript: null };
    }

    const spoken: string | null =
      transcriptionData.transcript ?? payload.speech?.transcript ?? null;

    if (spoken && spoken.trim()) {
      const confidence =
        typeof transcriptionData.confidence === "number"
          ? transcriptionData.confidence
          : payload.speech?.confidence;
      return { transcript: spoken.trim(), confidence };
    }

    const digits: string | null = payload.digits ?? null;
    const cleanedDigits = digits ? digits.replace(/#+$/, "") : "";

    return {
      transcript: cleanedDigits || null,
      confidence: payload.speech?.confidence,
    };
  }

  private parseTwilioSpeechResult(body: any): SpeechResult {
    // Twilio returns SpeechResult for <Gather input="speech">
    const transcript = body?.SpeechResult || body?.Digits || null;

    return {
      transcript,
      confidence: body?.Confidence ? parseFloat(body.Confidence) : undefined,
    };
  }

  /**
   * Parse call status webhook
   */
  parseStatusWebhook(provider: "telnyx" | "twilio", body: any): StatusResult {
    if (provider === "telnyx") {
      return this.parseTelnyxStatusWebhook(body);
    } else {
      return this.parseTwilioStatusWebhook(body);
    }
  }

  private parseTelnyxStatusWebhook(body: any): StatusResult {
    const eventType = body?.data?.event_type || "";

    const stateMap: Record<string, StatusResult["state"]> = {
      "call.initiated": "ringing",
      "call.answered": "answered",
      "call.hangup": "completed",
      "call.machine.detection.ended": "answered",
    };

    return {
      state: stateMap[eventType] || "completed",
    };
  }

  private parseTwilioStatusWebhook(body: any): StatusResult {
    const status = body?.CallStatus || "";

    const stateMap: Record<string, StatusResult["state"]> = {
      queued: "ringing",
      ringing: "ringing",
      "in-progress": "answered",
      completed: "completed",
      failed: "failed",
      busy: "busy",
      "no-answer": "no-answer",
    };

    return {
      state: stateMap[status] || "completed",
    };
  }

  /**
   * Generate TwiML for answering a call with a message and gathering input
   * Uses DTMF termination (press # when done) for better conversation flow
   */
  generateAnswerTwiML(message: string, gatherUrl: string): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="alice">${this.escapeXml(message)}</Say>
  <Gather input="speech dtmf" action="${this.escapeXml(gatherUrl)}" finishOnKey="#" speechTimeout="3" maxSpeechTime="60" language="en-US">
    <Say voice="alice">Press pound when you're finished speaking.</Say>
  </Gather>
</Response>`;
  }

  /**
   * Generate TwiML for gathering speech input
   * Uses DTMF termination (press # when done) for better conversation flow
   */
  generateGatherTwiML(message: string, callbackUrl: string): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="alice">${this.escapeXml(message)}</Say>
  <Gather input="speech dtmf" action="${this.escapeXml(callbackUrl)}" finishOnKey="#" speechTimeout="3" maxSpeechTime="60" language="en-US" />
</Response>`;
  }

  /**
   * Generate TwiML for waiting/holding
   */
  generateWaitTwiML(message: string, seconds: number): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="alice">${this.escapeXml(message)}</Say>
  <Pause length="${seconds}"/>
</Response>`;
  }

  /**
   * Generate TwiML for hanging up with a message
   */
  generateHangupTwiML(message: string): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="alice">${this.escapeXml(message)}</Say>
  <Hangup/>
</Response>`;
  }

  /**
   * Generate TwiML for holding/waiting with redirect
   * Used to keep call alive while Claude works
   */
  generateHoldTwiML(message: string, holdUrl: string, waitSeconds: number = 30): string {
    const sayPart = message
      ? `<Say voice="alice">${this.escapeXml(message)}</Say>\n  `
      : "";

    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${sayPart}<Pause length="${waitSeconds}"/>
  <Redirect>${this.escapeXml(holdUrl)}</Redirect>
</Response>`;
  }

  /**
   * Generate TwiML for speaking only (no gather)
   */
  generateSayTwiML(message: string): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="alice">${this.escapeXml(message)}</Say>
</Response>`;
  }

  /**
   * Generate generic TwiML with message and optional gather
   */
  private generateTwiML(message: string, gatherUrl?: string): string {
    if (gatherUrl) {
      return this.generateGatherTwiML(message, gatherUrl);
    }
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="alice">${this.escapeXml(message)}</Say>
</Response>`;
  }

  /**
   * Text to Speech using OpenAI
   */
  async textToSpeech(text: string): Promise<Buffer> {
    const response = await this.openai.audio.speech.create({
      model: "tts-1",
      voice: this.config.ttsVoice as any,
      input: text,
    });

    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  /**
   * Speech to Text using OpenAI Whisper
   */
  async speechToText(audioBuffer: Buffer): Promise<string> {
    // toFile handles the Buffer -> Uploadable conversion the SDK expects.
    const file = await toFile(audioBuffer, "audio.mp3", { type: "audio/mpeg" });

    const response = await this.openai.audio.transcriptions.create({
      model: "whisper-1",
      file,
      language: "en",
    });

    return response.text;
  }

  /**
   * Escape XML special characters
   */
  private escapeXml(text: string): string {
    return text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }
}
