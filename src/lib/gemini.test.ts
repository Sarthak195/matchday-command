import { afterEach, describe, expect, it, vi } from "vitest";
import type { GoogleGenAI } from "@google/genai";
import {
  GeminiTimeoutError,
  geminiErrorMessage,
  generateJson,
  isRetryable,
  modelChain,
  withModelFallback,
} from "./gemini";

afterEach(() => vi.unstubAllEnvs());

/** An SDK-style error whose message is the JSON blob Gemini returns. */
const gErr = (code: number) =>
  new Error(JSON.stringify({ error: { code, message: `err ${code}` } }));

/** Fake GoogleGenAI whose per-model outcome is scripted; records call order. */
function fakeClient(script: Record<string, { text?: string } | Error>) {
  const calls: string[] = [];
  const client = {
    models: {
      generateContent: async ({ model }: { model: string }) => {
        calls.push(model);
        const outcome = script[model];
        if (outcome instanceof Error) throw outcome;
        return outcome ?? { text: "{}" };
      },
    },
  } as unknown as GoogleGenAI;
  return { client, calls };
}

const opts = { system: "s", prompt: "p", schema: {} };

describe("isRetryable", () => {
  it("treats 503/500/429 as retryable", () => {
    expect(isRetryable(gErr(503))).toBe(true);
    expect(isRetryable(gErr(500))).toBe(true);
    expect(isRetryable(gErr(429))).toBe(true);
  });

  it("treats client errors and non-JSON as non-retryable", () => {
    expect(isRetryable(gErr(400))).toBe(false);
    expect(isRetryable(gErr(404))).toBe(false);
    expect(isRetryable(new Error("network down"))).toBe(false);
  });
});

describe("modelChain", () => {
  it("puts the primary first, then de-duplicated fallbacks", () => {
    vi.stubEnv("GEMINI_MODEL", "primary");
    vi.stubEnv("GEMINI_FALLBACK_MODELS", "primary, alt , alt, other");
    expect(modelChain()).toEqual(["primary", "alt", "other"]);
  });
});

describe("generateJson fallback", () => {
  it("falls back to the next model when the primary is overloaded", async () => {
    vi.stubEnv("GEMINI_MODEL", "a");
    vi.stubEnv("GEMINI_FALLBACK_MODELS", "b");
    const { client, calls } = fakeClient({ a: gErr(503), b: { text: '{"ok":true}' } });
    const out = await generateJson<{ ok: boolean }>(opts, client);
    expect(out).toEqual({ ok: true });
    expect(calls).toEqual(["a", "b"]);
  });

  it("fails fast on a non-retryable error without trying fallbacks", async () => {
    vi.stubEnv("GEMINI_MODEL", "a");
    vi.stubEnv("GEMINI_FALLBACK_MODELS", "b");
    const { client, calls } = fakeClient({ a: gErr(400), b: { text: "{}" } });
    await expect(generateJson(opts, client)).rejects.toThrow();
    expect(calls).toEqual(["a"]); // fallback never attempted
  });

  it("throws when every model in the chain is overloaded", async () => {
    vi.stubEnv("GEMINI_MODEL", "a");
    vi.stubEnv("GEMINI_FALLBACK_MODELS", "b");
    const { client, calls } = fakeClient({ a: gErr(503), b: gErr(503) });
    await expect(generateJson(opts, client)).rejects.toThrow();
    expect(calls).toEqual(["a", "b"]);
  });

  it("succeeds on the primary without touching fallbacks", async () => {
    vi.stubEnv("GEMINI_MODEL", "a");
    vi.stubEnv("GEMINI_FALLBACK_MODELS", "b");
    const { client, calls } = fakeClient({ a: { text: '{"n":1}' } });
    expect(await generateJson(opts, client)).toEqual({ n: 1 });
    expect(calls).toEqual(["a"]);
  });
});

