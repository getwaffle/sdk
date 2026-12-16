import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server";
import { createRemoteServer } from "../server.js";
import { parseConfig, sanitizeText } from "../safety.js";
import { TokenVerifier, bearerFrom, type Principal } from "./auth.js";
import { buildProxyMatcher, clientIp } from "./clientip.js";
import type { RemoteConfig } from "./config.js";
import { RateLimiter } from "./ratelimit.js";
import { makeLogger, makeRedactor, type Logger } from "./redact.js";

export interface RemoteAppOptions {
  config: RemoteConfig;
  /** Injectable `fetch` for calls to the merchant API (tests). */
  fetch?: typeof fetch;
  /** Environment for the tool amount caps. Defaults to `process.env`. */
  toolEnv?: Record<string, string | undefined>;
  logger?: Logger;
  now?: () => number;
}

export interface RemoteApp {
  server: Server;
  verifier: TokenVerifier;
  close(): Promise<void>;
}

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
};

const PRM_PATHS = new Set(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]);

/** Builds the remote MCP service: an OAuth 2.1 resource server in front of one stateless MCP endpoint. */
export function createRemoteApp(opts: RemoteAppOptions): RemoteApp {
  const { config } = opts;
  const redact = makeRedactor([config.serviceToken]);
  const log = opts.logger ?? makeLogger(redact);
  const isTrusted = buildProxyMatcher(config.trustedProxies);
  const now = opts.now ?? Date.now;
  // Tool settings (amount caps, return-URL allowlist) are validated once, at boot: a bad value stops
  // the process here instead of failing every request later.
  const toolConfig = parseConfig(opts.toolEnv ?? process.env);
  const publicIsHttps = config.publicBase.startsWith("https:");
  const metadataUrl = `${config.publicBase}/.well-known/oauth-protected-resource`;

  const verifier = new TokenVerifier({
    apiBase: config.apiBase,
    serviceToken: config.serviceToken,
    ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
    ttlMs: config.authCacheTtlMs,
    maxEntries: config.authCacheMax,
    upstreamTimeoutMs: config.upstreamTimeoutMs,
    missesPerMinute: config.whoamiMissesPerMinute,
    perMerchantPerMinute: config.whoamiPerMerchantPerMinute,
    now,
  });
  const ipLimiter = new RateLimiter(config.perIpPerMinute, 60_000, 50_000, now);
  const authFailLimiter = new RateLimiter(config.authFailPerIpPerMinute, 60_000, 50_000, now);
  const tokenLimiter = new RateLimiter(config.perTokenPerMinute, 60_000, 50_000, now);

  const handler: McpHttpHandler = createMcpHandler(
    (ctx) => {
      const principal = ctx.authInfo?.extra?.["principal"] as Principal | undefined;
      if (!principal) throw new Error("unauthenticated");
      return createRemoteServer({
        client: principal.client,
        who: principal.who,
        writeGuard: principal.guard,
        config: toolConfig,
      });
    },
    {
      legacy: "stateless",
      maxRequestBodySize: config.maxBodyBytes,
      onerror: (err) => log.warn("mcp handler error", { error: err.message.slice(0, 300) }),
    },
  );

  function send(res: ServerResponse, status: number, body: string | undefined, headers: Record<string, string> = {}): void {
    if (res.headersSent) return;
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      ...(publicIsHttps ? { "Strict-Transport-Security": "max-age=63072000; includeSubDomains" } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json; charset=utf-8", "Content-Length": String(Buffer.byteLength(body)) } : {}),
      ...headers,
    });
    res.end(body);
  }
  const sendJson = (res: ServerResponse, status: number, obj: unknown, headers?: Record<string, string>): void =>
    send(res, status, JSON.stringify(obj), headers);

  function unauthorized(res: ServerResponse, hadToken: boolean, description?: string): void {
    const challenge = hadToken
      ? `Bearer resource_metadata="${metadataUrl}", error="invalid_token", error_description="${description ?? "The access token is invalid or expired"}"`
      : `Bearer resource_metadata="${metadataUrl}"`;
    sendJson(res, 401, { error: hadToken ? "invalid_token" : "unauthorized", error_description: description ?? "A valid OAuth access token is required" }, { "WWW-Authenticate": challenge });
  }

  async function readBody(req: IncomingMessage, limit: number): Promise<Buffer | "too_large"> {
    const declared = req.headers["content-length"];
    if (typeof declared === "string" && /^\d+$/.test(declared) && Number(declared) > limit) return "too_large";
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const b = chunk as Buffer;
      total += b.length;
      if (total > limit) return "too_large";
      chunks.push(b);
    }
    return Buffer.concat(chunks);
  }

  async function handle(req: IncomingMessage, res: ServerResponse, ctl: AbortController, lc: LogContext): Promise<number> {
    const method = req.method ?? "GET";
    let path: string;
    try {
      path = new URL(req.url ?? "/", "http://x").pathname;
    } catch {
      sendJson(res, 400, { error: "bad_request" });
      return 400;
    }
    const ip = clientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"], isTrusted);
    lc.ip = ip;

    // Host and Origin checks (DNS rebinding). Server-side MCP clients send no Origin.
    const hostHeader = req.headers.host;
    if (hostHeader !== undefined) {
      const hostname = hostHeader.toLowerCase().replace(/:\d+$/, "").replace(/^\[(.*)\]$/, "$1");
      const hostPort = hostHeader.toLowerCase();
      const loopback = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
      if (!loopback && !config.allowedHosts.includes(hostPort) && !config.allowedHosts.includes(hostname)) {
        sendJson(res, 421, { error: "misdirected_request" });
        return 421;
      }
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !config.allowedOrigins.includes(origin.toLowerCase())) {
      sendJson(res, 403, { error: "forbidden_origin" });
      return 403;
    }

    if (path === "/healthz" && (method === "GET" || method === "HEAD")) {
      send(res, 200, method === "GET" ? JSON.stringify({ status: "ok" }) : undefined, { "Content-Type": "application/json" });
      return 200;
    }

    if (PRM_PATHS.has(path)) {
      if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return 405;
      }
      const body = {
        resource: config.resource,
        authorization_servers: [config.publicBase],
        bearer_methods_supported: ["header"],
        scopes_supported: config.scopesSupported,
        resource_name: "Waffle",
      };
      sendJson(res, 200, body, { "Cache-Control": "public, max-age=3600" });
      return 200;
    }

    if (path !== "/mcp") {
      sendJson(res, 404, { error: "not_found" });
      return 404;
    }
    if (method !== "POST" && method !== "GET" && method !== "DELETE") {
      sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST, GET, DELETE" });
      return 405;
    }

    const rl = ipLimiter.hit(ip);
    if (!rl.ok) {
      sendJson(res, 429, { error: "rate_limited" }, { "Retry-After": String(rl.retryAfterSec) });
      return 429;
    }

    // Authentication happens before a single body byte is read. An address that already failed too
    // often is refused BEFORE any validation (and so before any upstream call).
    const blockedNow = authFailLimiter.blocked(ip);
    if (blockedNow.blocked) {
      sendJson(res, 429, { error: "rate_limited" }, { "Retry-After": String(blockedNow.retryAfterSec) });
      return 429;
    }
    const token = bearerFrom(req.headers.authorization);
    if (token === undefined) {
      const f = authFailLimiter.hit(ip);
      if (!f.ok) {
        sendJson(res, 429, { error: "rate_limited" }, { "Retry-After": String(f.retryAfterSec) });
        return 429;
      }
      unauthorized(res, req.headers.authorization !== undefined);
      return 401;
    }
    const v = await verifier.verify(token);
    if (!v.ok) {
      if (v.reason === "unavailable") {
        if (v.misconfigured) log.error("the Waffle API rejected the MCP service credential (WAFFLE_MCP_SERVICE_TOKEN is out of sync with the API)");
        sendJson(res, 503, { error: "temporarily_unavailable" }, { "Retry-After": String(v.retryAfterSec ?? 5) });
        return 503;
      }
      const f = authFailLimiter.hit(ip);
      if (!f.ok) {
        sendJson(res, 429, { error: "rate_limited" }, { "Retry-After": String(f.retryAfterSec) });
        return 429;
      }
      // API keys and every other non-OAuth credential end up here: refused, never forwarded.
      unauthorized(res, true);
      return 401;
    }
    const principal = v.principal;
    lc.merchant = principal.who.merchantId;
    lc.client = sanitizeText(principal.clientName, 100);
    const tl = tokenLimiter.hit(principal.tokenHash);
    if (!tl.ok) {
      sendJson(res, 429, { error: "rate_limited" }, { "Retry-After": String(tl.retryAfterSec) });
      return 429;
    }

    let bodyBuf: Buffer | undefined;
    if (method === "POST") {
      const b = await readBody(req, config.maxBodyBytes);
      if (b === "too_large") {
        res.once("finish", () => req.destroy());
        sendJson(res, 413, { error: "payload_too_large" }, { Connection: "close" });
        return 413;
      }
      bodyBuf = b;
    }

    // The MCP handler never sees the credentials: they are replaced by an opaque principal.
    const headers = new Headers();
    for (const [k, val] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (val === undefined || lk === "authorization" || lk === "cookie" || lk === "x-waffle-mcp-service" || lk === "x-forwarded-for") continue;
      headers.set(k, Array.isArray(val) ? val.join(", ") : val);
    }
    const parsed = new URL(req.url ?? "/mcp", "http://x");
    const webReq = new Request(`${config.publicBase}${parsed.pathname}${parsed.search}`, {
      method,
      headers,
      ...(bodyBuf !== undefined && bodyBuf.length > 0 ? { body: new Uint8Array(bodyBuf) } : {}),
      signal: ctl.signal,
    });
    const webRes = await handler.fetch(webReq, {
      authInfo: { token: "redacted", clientId: principal.clientName || "unknown", scopes: principal.who.scopes, extra: { principal } },
    });

    const outHeaders: Record<string, string> = {};
    for (const [k, val] of Object.entries(SECURITY_HEADERS)) outHeaders[k.toLowerCase()] = val;
    webRes.headers.forEach((val, k) => {
      outHeaders[k.toLowerCase()] = val;
    });
    outHeaders["cache-control"] = "no-store, no-transform";
    outHeaders["x-content-type-options"] = "nosniff";
    if (publicIsHttps) outHeaders["strict-transport-security"] = "max-age=63072000; includeSubDomains";
    for (const k of Object.keys(outHeaders)) if (k.startsWith("access-control-")) delete outHeaders[k];
    res.writeHead(webRes.status, outHeaders);
    if (!webRes.body) {
      res.end();
    } else {
      const stream = Readable.fromWeb(webRes.body as import("node:stream/web").ReadableStream<Uint8Array>);
      stream.on("error", () => res.destroy());
      // The client may already be gone: a "close" listener added now would never fire.
      if (res.closed) {
        stream.destroy();
      } else {
        res.on("close", () => stream.destroy());
        stream.pipe(res);
        await new Promise<void>((resolve) => res.on("close", resolve));
      }
    }
    return webRes.status;
  }

  const server = createHttpServer((req, res) => {
    const started = now();
    const ctl = new AbortController();
    const timer = setTimeout(() => {
      ctl.abort();
      send(res, 504, JSON.stringify({ error: "gateway_timeout" }));
      if (!res.writableEnded) res.end();
    }, config.requestTimeoutMs);
    timer.unref();
    res.on("close", () => {
      clearTimeout(timer);
      if (!res.writableFinished) ctl.abort();
    });
    const lc: LogContext = {};
    handle(req, res, ctl, lc)
      .then((status) => {
        // The orchestrator's health check fires every few seconds; do not drown the log in it.
        if (status === 200 && logPath(req.url) === "/healthz") return;
        log.info("request", { method: req.method, path: logPath(req.url), status, ms: now() - started, ...lc });
      })
      .catch((err: unknown) => {
        log.error("request failed", { method: req.method, path: logPath(req.url), ...lc, error: err instanceof Error ? err.message.slice(0, 300) : "unknown" });
        send(res, 500, JSON.stringify({ error: "internal_error" }));
        if (!res.writableEnded) res.end();
      });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = config.maxConnections;

  return {
    server,
    verifier,
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
        setTimeout(() => {
          server.closeAllConnections();
        }, 8_000).unref();
      });
      await handler.close();
    },
  };
}

/** Who made the request, filled in as it is learned. Never holds a credential. */
interface LogContext {
  ip?: string;
  merchant?: string;
  client?: string;
}

/**
 * Paths that are not served but are worth naming in the log: what OAuth/MCP clients and browsers probe on a new
 * host (discovery fallbacks, icons). Without them every such 404 reads "other" and cannot be told from a scanner.
 */
const PROBE_PATHS = new Set([
  "/",
  "/favicon.ico",
  "/robots.txt",
  "/.well-known/openid-configuration",
  "/.well-known/oauth-authorization-server/mcp",
  "/.well-known/openid-configuration/mcp",
  "/mcp/.well-known/openid-configuration",
]);

/** Only known paths are logged verbatim, so a scanner cannot fill the log with arbitrary text. */
export function logPath(url: string | undefined): string {
  const p = (url ?? "").split("?")[0] ?? "";
  return p === "/mcp" || p === "/healthz" || PRM_PATHS.has(p) || PROBE_PATHS.has(p) ? p : "other";
}
