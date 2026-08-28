import { describe, it, expect, beforeEach } from "bun:test";
import { createHmac } from "crypto";
import { WebhookSecurity } from "../../src/webhook-security";
import { generateKeyPairSync, sign } from "crypto";

/**
 * Build an Ed25519 keypair shaped the way Telnyx publishes it: a raw 32-byte
 * public key in base64, and a signer producing a detached 64-byte signature.
 */
function makeTelnyxKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  // The raw key is the last 32 bytes of the SPKI DER encoding.
  const raw = spki.subarray(spki.length - 32);
  return {
    publicKeyBase64: raw.toString("base64"),
    sign: (message: string) =>
      sign(null, Buffer.from(message, "utf8"), privateKey).toString("base64"),
  };
}

describe("WebhookSecurity", () => {
  describe("Twilio verification", () => {
    const authToken = "test-auth-token-12345";

    it("rejects an unsigned request by default", () => {
      // Verification is ON whenever an auth token is present: these endpoints are
      // reachable from the public internet whenever a tunnel is running.
      const security = new WebhookSecurity({
        phoneProvider: "twilio",
        phoneAuthToken: authToken,
      });
      const result = security.verifyRequest({}, "Body=test", "https://example.com/webhook");
      expect(result).toBe(false);
    });

    it("allows an unsigned request only when explicitly opted out", () => {
      const security = new WebhookSecurity({
        phoneProvider: "twilio",
        phoneAuthToken: authToken,
        verifyWebhooks: false,
      });
      const result = security.verifyRequest({}, "Body=test", "https://example.com/webhook");
      expect(result).toBe(true);
    });

    it("rejects when no auth token is configured", () => {
      const security = new WebhookSecurity({
        phoneProvider: "twilio",
        phoneAuthToken: "",
        verifyWebhooks: true,
      });
      const result = security.verifyRequest(
        { "x-twilio-signature": "whatever" },
        "Body=test",
        "https://example.com/webhook"
      );
      expect(result).toBe(false);
    });

    it("validates correct HMAC-SHA1 signature when verification enabled", () => {
      // Temporarily enable verification
      const origEnv = process.env.BETTERCALLCLAUDE_VERIFY_WEBHOOKS;
      process.env.BETTERCALLCLAUDE_VERIFY_WEBHOOKS = "true";

      try {
        const security = new WebhookSecurity({
          phoneProvider: "twilio",
          phoneAuthToken: authToken,
        });

        const url = "https://example.com/webhook/twilio/inbound";
        const body = "CallSid=CA123&From=%2B1234567890&To=%2B0987654321&CallStatus=ringing";

        // Compute expected signature
        const params = new URLSearchParams(body);
        const sortedParams = Array.from(params.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => k + v)
          .join("");
        const data = url + sortedParams;
        const hmac = createHmac("sha1", authToken);
        hmac.update(data);
        const expectedSig = hmac.digest("base64");

        const result = security.verifyRequest(
          { "x-twilio-signature": expectedSig },
          body,
          url
        );
        expect(result).toBe(true);
      } finally {
        if (origEnv === undefined) {
          delete process.env.BETTERCALLCLAUDE_VERIFY_WEBHOOKS;
        } else {
          process.env.BETTERCALLCLAUDE_VERIFY_WEBHOOKS = origEnv;
        }
      }
    });

    it("rejects invalid signature when verification enabled", () => {
      const origEnv = process.env.BETTERCALLCLAUDE_VERIFY_WEBHOOKS;
      process.env.BETTERCALLCLAUDE_VERIFY_WEBHOOKS = "true";

      try {
        const security = new WebhookSecurity({
          phoneProvider: "twilio",
          phoneAuthToken: authToken,
        });

        const result = security.verifyRequest(
          { "x-twilio-signature": "invalidsignature==" },
          "Body=test",
          "https://example.com/webhook"
        );
        expect(result).toBe(false);
      } finally {
        if (origEnv === undefined) {
          delete process.env.BETTERCALLCLAUDE_VERIFY_WEBHOOKS;
        } else {
          process.env.BETTERCALLCLAUDE_VERIFY_WEBHOOKS = origEnv;
        }
      }
    });

    it("rejects missing signature when verification enabled", () => {
      const origEnv = process.env.BETTERCALLCLAUDE_VERIFY_WEBHOOKS;
      process.env.BETTERCALLCLAUDE_VERIFY_WEBHOOKS = "true";

      try {
        const security = new WebhookSecurity({
          phoneProvider: "twilio",
          phoneAuthToken: authToken,
        });

        const result = security.verifyRequest({}, "Body=test", "https://example.com/webhook");
        expect(result).toBe(false);
      } finally {
        if (origEnv === undefined) {
          delete process.env.BETTERCALLCLAUDE_VERIFY_WEBHOOKS;
        } else {
          process.env.BETTERCALLCLAUDE_VERIFY_WEBHOOKS = origEnv;
        }
      }
    });

    it("returns true when no auth token configured (dev mode)", () => {
      const origEnv = process.env.BETTERCALLCLAUDE_VERIFY_WEBHOOKS;
      process.env.BETTERCALLCLAUDE_VERIFY_WEBHOOKS = "true";

      try {
        const security = new WebhookSecurity({
          phoneProvider: "twilio",
          phoneAuthToken: "",
        });
        const result = security.verifyRequest({}, "Body=test", "https://example.com");
        expect(result).toBe(true);
      } finally {
        if (origEnv === undefined) {
          delete process.env.BETTERCALLCLAUDE_VERIFY_WEBHOOKS;
        } else {
          process.env.BETTERCALLCLAUDE_VERIFY_WEBHOOKS = origEnv;
        }
      }
    });
  });

  describe("Telnyx verification", () => {
    it("returns true when no public key configured (dev mode)", () => {
      const security = new WebhookSecurity({
        phoneProvider: "telnyx",
        phoneAuthToken: "test",
      });
      const result = security.verifyRequest({}, '{"data":{}}');
      expect(result).toBe(true);
    });

    it("rejects missing signature headers when key configured", () => {
      const security = new WebhookSecurity({
        phoneProvider: "telnyx",
        phoneAuthToken: "test",
        telnyxPublicKey: "some-public-key",
      });
      const result = security.verifyRequest({}, '{"data":{}}');
      expect(result).toBe(false);
    });

    it("rejects stale timestamp", () => {
      const security = new WebhookSecurity({
        phoneProvider: "telnyx",
        phoneAuthToken: "test",
        telnyxPublicKey: "some-public-key",
      });
      const staleTimestamp = String(Math.floor(Date.now() / 1000) - 600); // 10 minutes ago
      const result = security.verifyRequest(
        {
          "telnyx-signature-ed25519": "fakesig",
          "telnyx-timestamp": staleTimestamp,
        },
        '{"data":{}}'
      );
      expect(result).toBe(false);
    });

    it("accepts a genuine Ed25519 signature", () => {
      const { publicKeyBase64, sign } = makeTelnyxKeypair();
      const security = new WebhookSecurity({
        phoneProvider: "telnyx",
        phoneAuthToken: "test",
        telnyxPublicKey: publicKeyBase64,
      });

      const now = String(Math.floor(Date.now() / 1000));
      const payload = '{"data":{"event_type":"call.initiated"}}';

      const result = security.verifyRequest(
        {
          "telnyx-signature-ed25519": sign(`${now}|${payload}`),
          "telnyx-timestamp": now,
        },
        payload
      );
      expect(result).toBe(true);
    });

    it("rejects a forged signature", () => {
      const { publicKeyBase64 } = makeTelnyxKeypair();
      const security = new WebhookSecurity({
        phoneProvider: "telnyx",
        phoneAuthToken: "test",
        telnyxPublicKey: publicKeyBase64,
      });

      const now = String(Math.floor(Date.now() / 1000));
      const result = security.verifyRequest(
        {
          "telnyx-signature-ed25519": Buffer.alloc(64).toString("base64"),
          "telnyx-timestamp": now,
        },
        '{"data":{}}'
      );
      expect(result).toBe(false);
    });

    it("rejects a signature made over a different payload", () => {
      const { publicKeyBase64, sign } = makeTelnyxKeypair();
      const security = new WebhookSecurity({
        phoneProvider: "telnyx",
        phoneAuthToken: "test",
        telnyxPublicKey: publicKeyBase64,
      });

      const now = String(Math.floor(Date.now() / 1000));
      const result = security.verifyRequest(
        {
          "telnyx-signature-ed25519": sign(`${now}|{"data":{"event_type":"call.hangup"}}`),
          "telnyx-timestamp": now,
        },
        '{"data":{"event_type":"call.initiated"}}'
      );
      expect(result).toBe(false);
    });

    it("rejects when no public key is configured", () => {
      const security = new WebhookSecurity({
        phoneProvider: "telnyx",
        phoneAuthToken: "test",
        verifyWebhooks: true,
      });
      const now = String(Math.floor(Date.now() / 1000));
      const result = security.verifyRequest(
        { "telnyx-signature-ed25519": "sig", "telnyx-timestamp": now },
        "{}"
      );
      expect(result).toBe(false);
    });
  });

  describe("unknown provider", () => {
    it("does not blanket-allow an unrecognised provider", () => {
      const security = new WebhookSecurity({
        phoneProvider: "unknown" as any,
        phoneAuthToken: "test",
      });
      const result = security.verifyRequest({}, "body");
      expect(result).toBe(false);
    });
  });
});
