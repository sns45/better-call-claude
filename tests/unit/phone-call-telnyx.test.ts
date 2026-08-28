import { describe, it, expect, beforeEach, mock } from "bun:test";

/**
 * Telnyx v5 is a ground-up rewrite of the v2 SDK. The previous code called
 * `new Telnyx(apiKeyString)`, `calls.create`, `calls.speak`,
 * `calls.gather_using_speak` and `calls.hangup` none of which exist any more,
 * and none of which even type-checked. These tests pin the current surface.
 */

// Keep the real webhook verifier: other suites (and src/webhook-security.ts)
// import it from this same module.
const actualTelnyx = await import("telnyx");

interface RecordedCall {
  method: string;
  callControlId?: string;
  body: any;
}

let recorded: RecordedCall[] = [];
let constructorOptions: any = null;
let dialResponse: any = { data: { call_control_id: "cc-123" } };
let failingMethods = new Set<string>();

function record(method: string, callControlId: string | undefined, body: any) {
  recorded.push({ method, callControlId, body });
  if (failingMethods.has(method)) {
    return Promise.reject(new Error(`${method} failed`));
  }
  return Promise.resolve({});
}

class MockTelnyx {
  calls: any;
  constructor(options: any) {
    constructorOptions = options;
    this.calls = {
      dial: (body: any) => {
        recorded.push({ method: "dial", body });
        return Promise.resolve(dialResponse);
      },
      actions: {
        answer: (id: string, body: any) => record("answer", id, body),
        speak: (id: string, body: any) => record("speak", id, body),
        gatherUsingSpeak: (id: string, body: any) => record("gatherUsingSpeak", id, body),
        startTranscription: (id: string, body: any) => record("startTranscription", id, body),
        hangup: (id: string, body: any) => record("hangup", id, body),
      },
    };
  }
}

mock.module("telnyx", () => ({
  default: MockTelnyx,
  Telnyx: MockTelnyx,
  TelnyxWebhook: actualTelnyx.TelnyxWebhook,
  TelnyxWebhookVerificationError: actualTelnyx.TelnyxWebhookVerificationError,
}));

const { PhoneCallManager, normalizeTelnyxLanguage } = await import("../../src/phone-call");

const baseConfig = {
  phoneProvider: "telnyx" as const,
  phoneAccountSid: "conn-fallback",
  phoneAuthToken: "KEY_secret",
  phoneNumber: "+15551234567",
  openaiApiKey: "sk-test",
  ttsVoice: "onyx",
  telnyxVoice: "female",
  sttSilenceDurationMs: 800,
};

function manager(overrides: Record<string, unknown> = {}) {
  return new PhoneCallManager({ ...baseConfig, ...overrides } as any);
}

