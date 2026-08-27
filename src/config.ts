/**
 * Configuration
 * Loads and validates app configuration from environment variables
 */

import { resolveStatePath, stateDir } from "./paths.js";

export interface AppConfig {
  phoneProvider: "telnyx" | "twilio";
  whatsappProvider?: "baileys";
  phoneAccountSid: string;
  phoneAuthToken: string;
  phoneNumber: string;
  whatsappNumber: string;
  userPhoneNumber: string;
  openaiApiKey: string;
  port: number;
  ttsVoice: string;
  telnyxVoice: string;
  transcriptTimeoutMs: number;
  sttSilenceDurationMs: number;
  telnyxPublicKey: string;
  /** Telnyx Call Control App id used as `connection_id` when dialling out. */
  telnyxConnectionId: string;
  /** Telnyx messaging profile id used for WhatsApp sends. */
  telnyxMessagingProfileId: string;
  /** Absolute path, never relative, so it can't land in the user's project. */
  baileysAuthDir: string;
  whatsappChatHistorySize: number;
  /** Per-user state directory holding auth, tokens and logs. */
  stateDir: string;
  /** Overrides the auto-detected public webhook URL (skips Tailscale entirely). */
  publicUrlOverride: string;
  /** Verify provider webhook signatures. Defaults to on when a key is available. */
  verifyWebhooks: boolean;
  /** Exit the daemon after this long with no activity. 0 disables (default). */
  daemonIdleTimeoutMs: number;
}

function envFlag(name: string): boolean | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  return raw === "true" || raw === "1" || raw === "yes";
}

function envInt(name: string, fallback: number): number {
  const parsed = parseInt(process.env[name] || "", 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(): AppConfig {
  const whatsappProvider = process.env.BETTERCALLCLAUDE_WHATSAPP_PROVIDER === "baileys" ? "baileys" as const : undefined;
  const phoneAccountSid = process.env.BETTERCALLCLAUDE_PHONE_ACCOUNT_SID || "";
  const phoneAuthToken = process.env.BETTERCALLCLAUDE_PHONE_AUTH_TOKEN || "";
  const telnyxPublicKey = process.env.BETTERCALLCLAUDE_TELNYX_PUBLIC_KEY || "";
  const phoneProvider = (process.env.BETTERCALLCLAUDE_PHONE_PROVIDER || "telnyx") as "telnyx" | "twilio";

  // Signature verification is on whenever we hold the key needed to do it.
  // BETTERCALLCLAUDE_VERIFY_WEBHOOKS=false is an explicit opt-out for local testing.
  const canVerify = phoneProvider === "telnyx" ? !!telnyxPublicKey : !!phoneAuthToken;

  return {
    phoneProvider,
    whatsappProvider,
    phoneAccountSid,
    phoneAuthToken,
    phoneNumber: process.env.BETTERCALLCLAUDE_PHONE_NUMBER || "",
    whatsappNumber: process.env.BETTERCALLCLAUDE_WHATSAPP_NUMBER || "",
    userPhoneNumber: process.env.BETTERCALLCLAUDE_USER_PHONE_NUMBER || "",
    openaiApiKey: process.env.BETTERCALLCLAUDE_OPENAI_API_KEY || "",
    port: envInt("BETTERCALLCLAUDE_PORT", 3333),
    ttsVoice: process.env.BETTERCALLCLAUDE_TTS_VOICE || "onyx",
    telnyxVoice: process.env.BETTERCALLCLAUDE_TELNYX_VOICE || "female",
    transcriptTimeoutMs: envInt("BETTERCALLCLAUDE_TRANSCRIPT_TIMEOUT_MS", 180000),
    sttSilenceDurationMs: envInt("BETTERCALLCLAUDE_STT_SILENCE_DURATION_MS", 800),
    telnyxPublicKey,
    telnyxConnectionId: process.env.BETTERCALLCLAUDE_TELNYX_CONNECTION_ID || phoneAccountSid,
    telnyxMessagingProfileId: process.env.BETTERCALLCLAUDE_TELNYX_MESSAGING_PROFILE_ID || phoneAccountSid,
    baileysAuthDir: resolveStatePath(process.env.BETTERCALLCLAUDE_BAILEYS_AUTH_DIR || "baileys-auth"),
    whatsappChatHistorySize: envInt("BETTERCALLCLAUDE_WHATSAPP_CHAT_HISTORY_SIZE", 50),
    stateDir: stateDir(),
    publicUrlOverride: (process.env.BETTERCALLCLAUDE_PUBLIC_URL || "").replace(/\/+$/, ""),
    verifyWebhooks: envFlag("BETTERCALLCLAUDE_VERIFY_WEBHOOKS") ?? canVerify,
    daemonIdleTimeoutMs: envInt("BETTERCALLCLAUDE_DAEMON_IDLE_TIMEOUT_MS", 0),
  };
}

/** True when WhatsApp runs over Baileys with no phone provider credentials at all. */
export function isBaileysOnly(config: AppConfig): boolean {
  return config.whatsappProvider === "baileys" &&
    !config.phoneAccountSid && !config.phoneAuthToken && !config.phoneNumber;
}

/** True when Voice/SMS via Twilio or Telnyx is fully configured. */
export function hasPhoneProvider(config: AppConfig): boolean {
  return !!config.phoneAccountSid && !!config.phoneAuthToken && !!config.phoneNumber;
}

export function validateConfig(config: AppConfig): void {
  if (isBaileysOnly(config)) {
    if (!config.userPhoneNumber) {
      throw new Error("Missing required environment variable: BETTERCALLCLAUDE_USER_PHONE_NUMBER");
    }
    return;
  }

  // Standard mode (Twilio/Telnyx) or hybrid mode
  const required: (keyof AppConfig)[] = [
    "phoneAccountSid",
    "phoneAuthToken",
    "phoneNumber",
    "userPhoneNumber",
    "openaiApiKey",
  ];

  for (const key of required) {
    if (!config[key]) {
      throw new Error(`Missing required environment variable: BETTERCALLCLAUDE_${key.replace(/([A-Z])/g, '_$1').toUpperCase()}`);
    }
  }
}
