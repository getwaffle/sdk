import { createHash } from "node:crypto";
import { WaffleClient, type Scope, type WhoAmI } from "@getwaffle/sdk";
import { WriteGuard } from "../safety.js";
import { RateLimiter } from "./ratelimit.js";

/** Only OAuth access tokens are accepted. An API key must never be usable through this service. */
export const OAUTH_TOKEN_RE = /^wf_oat_[\x21-\x7e]{8,512}$/;

export const SERVICE_HEADER = "X-Waffle-MCP-Service";

/** Pulls the bearer value out of an Authorization header. `undefined` = no usable Bearer credential. */
export function bearerFrom(header: string | string[] | undefined): string | undefined {
  if (typeof header !== "string") return undefined;
  const m = /^Bearer +([^\s]+)$/i.exec(header);
  return m?.[1];
}

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export interface Principal {
  tokenHash: string;
  who: WhoAmI;
  clientName: string;
  /** Opaque id of the OAuth grant behind the token (from whoami), or "" from an API that predates it. */
  grantId: string;
  client: WaffleClient;
  guard: WriteGuard;
}

export type VerifyResult =
  | { ok: true; principal: Principal }
  | { ok: false; reason: "malformed" | "invalid" }
  | { ok: false; reason: "unavailable"; retryAfterSec?: number; misconfigured?: boolean };

/** The stable code the API puts on a 401 whose X-Waffle-MCP-Service header was present but wrong. */
export const MCP_SERVICE_UNAUTHORIZED = "mcp_service_unauthorized";

export interface VerifierOptions {
  apiBase: string;
  serviceToken: string;
  fetch?: typeof fetch;
  ttlMs: number;
  /** Negative results (the API said the token is bad) are cached this long, to blunt hammering with one junk token. */
  negativeTtlMs?: number;
  maxEntries: number;
  upstreamTimeoutMs: number;
  /** Cache misses (upstream whoami calls) allowed per minute for the whole service. */
  missesPerMinute?: number;
  /** Fresh validations allowed per minute for one merchant. */
  perMerchantPerMinute?: number;
  now?: () => number;
}

interface CacheEntry {
  expires: number;
  result: { ok: true; principal: Principal } | { ok: false; reason: "invalid" };
}

const MAX_WHOAMI_BYTES = 64 * 1024;
const MODES = new Set(["live", "sandbox"]);
const PRESETS = new Set(["read_only", "accept_payments", "full", "custom"]);
const SCOPES = new Set<string>(["charges:read", "charges:write", "payouts:read", "payouts:write", "balance:read", "events:read", "events:write"]);

/**
 * Validates `wf_oat_` tokens against the Waffle API (`GET /v1/whoami`, with the MCP service credential) and
 * hands out per-token API clients. Results are cached by SHA-256 of the token (bounded, short TTL), concurrent
 * checks of one token share a single upstream call, and a token's raw value is never stored as a key or logged.
 */
export class TokenVerifier {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<VerifyResult>>();
  private readonly guards = new Map<string, { guard: WriteGuard; last: number }>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly apiOrigin: string;
  private readonly missLimiter: RateLimiter;
  private readonly merchantLimiter: RateLimiter;

  constructor(private readonly o: VerifierOptions) {
    this.fetchImpl = o.fetch ?? fetch;
    this.now = o.now ?? Date.now;
    this.apiOrigin = new URL(o.apiBase).origin;
    this.missLimiter = new RateLimiter(o.missesPerMinute ?? 300, 60_000, 4, this.now);
    this.merchantLimiter = new RateLimiter(o.perMerchantPerMinute ?? 60, 60_000, 50_000, this.now);
  }

  /** Test/ops visibility only. */
  get cacheSize(): number {
    return this.cache.size;
  }