describe("PhoneCallManager: Telnyx v5 SDK usage", () => {
  beforeEach(() => {
    recorded = [];
    constructorOptions = null;
    dialResponse = { data: { call_control_id: "cc-123" } };
    failingMethods = new Set();
  });

  describe("client construction", () => {
    it("passes an options object, not a bare API key string", () => {
      manager();
      expect(constructorOptions).toEqual({ apiKey: "KEY_secret" });
    });

    it("does not build a Telnyx client for the Twilio provider", () => {
      manager({ phoneProvider: "twilio" });
      expect(constructorOptions).toBeNull();
    });
  });

  describe("initiateCall", () => {
    it("uses calls.dial with the Call Control connection id", async () => {
      const m = manager({ telnyxConnectionId: "conn-explicit" });
      const id = await m.initiateCall("+15559876543", "hi there", "https://x/status", "https://x/gather");

      expect(id).toBe("cc-123");
      const dial = recorded.find((r) => r.method === "dial");
      expect(dial).toBeDefined();
      expect(dial!.body.connection_id).toBe("conn-explicit");
      expect(dial!.body.from).toBe("+15551234567");
      expect(dial!.body.to).toBe("+15559876543");
      expect(dial!.body.webhook_url).toBe("https://x/status");
    });

    it("falls back to the account SID as connection id", async () => {
      const m = manager();
      await m.initiateCall("+15559876543", "hi", "https://x/status", "https://x/gather");
      expect(recorded.find((r) => r.method === "dial")!.body.connection_id).toBe("conn-fallback");
    });

    it("throws a useful error when no connection id is configured", async () => {
      const m = manager({ phoneAccountSid: "", telnyxConnectionId: "" });
      await expect(
        m.initiateCall("+1555", "hi", "https://x/s", "https://x/g")
      ).rejects.toThrow("BETTERCALLCLAUDE_TELNYX_CONNECTION_ID");
    });

    it("queues the greeting instead of dropping it, since dial cannot speak", async () => {
      const m = manager();
      await m.initiateCall("+15559876543", "Hi, this is Claude", "https://x/s", "https://x/g");

      // The old code silently discarded the message here, so outbound Telnyx
      // calls connected in total silence.
      expect(m.hasPendingGreeting("cc-123")).toBe(true);

      await m.onCallAnswered("cc-123");
      const spoken = recorded.find((r) => r.method === "gatherUsingSpeak");
      expect(spoken!.body.payload).toBe("Hi, this is Claude");
      expect(m.hasPendingGreeting("cc-123")).toBe(false);
    });
  });

  describe("answerCall", () => {
    it("answers inbound Telnyx calls through calls.actions.answer", async () => {
      const m = manager();
      await m.answerCall("cc-in", "Hello!");
      const answer = recorded.find((r) => r.method === "answer");
      expect(answer!.callControlId).toBe("cc-in");
      expect(m.hasPendingGreeting("cc-in")).toBe(true);
    });

    it("is a no-op for Twilio, which answers by returning TwiML", async () => {
      const m = manager({ phoneProvider: "twilio" });
      await m.answerCall("CA123", "Hello!");
      expect(recorded).toHaveLength(0);
    });
  });

  describe("speakToCall", () => {
    it("uses speak (no gather) when not waiting for a reply", async () => {
      const m = manager();
      await m.speakToCall("cc-1", "just an update", false);

      const methods = recorded.map((r) => r.method);
      expect(methods).toContain("speak");
      expect(methods).not.toContain("gatherUsingSpeak");

      const speak = recorded.find((r) => r.method === "speak")!;
      expect(speak.callControlId).toBe("cc-1");
      expect(speak.body).toMatchObject({
        payload: "just an update",
        voice: "female",
        language: "en-US",
      });
    });

    it("gathers and starts transcription when waiting for a reply", async () => {
      const m = manager();
      await m.speakToCall("cc-1", "what stack?", true);

      const gather = recorded.find((r) => r.method === "gatherUsingSpeak")!;
      expect(gather.body.payload).toBe("what stack?");
      expect(gather.body.terminating_digit).toBe("#");
      expect(gather.body.timeout_millis).toBe(800);

      // Speech, not just keypresses, needs a transcription stream.
      expect(recorded.some((r) => r.method === "startTranscription")).toBe(true);
    });

    it("still completes when transcription is unavailable on the account", async () => {
      failingMethods = new Set(["startTranscription"]);
      const m = manager();
      await expect(m.speakToCall("cc-1", "hello?", true)).resolves.toBeUndefined();
    });

    it("normalises an unsupported language rather than sending it through", async () => {
      const m = manager({ telnyxLanguage: "klingon" });
      await m.speakToCall("cc-1", "hi", false);
      expect(recorded.find((r) => r.method === "speak")!.body.language).toBe("en-US");
    });

    it("passes a supported language through unchanged", async () => {
      const m = manager({ telnyxLanguage: "en-IN" });
      await m.speakToCall("cc-1", "hi", false);
      expect(recorded.find((r) => r.method === "speak")!.body.language).toBe("en-IN");
    });
  });

  describe("endCall", () => {
    it("hangs up via calls.actions.hangup with the id as first argument", async () => {
      const m = manager();
      await m.endCall("cc-9");
      const hangup = recorded.find((r) => r.method === "hangup")!;
      expect(hangup.callControlId).toBe("cc-9");
      expect(hangup.body).toEqual({});
    });

    it("drops any queued greeting so it cannot leak into a later call", async () => {
      const m = manager();
      await m.answerCall("cc-9", "Hello!");
      await m.endCall("cc-9");
      expect(m.hasPendingGreeting("cc-9")).toBe(false);
    });
  });

  describe("usesTwiml", () => {
    it("is false for Telnyx, whose webhooks ignore response bodies", () => {
      expect(manager().usesTwiml()).toBe(false);
      expect(manager({ phoneProvider: "twilio" }).usesTwiml()).toBe(true);
    });
  });

  describe("parseSpeechResult", () => {
    const m = () => manager();

    it("reads a final transcription payload", () => {
      const result = m().parseSpeechResult("telnyx", {
        data: {
          event_type: "call.transcription",
          payload: { transcription_data: { transcript: "build me an app", is_final: true, confidence: 0.9 } },
        },
      });
      expect(result.transcript).toBe("build me an app");
      expect(result.confidence).toBe(0.9);
    });

    it("ignores interim transcription results", () => {
      // Acting on an interim result would spawn a task from half a sentence.
      const result = m().parseSpeechResult("telnyx", {
        data: {
          event_type: "call.transcription",
          payload: { transcription_data: { transcript: "build me", is_final: false } },
        },
      });
      expect(result.transcript).toBeNull();
    });

    it("strips the terminating # from gathered digits", () => {
      const result = m().parseSpeechResult("telnyx", {
        data: { event_type: "call.gather.ended", payload: { digits: "1234#" } },
      });
      expect(result.transcript).toBe("1234");
    });

    it("returns null rather than an empty string when only # was pressed", () => {
      const result = m().parseSpeechResult("telnyx", {
        data: { event_type: "call.gather.ended", payload: { digits: "#" } },
      });
      expect(result.transcript).toBeNull();
    });
  });
});

describe("normalizeTelnyxLanguage", () => {
  it("accepts documented Telnyx language codes", () => {
    expect(normalizeTelnyxLanguage("hi-IN")).toBe("hi-IN");
    expect(normalizeTelnyxLanguage("en-GB")).toBe("en-GB");
  });

  it("falls back to en-US for anything else", () => {
    expect(normalizeTelnyxLanguage(undefined)).toBe("en-US");
    expect(normalizeTelnyxLanguage("")).toBe("en-US");
    expect(normalizeTelnyxLanguage("not-a-language")).toBe("en-US");
  });
});
