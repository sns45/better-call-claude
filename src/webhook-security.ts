/**
 * Webhook Security
 * Verifies webhook signatures from phone providers.
 *
 * These endpoints are reachable from the public internet whenever a tunnel is
 * running, so verification is ON by default wherever we hold the key needed to
 * do it. BETTERCALLCLAUDE_VERIFY_WEBHOOKS=false is an explicit local-testing
 * opt-out, and it is the only way to turn verification off.
 */

import { createHmac, timingSafeEqual } from "crypto";
import { TelnyxWebhook } from "telnyx";

export interface WebhookSecurityConfig {
  phoneProvider: "telnyx" | "twilio";
  phoneAuthToken: string;
  telnyxPublicKey?: string;
  /** Defaults to true when the provider's verification key is present. */
  verifyWebhooks?: boolean;
}

/** How far a Telnyx webhook timestamp may drift before we reject it. */
const TELNYX_TOLERANCE_SECONDS = 300;

export class WebhookSecurity {
  private config: WebhookSecurityConfig;
  private telnyxVerifier: TelnyxWebhook | null = null;

  constructor(config: WebhookSecurityConfig) {
    this.config = config;

    if (config.phoneProvider === "telnyx" && config.telnyxPublicKey) {
      try {
        this.telnyxVerifier = new TelnyxWebhook(config.telnyxPublicKey);
      } catch (error) {
        console.error(
          "[WebhookSecurity] Invalid BETTERCALLCLAUDE_TELNYX_PUBLIC_KEY:",
          error instanceof Error ? error.message : error
        );
        this.telnyxVerifier = null;
      }
    }
  }

  /** Whether signature checking is active for the configured provider. */
  private get verificationEnabled(): boolean {
    if (this.config.verifyWebhooks === false) return false;
    if (this.config.verifyWebhooks === true) return true;
    // Default: verify whenever we can.
    return this.config.phoneProvider === "telnyx"
      ? !!this.config.telnyxPublicKey
      : !!this.config.phoneAuthToken;
  }

  /**
   * Verify an incoming webhook request
   * @param url - Full request URL (required for Twilio signature verification)
   */
  verifyRequest(
    headers: Record<string, string | string[] | undefined>,
    body: string,
    url?: string
  ): boolean {
    if (!this.verificationEnabled) {
      console.error(
        "[WebhookSecurity] Signature verification disabled: anyone who can reach this URL can drive your phone line"
      );
      return true;
    }

    try {
      if (this.config.phoneProvider === "telnyx") {
        return this.verifyTelnyxSignature(headers, body);
      }
      return this.verifyTwilioSignature(headers, body, url || "");
    } catch (error) {
      console.error("[WebhookSecurity] Verification error:", error);
      return false;
    }
  }

  /**
   * Verify Telnyx webhook signature (Ed25519).
   * See: https://developers.telnyx.com/docs/development/api-guide/validating-webhooks
   */
  private verifyTelnyxSignature(
    headers: Record<string, string | string[] | undefined>,
    body: string
  ): boolean {
    const signature = this.getHeader(headers, "telnyx-signature-ed25519");
    const timestamp = this.getHeader(headers, "telnyx-timestamp");

    if (!this.telnyxVerifier) {
      console.error("[WebhookSecurity] No usable Telnyx public key, rejecting webhook");
      return false;
    }

    if (!signature || !timestamp) {
      console.error("[WebhookSecurity] Missing Telnyx signature headers");
      return false;
    }

    // Reject replays before spending time on the signature itself.
    const webhookTime = parseInt(timestamp, 10);
    if (!Number.isFinite(webhookTime)) {
      console.error("[WebhookSecurity] Malformed Telnyx timestamp header");
      return false;
    }
    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - webhookTime) > TELNYX_TOLERANCE_SECONDS) {
      console.error("[WebhookSecurity] Telnyx webhook timestamp outside tolerance");
      return false;
    }

    try {
      // The SDK does the real Ed25519 check over `timestamp|payload`.
      this.telnyxVerifier.verify(body, {
        "telnyx-signature-ed25519": signature,
        "telnyx-timestamp": timestamp,
      });
      return true;
    } catch (error) {
      console.error(
        "[WebhookSecurity] Telnyx signature rejected:",
        error instanceof Error ? error.message : error
      );
      return false;
    }
  }

  /**
   * Verify Twilio webhook signature
   * See: https://www.twilio.com/docs/usage/webhooks/webhooks-security
   *
   * Twilio signature = Base64(HMAC-SHA1(URL + sorted params concatenated))
   */
  private verifyTwilioSignature(
    headers: Record<string, string | string[] | undefined>,
    body: string,
    url: string
  ): boolean {
    const signature = this.getHeader(headers, "x-twilio-signature");

    if (!this.config.phoneAuthToken) {
      console.error("[WebhookSecurity] No Twilio auth token, rejecting webhook");
      return false;
    }

    if (!url) {
      console.error("[WebhookSecurity] No URL available for Twilio verification, rejecting");
      return false;
    }

    if (!signature) {
      console.error("[WebhookSecurity] Missing Twilio signature header");
      return false;
    }

    try {
      // Twilio sends form-encoded data; params are sorted by key and concatenated.
      const params = new URLSearchParams(body);
      const sortedParams = Array.from(params.entries())
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => k + v)
        .join("");

      const hmac = createHmac("sha1", this.config.phoneAuthToken);
      hmac.update(url + sortedParams);
      const expectedSignature = hmac.digest("base64");

      const sigBuffer = Buffer.from(signature);
      const expectedBuffer = Buffer.from(expectedSignature);

      // timingSafeEqual throws on length mismatch, so compare lengths first.
      if (sigBuffer.length !== expectedBuffer.length) {
        console.error("[WebhookSecurity] Twilio signature length mismatch");
        return false;
      }

      const isValid = timingSafeEqual(sigBuffer, expectedBuffer);
      if (!isValid) {
        console.error("[WebhookSecurity] Twilio signature mismatch");
      }
      return isValid;
    } catch (error) {
      console.error("[WebhookSecurity] Twilio verification error:", error);
      return false;
    }
  }

  /**
   * Helper to get a header value (handles arrays and casing)
   */
  private getHeader(
    headers: Record<string, string | string[] | undefined>,
    name: string
  ): string | undefined {
    const lower = name.toLowerCase();
    const value =
      headers[name] ??
      headers[lower] ??
      headers[Object.keys(headers).find((key) => key.toLowerCase() === lower) ?? ""];
    return Array.isArray(value) ? value[0] : value;
  }
}
