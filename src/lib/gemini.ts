import { GoogleGenAI } from "@google/genai";

const DEFAULT_MODEL = "gemini-3.5-flash";
/** Models tried, in order, when the primary is unavailable. Overridable via env. */
const DEFAULT_FALLBACKS =
  "gemini-3-flash-preview,gemini-flash-latest,gemini-3.1-flash-lite,gemini-flash-lite-latest,gemini-2.0-flash";
/** Gemini status codes that mean "try another model": overloaded / transient / rate-limited. */
const RETRYABLE_CODES = new Set([429, 500, 503]);

export function getModel(): string {
  return process.env.GEMINI_MODEL || DEFAULT_MODEL;
}

/** Primary model first, then de-duplicated fallbacks (env `GEMINI_FALLBACK_MODELS`). */
export function modelChain(): string[] {
  const fallbacks = (process.env.GEMINI_FALLBACK_MODELS ?? DEFAULT_FALLBACKS)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([getModel(), ...fallbacks])];
}

let client: GoogleGenAI | null = null;

export function getClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not set — copy .env.example to .env.local and add your key");
  }
  client ??= new GoogleGenAI({ apiKey });
  return client;
}

/** Extract the numeric status code from an SDK error (often a JSON blob). */
function errorCode(err: unknown): number | undefined {
  const raw = err instanceof Error ? err.message : String(err);
  try {
    return (JSON.parse(raw) as { error?: { code?: number } }).error?.code;
  } catch {
    return undefined;
  }
}

/** True when the error is a model-availability/transient one worth retrying on another model. */
export function isRetryable(err: unknown): boolean {
  const code = errorCode(err);
  return code !== undefined && RETRYABLE_CODES.has(code);
}

/** Raised when a model attempt exceeds its time budget or the overall deadline runs out. */
export class GeminiTimeoutError extends Error {
  constructor() {
    super("Gemini timed out");
    this.name = "GeminiTimeoutError";
  }
}

/** Per-attempt cap: a hung model is abandoned and the next one in the chain is tried. */
export const ATTEMPT_TIMEOUT_MS = 18_000;
/** Overall budget for one request across all attempts (Vercel maxDuration is 60 s). */
export const TOTAL_DEADLINE_MS = 45_000;

/** Positive integer from env, else the default. Lets ops tune (or effectively disable) the caps. */
function envMs(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
/** Not worth starting another attempt with less than this left. */
const MIN_ATTEMPT_MS = 2_000;

/** Turn SDK errors (often raw JSON blobs) into a line fit for the UI. */
export function geminiErrorMessage(err: unknown): string {
  if (err instanceof GeminiTimeoutError) {
    return "Gemini is taking too long to respond, try again in a few seconds.";
  }
  const raw = err instanceof Error ? err.message : String(err);
  try {
    const parsed = JSON.parse(raw) as { error?: { code?: number; message?: string } };
    const code = parsed.error?.code;
    if (code === 503) return "Gemini is briefly overloaded — try again in a few seconds.";
    if (code === 429) return "Gemini rate limit reached — wait a moment and retry.";
    if (parsed.error?.message) return parsed.error.message;
  } catch {
    // not JSON — fall through
  }
  return raw;
}

/**
 * Run `attempt` against each model in the chain until one succeeds. Moves on to
 * the next model on an overload/transient error (503/500/429) or when an attempt
 * exceeds `attemptMs`; other errors fail fast. Stops with a GeminiTimeoutError
 * once `deadlineMs` is spent so a request never hangs. `attempt` receives an
 * AbortSignal that fires on the per-attempt timeout (pass it to the SDK as
 * `config.abortSignal`); the race below guarantees we move on even if it is ignored.
 * Defaults are 18 s per attempt and 45 s overall, overridable with env
 * `GEMINI_ATTEMPT_MS` and `GEMINI_DEADLINE_MS` (these also apply off Vercel).
 */
export async function withModelFallback<T>(
  attempt: (model: string, signal: AbortSignal) => Promise<T>,
  opts: { attemptMs?: number; deadlineMs?: number } = {},
): Promise<T> {
  const {
    attemptMs = envMs("GEMINI_ATTEMPT_MS", ATTEMPT_TIMEOUT_MS),
    deadlineMs = envMs("GEMINI_DEADLINE_MS", TOTAL_DEADLINE_MS),
  } = opts;
  const deadline = Date.now() + deadlineMs;
  let lastErr: unknown = new Error("No Gemini model configured");

  for (const model of modelChain()) {
    const remaining = deadline - Date.now();
    if (remaining < Math.min(MIN_ATTEMPT_MS, attemptMs)) {
      throw new GeminiTimeoutError();
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          reject(new GeminiTimeoutError());
          controller.abort();
        },
        Math.min(attemptMs, remaining),
      );
    });
    try {
      const pending = attempt(model, controller.signal);
      pending.catch(() => {}); // a late rejection after the timeout won the race is not unhandled
      return await Promise.race([pending, timeout]);
    } catch (err) {
      lastErr = err;
      // Only move to the next model on an overload/transient/timeout error; otherwise fail fast.
      if (err instanceof GeminiTimeoutError || isRetryable(err)) continue;
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  // Every model was tried and each returned a retryable error.
  throw lastErr;
}

/**
 * Ask Gemini for a JSON object matching `schema` (Gemini structured-output schema,
 * built with the `Type` enum from @google/genai). The model chain, per-attempt
 * timeout and structured-output contract live in one place (see withModelFallback).
 * The `client` param is injectable for tests; production uses the shared client.
 */
export async function generateJson<T>(
  opts: {
    system: string;
    prompt: string;
    schema: object;
  },
  client: GoogleGenAI = getClient(),
  limits?: { attemptMs?: number; deadlineMs?: number },
): Promise<T> {
  return withModelFallback(async (model, signal) => {
    const res = await client.models.generateContent({
      model,
      contents: opts.prompt,
      config: {
        abortSignal: signal,
        systemInstruction: opts.system,
        responseMimeType: "application/json",
        responseSchema: opts.schema,
      },
    });
    const text = res.text;
    if (!text) {
      throw new Error("Gemini returned an empty response");
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error("Gemini returned malformed JSON");
    }
  }, limits);
}