  async verify(token: string): Promise<VerifyResult> {
    if (!OAUTH_TOKEN_RE.test(token)) return { ok: false, reason: "malformed" };
    const key = sha256Hex(token);
    const t = this.now();
    const hit = this.cache.get(key);
    if (hit && hit.expires > t) {
      // refresh LRU position
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit.result;
    }
    if (hit) this.cache.delete(key);
    const pending = this.inflight.get(key);
    if (pending) return pending;
    // A cache miss costs an upstream call: cap them for the whole service so a flood of well-formed
    // but unknown tokens cannot turn this service into a load generator against the API.
    const miss = this.missLimiter.hit("all");
    if (!miss.ok) return { ok: false, reason: "unavailable", retryAfterSec: miss.retryAfterSec };
    const p = this.check(token, key).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  /** Forget a token (e.g. after the API answered 401 on a tool call). */
  forget(tokenHash: string): void {
    this.cache.delete(tokenHash);
  }

  private async check(token: string, key: string): Promise<VerifyResult> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.o.apiBase}/v1/whoami`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, [SERVICE_HEADER]: this.o.serviceToken, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(this.o.upstreamTimeoutMs),
      });
    } catch {
      return { ok: false, reason: "unavailable" };
    }
    if (res.status === 401 || res.status === 403) {
      // A wrong service credential is OUR configuration fault, not this user's token: never cache it
      // as invalid_token, answer 503 so the client keeps its grant.
      if (await hasErrorCode(res, MCP_SERVICE_UNAUTHORIZED)) return { ok: false, reason: "unavailable", misconfigured: true };
      return this.remember(key, { ok: false, reason: "invalid" }, this.o.negativeTtlMs ?? Math.min(10_000, this.o.ttlMs));
    }
    if (res.status !== 200) {
      void res.body?.cancel().catch(() => {});
      return { ok: false, reason: "unavailable" };
    }
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(await readCapped(res, MAX_WHOAMI_BYTES)));
    } catch {
      return { ok: false, reason: "unavailable" };
    }
    const who = parseWhoami(body);
    // Defence in depth: the service only ever serves OAuth grants. Anything else (an API key the API happened
    // to accept) is refused even if its prefix was forged.
    if (!who) return this.remember(key, { ok: false, reason: "invalid" }, this.o.negativeTtlMs ?? Math.min(10_000, this.o.ttlMs));

    const m = this.merchantLimiter.hit(who.who.merchantId);
    if (!m.ok) return { ok: false, reason: "unavailable", retryAfterSec: m.retryAfterSec };

    const client = new WaffleClient({
      apiKey: token,
      baseUrl: this.o.apiBase,
      fetch: this.guardedFetch(key),
      timeoutMs: this.o.upstreamTimeoutMs,
    });
    const principal: Principal = {
      tokenHash: key,
      who: who.who,
      clientName: who.clientName,
      grantId: who.grantId,
      client,
      // Spend caps and idempotency memory follow the grant (across its tokens), never a display name.
      guard: this.guardFor(`${who.who.merchantId}:${who.who.mode}:${who.grantId !== "" ? `grant:${who.grantId}` : `client:${who.clientName}`}`),
    };
    return this.remember(key, { ok: true, principal }, this.o.ttlMs);
  }

  private remember<R extends CacheEntry["result"]>(key: string, result: R, ttlMs: number): R {
    if (ttlMs <= 0) return result;
    while (this.cache.size >= this.o.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    this.cache.set(key, { expires: this.now() + Math.min(ttlMs, 60_000), result });
    return result;
  }

  /** Idempotency/spend state shared by every token of one grant holder; bounded, idle entries dropped. */
  private guardFor(id: string): WriteGuard {
    const t = this.now();
    const cur = this.guards.get(id);
    if (cur) {
      cur.last = t;
      this.guards.delete(id);
      this.guards.set(id, cur);
      return cur.guard;
    }
    for (const [k, v] of this.guards) {
      if (this.guards.size < 5000 && t - v.last < 4 * 3600_000) break;
      this.guards.delete(k);
    }
    const guard = new WriteGuard();
    this.guards.set(id, { guard, last: t });
    return guard;
  }

  /** A fetch that can only talk to the configured API origin and always carries the service credential. */
  private guardedFetch(tokenHash: string): typeof fetch {
    const origin = this.apiOrigin;
    const serviceToken = this.o.serviceToken;
    const impl = this.fetchImpl;
    return ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url).origin !== origin) throw new Error("waffle-mcp-http: refusing a request to an unexpected origin");
      const headers = new Headers(init?.headers);
      headers.set(SERVICE_HEADER, serviceToken);
      return impl(input, { ...init, headers, redirect: "error" }).then((res) => {
        // The API no longer accepts this token (revoked, expired): stop serving it from the cache.
        if (res.status === 401) this.forget(tokenHash);
        return res;
      });
    }) as typeof fetch;
  }
}

async function readCapped(res: Response, limit: number): Promise<Uint8Array> {
  const declared = res.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > limit) {
    void res.body?.cancel().catch(() => {});
    throw new Error("too large");
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      void reader.cancel().catch(() => {});
      throw new Error("too large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/** Whether an error response body is `{"code": <code>}`. Reads at most 4 KiB and never throws. */
async function hasErrorCode(res: Response, code: string): Promise<boolean> {
  try {
    const text = new TextDecoder().decode(await readCapped(res, 4096));
    return (JSON.parse(text) as { code?: unknown }).code === code;
  } catch {
    return false;
  }
}

function parseWhoami(body: unknown): { who: WhoAmI; clientName: string; grantId: string } | undefined {
  if (!body || typeof body !== "object") return undefined;
  const b = body as Record<string, unknown>;
  if (b["auth"] !== "oauth") return undefined;
  const merchantId = b["merchant_id"];
  const mode = b["mode"];
  const preset = b["preset"];
  const scopes = b["scopes"];
  if (typeof merchantId !== "string" || merchantId === "" || typeof mode !== "string" || !MODES.has(mode)) return undefined;
  if (!Array.isArray(scopes) || scopes.some((s) => typeof s !== "string")) return undefined;
  const known = (scopes as string[]).filter((s) => SCOPES.has(s)) as Scope[];
  return {
    who: {
      merchantId,
      businessName: typeof b["business_name"] === "string" ? b["business_name"] : "",
      mode: mode as WhoAmI["mode"],
      preset: (typeof preset === "string" && PRESETS.has(preset) ? preset : "custom") as WhoAmI["preset"],
      scopes: known,
    },
    clientName: typeof b["client_name"] === "string" ? b["client_name"].slice(0, 100) : "",
    grantId: typeof b["grant_id"] === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(b["grant_id"]) ? b["grant_id"] : "",
  };
}
