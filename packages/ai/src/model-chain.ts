import { GeminiProvider, type UsageMeter } from "./gemini";
import type { GenerateRequest, Message, ModelProvider } from "./model";
import { OpenRouterProvider } from "./openrouter";

// Never-stop model access: Gemini first, OpenRouter behind it. A call goes to the first provider that answers; one
// that is down (key rejected, quota hit, server error, timeout) is skipped for a few minutes, so a dead provider
// costs one slow call, not one per message. If every provider fails the last error is thrown, as before.

/** Errors that mean "this provider is unavailable right now" (as opposed to a bad request). */
const OUTAGE = /HTTP (?:401|402|403|429|5\d\d)|TimeoutError|AbortError|fetch failed|network|ECONN|ENOTFOUND/i;

/** Which providers are down, shared by every chain in this process (a web request builds a new chain each time). */
const SHARED_DOWN = new Map<string, number>();

export class FallbackProvider implements ModelProvider {
  readonly name: string;

  constructor(
    private readonly chain: ModelProvider[],
    private readonly cooldownMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
    private readonly down: Map<string, number> = SHARED_DOWN,
    /** Answers when every real provider failed (no key needed), so the assistant degrades instead of erroring. */
    private readonly lastResort?: ModelProvider,
  ) {
    this.name = chain.map((p) => p.name).join("→");
  }

  async generate(req: GenerateRequest): Promise<Message> {
    const t = this.now();
    // Healthy providers first, in order; any in cooldown are still tried last rather than giving up.
    const order = [...this.chain.filter((p) => (this.down.get(p.name) ?? 0) <= t), ...this.chain.filter((p) => (this.down.get(p.name) ?? 0) > t)];
    let last: unknown;
    for (const p of order) {
      try {
        const reply = await p.generate(req);
        this.down.delete(p.name);
        return reply;
      } catch (err) {
        last = err;
        if (OUTAGE.test(err instanceof Error ? `${err.name} ${err.message}` : String(err))) this.down.set(p.name, this.now() + this.cooldownMs);
      }
    }
    if (this.lastResort) return this.lastResort.generate(req);
    throw last;
  }
}

export interface ModelEnvOptions {
  timeoutMs?: number;
  meter?: UsageMeter | null;
  fetch?: typeof fetch;
  /** Overrides GEMINI_MODEL (e.g. the draft model for deliverables). */
  geminiModel?: string;
}

/** Every key in the named settings (single key or comma/space-separated list), de-duplicated. */
const keysOf = (get: (n: string) => string | undefined, ...names: string[]) =>
  [...new Set(names.flatMap((n) => (get(n) ?? "").split(/[\s,;]+/)).filter(Boolean))];
const named = (p: ModelProvider, name: string): ModelProvider => ({ name, generate: (r) => p.generate(r) });

/** Keyless last resort: a plain apology, so a total outage of every key still gets a reply. */
export const OFFLINE_REPLY = "I can't reach my AI models right now (all providers are down or out of quota). Your message is saved; please try again in a few minutes.";
const offline: ModelProvider = { name: "offline", generate: async () => ({ role: "assistant", parts: [{ type: "text", text: OFFLINE_REPLY }] }) };

/**
 * The model for this environment: every Gemini key (GEMINI_API_KEY, GEMINI_API_KEY_SPARE, GEMINI_API_KEYS) first, then every
 * OpenRouter key (OPENROUTER_API_KEY, OPENROUTER_KEY, OPENROUTER_API_KEYS), then the offline reply. A dead key is skipped for
 * a few minutes. Null when no key is set. `get` reads one setting (process.env or Deno.env).
 */
export function modelFromEnv(get: (name: string) => string | undefined, o: ModelEnvOptions = {}): ModelProvider | null {
  const f = o.fetch ?? fetch;
  const timeout = o.timeoutMs ?? 60_000;
  const chain: ModelProvider[] = [];
  keysOf(get, "GEMINI_API_KEY", "GEMINI_API_KEY_SPARE", "GEMINI_API_KEYS").forEach((k, i) =>
    chain.push(named(new GeminiProvider(k, o.geminiModel ?? (get("GEMINI_MODEL") || "gemini-3.6-flash"), f, timeout, o.meter ?? null), i ? `gemini#${i + 1}` : "gemini")));
  keysOf(get, "OPENROUTER_API_KEY", "OPENROUTER_KEY", "OPENROUTER_API_KEYS").forEach((k, i) =>
    chain.push(named(new OpenRouterProvider(k, get("OPENROUTER_MODEL") || "google/gemini-2.5-flash", f, timeout, o.meter ?? null), i ? `openrouter#${i + 1}` : "openrouter")));
  return chain.length === 0 ? null : new FallbackProvider(chain, undefined, undefined, undefined, offline);
}