describe("withModelFallback timeouts", () => {
  afterEach(() => vi.useRealTimers());

  const hang = () => new Promise<never>(() => {});

  it("abandons a hung model after the per-attempt timeout and tries the next", async () => {
    vi.useFakeTimers();
    vi.stubEnv("GEMINI_MODEL", "a");
    vi.stubEnv("GEMINI_FALLBACK_MODELS", "b");
    const calls: string[] = [];
    const run = withModelFallback(
      async (model) => {
        calls.push(model);
        return model === "a" ? hang() : "ok";
      },
      { attemptMs: 1000, deadlineMs: 10_000 },
    );
    await vi.advanceTimersByTimeAsync(1000);
    await expect(run).resolves.toBe("ok");
    expect(calls).toEqual(["a", "b"]);
  });

  it("gives up with a timeout error once the overall deadline is spent", async () => {
    vi.useFakeTimers();
    vi.stubEnv("GEMINI_MODEL", "a");
    vi.stubEnv("GEMINI_FALLBACK_MODELS", "b,c,d,e");
    const calls: string[] = [];
    const run = withModelFallback(
      async (model) => {
        calls.push(model);
        return hang();
      },
      { attemptMs: 1000, deadlineMs: 2500 },
    );
    const assertion = expect(run).rejects.toBeInstanceOf(GeminiTimeoutError);
    await vi.advanceTimersByTimeAsync(5000);
    await assertion;
    expect(calls).toEqual(["a", "b"]); // t=0 and t=1000; at t=2000 only 500 ms remain, so no third attempt
    expect(geminiErrorMessage(new GeminiTimeoutError())).toMatch(/too long/);
  });

  it("aborts the signal handed to the attempt when it times out", async () => {
    vi.useFakeTimers();
    vi.stubEnv("GEMINI_MODEL", "a");
    vi.stubEnv("GEMINI_FALLBACK_MODELS", "");
    let seen: AbortSignal | undefined;
    const run = withModelFallback(
      async (_model, signal) => {
        seen = signal;
        return hang();
      },
      { attemptMs: 1000, deadlineMs: 10_000 },
    );
    const assertion = expect(run).rejects.toBeInstanceOf(GeminiTimeoutError);
    expect(seen?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
    expect(seen?.aborted).toBe(true);
  });

  it("does not advance to the next model on a non-retryable error", async () => {
    vi.stubEnv("GEMINI_MODEL", "a");
    vi.stubEnv("GEMINI_FALLBACK_MODELS", "b");
    const calls: string[] = [];
    await expect(
      withModelFallback(async (model) => {
        calls.push(model);
        throw gErr(400);
      }),
    ).rejects.toThrow();
    expect(calls).toEqual(["a"]);
  });

  it("generateJson times out with an injected hanging client and passes the signal", async () => {
    vi.useFakeTimers();
    vi.stubEnv("GEMINI_MODEL", "a");
    vi.stubEnv("GEMINI_FALLBACK_MODELS", "b");
    const signals: AbortSignal[] = [];
    const client = {
      models: {
        generateContent: ({ config }: { config: { abortSignal: AbortSignal } }) => {
          signals.push(config.abortSignal);
          return hang();
        },
      },
    } as unknown as GoogleGenAI;
    const run = generateJson(opts, client, { attemptMs: 1000, deadlineMs: 2500 });
    const assertion = expect(run).rejects.toBeInstanceOf(GeminiTimeoutError);
    await vi.advanceTimersByTimeAsync(5000);
    await assertion;
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it("reads limits from GEMINI_ATTEMPT_MS and GEMINI_DEADLINE_MS", async () => {
    vi.useFakeTimers();
    vi.stubEnv("GEMINI_MODEL", "a");
    vi.stubEnv("GEMINI_FALLBACK_MODELS", "b");
    vi.stubEnv("GEMINI_ATTEMPT_MS", "500");
    vi.stubEnv("GEMINI_DEADLINE_MS", "5000");
    const calls: string[] = [];
    const run = withModelFallback(async (model) => {
      calls.push(model);
      return model === "a" ? hang() : "ok";
    });
    await vi.advanceTimersByTimeAsync(500);
    await expect(run).resolves.toBe("ok");
    expect(calls).toEqual(["a", "b"]);
  });
});
