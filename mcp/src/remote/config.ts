import { validateBaseUrl } from "../safety.js";

type Env = Record<string, string | undefined>;

export const ALL_SCOPES = ["charges:read", "charges:write", "payouts:read", "payouts:write", "balance:read", "events:read", "events:write"] as const;

export interface RemoteConfig {
  port: number;
  host: string;
  /** Merchant API origin the service calls (`scheme://host[:port]`). */
  apiBase: string;
  /** Shared secret sent as `X-Waffle-MCP-Service`. Never logged. */
  serviceToken: string;
  /** Public origin of this service (the OAuth issuer): `scheme://host[:port]`. */
  publicBase: string;
  /** `<publicBase>/mcp`, the protected resource identifier. */
  resource: string;
  /** CIDRs (or bare IPs) of the reverse proxies whose `X-Forwarded-For` is trusted. */
  trustedProxies: string[];
  allowedHosts: string[];
  allowedOrigins: string[];
  scopesSupported: string[];
  maxBodyBytes: number;
  /** Whole-request deadline in ms. */
  requestTimeoutMs: number;
  /** Deadline for one call to the merchant API in ms. */
  upstreamTimeoutMs: number;
  /** Cache lifetime of a successful token validation in ms (hard maximum 60s). */
  authCacheTtlMs: number;
  authCacheMax: number;
  /** Cache misses (calls to the API's whoami) the whole service may make per minute. */
  whoamiMissesPerMinute: number;
  /** Fresh token validations one merchant may cause per minute. */
  whoamiPerMerchantPerMinute: number;
  perTokenPerMinute: number;
  perIpPerMinute: number;
  authFailPerIpPerMinute: number;
  maxConnections: number;
}

export const MIN_SERVICE_TOKEN_LENGTH = 32;

function int(env: Env, name: string, fallback: number, min: number, max: number): number {
  const v = env[name];
  if (v === undefined || v === "") return fallback;
  const n = /^\d{1,12}$/.test(v) ? Number(v) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`waffle-mcp-http: ${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function list(env: Env, name: string): string[] {
  return (env[name] ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x !== "");
}

/** Reads and validates the remote service's environment. Throws on anything unsafe (fail fast at startup). The error text never contains a secret. */
export function parseRemoteConfig(env: Env): RemoteConfig {
  const serviceToken = env["WAFFLE_MCP_SERVICE_TOKEN"] ?? "";
  if (serviceToken === "") {
    throw new Error("waffle-mcp-http: WAFFLE_MCP_SERVICE_TOKEN is required (the secret shared with the Waffle API; generate one with: openssl rand -hex 32)");
  }
  if (serviceToken.length < MIN_SERVICE_TOKEN_LENGTH) {
    throw new Error(`waffle-mcp-http: WAFFLE_MCP_SERVICE_TOKEN must be at least ${MIN_SERVICE_TOKEN_LENGTH} characters`);
  }
  if (!/^[\x21-\x7e]+$/.test(serviceToken)) {
    throw new Error("waffle-mcp-http: WAFFLE_MCP_SERVICE_TOKEN must be printable ASCII without spaces");
  }

  const apiBase = validateBaseUrl(env["WAFFLE_API_BASE"] || "https://api.getwaffle.id");
  const publicBase = validateBaseUrl(env["MCP_PUBLIC_BASE_URL"] || "https://mcp.getwaffle.id");
  const publicHost = new URL(publicBase).host.toLowerCase();

  const trustedProxies = list(env, "MCP_TRUSTED_PROXY_CIDRS");
  const scopes = list(env, "MCP_SCOPES_SUPPORTED");
  for (const s of scopes) {
    if (!/^[a-z0-9_.:-]{1,64}$/.test(s)) throw new Error("waffle-mcp-http: MCP_SCOPES_SUPPORTED holds an invalid scope");
  }

  const authCacheTtlMs = int(env, "MCP_AUTH_CACHE_TTL_MS", 60_000, 0, 60_000);

  return {
    port: int(env, "PORT", 8787, 0, 65535),
    host: env["HOST"] || "0.0.0.0",
    apiBase,
    serviceToken,
    publicBase,
    resource: `${publicBase}/mcp`,
    trustedProxies,
    allowedHosts: [publicHost, ...list(env, "MCP_ALLOWED_HOSTS").map((h) => h.toLowerCase())],
    allowedOrigins: list(env, "MCP_ALLOWED_ORIGINS").map((o) => o.toLowerCase()),
    scopesSupported: scopes.length > 0 ? scopes : [...ALL_SCOPES],
    maxBodyBytes: int(env, "MCP_MAX_BODY_BYTES", 1_048_576, 1024, 16_777_216),
    requestTimeoutMs: int(env, "MCP_REQUEST_TIMEOUT_MS", 60_000, 1000, 600_000),
    upstreamTimeoutMs: int(env, "MCP_UPSTREAM_TIMEOUT_MS", 15_000, 500, 120_000),
    authCacheTtlMs,
    authCacheMax: int(env, "MCP_AUTH_CACHE_MAX", 2000, 1, 100_000),
    whoamiMissesPerMinute: int(env, "MCP_WHOAMI_MISSES_PER_MIN", 300, 1, 1_000_000),
    whoamiPerMerchantPerMinute: int(env, "MCP_WHOAMI_PER_MERCHANT_PER_MIN", 60, 1, 1_000_000),
    perTokenPerMinute: int(env, "MCP_RATE_PER_TOKEN_PER_MIN", 120, 1, 100_000),
    perIpPerMinute: int(env, "MCP_RATE_PER_IP_PER_MIN", 600, 1, 1_000_000),
    authFailPerIpPerMinute: int(env, "MCP_RATE_AUTH_FAIL_PER_IP_PER_MIN", 30, 1, 100_000),
    maxConnections: int(env, "MCP_MAX_CONNECTIONS", 512, 1, 100_000),
  };
}
