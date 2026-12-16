import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { parseRemoteConfig, type RemoteConfig } from "./config.js";
import { createRemoteApp, logPath, type RemoteApp } from "./http.js";
import { buildProxyMatcher, clientIp } from "./clientip.js";
import { makeLogger, makeRedactor } from "./redact.js";
import { RateLimiter } from "./ratelimit.js";

const SERVICE = "s".repeat(8) + "e".repeat(8) + "c".repeat(8) + "r".repeat(8) + "3t";
const TOK_FULL = "wf_oat_fullsandbox_aaaaaaaaaaaaaaaaaaaa";
const TOK_READ = "wf_oat_readonlysandbox_bbbbbbbbbbbbbbbb";
const TOK_LIVE = "wf_oat_fulllive_cccccccccccccccccccccc";
const TOK_REVOKED = "wf_oat_revoked_dddddddddddddddddddddd";
const TOK_FULL_SAMEGRANT = "wf_oat_fullsandbox_samegrant_aaaaaaaaa";
const TOK_FULL_OTHERGRANT = "wf_oat_fullsandbox_othergrant_aaaaaaaa";
const TOK_NOT_OAUTH = "wf_oat_acceptedasapikey_eeeeeeeeeeee";

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

const scopesAll = ["charges:read", "charges:write", "payouts:read", "payouts:write", "balance:read", "events:read", "events:write"];

function whoamiFor(token: string): { status: number; body: unknown } {
  switch (token) {
    case TOK_FULL:
      return { status: 200, body: { merchant_id: "m_1", business_name: "Toko Test", mode: "sandbox", preset: "full", scopes: scopesAll, auth: "oauth", client_name: "Claude", grant_id: "g_1" } };
    case TOK_FULL_SAMEGRANT:
      return { status: 200, body: { merchant_id: "m_1", business_name: "Toko Test", mode: "sandbox", preset: "full", scopes: scopesAll, auth: "oauth", client_name: "Claude", grant_id: "g_1" } };
    case TOK_FULL_OTHERGRANT:
      return { status: 200, body: { merchant_id: "m_1", business_name: "Toko Test", mode: "sandbox", preset: "full", scopes: scopesAll, auth: "oauth", client_name: "Claude", grant_id: "g_2" } };
    case TOK_READ:
      return { status: 200, body: { merchant_id: "m_2", business_name: "Toko Baca", mode: "sandbox", preset: "read_only", scopes: ["charges:read", "payouts:read", "balance:read"], auth: "oauth", client_name: "Claude" } };
    case TOK_LIVE:
      return { status: 200, body: { merchant_id: "m_3", business_name: "Toko Live", mode: "live", preset: "full", scopes: scopesAll, auth: "oauth", client_name: "Claude" } };
    case TOK_NOT_OAUTH:
      return { status: 200, body: { merchant_id: "m_4", business_name: "API key holder", mode: "live", preset: "full", scopes: scopesAll } };
    default:
      return { status: 401, body: { error: "invalid token" } };
  }
}

describe("remote MCP service", () => {
  let api: Server;
  let apiPort = 0;
  let seen: Seen[] = [];
  let apiDown = false;
  let serviceMismatch = false;
  let revokeAll = false;
  let apps: RemoteApp[] = [];
  let logs: string[] = [];

  beforeEach(async () => {
    seen = [];
    apiDown = false;
    serviceMismatch = false;
    revokeAll = false;
    logs = [];
    api = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const entry: Seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString() };
        seen.push(entry);
        const send = (status: number, body: unknown): void => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(body));
        };
        if (apiDown) return void res.destroy();
        if (serviceMismatch) return send(401, { error: "the MCP service credential was not accepted", code: "mcp_service_unauthorized" });
        if (revokeAll && req.url !== "/v1/whoami") return send(401, { error: "invalid api key" });
        const token = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1] ?? "";
        if (req.headers["x-waffle-mcp-service"] !== SERVICE) return send(401, { error: "missing service credential" });
        if (req.url === "/v1/whoami") {
          const w = whoamiFor(token);
          return send(w.status, w.body);
        }
        if (whoamiFor(token).status !== 200) return send(401, { error: "invalid token" });
        if (req.url?.startsWith("/v1/balance")) return send(200, { currency: "IDR", amount: 150000 });
        if (req.url === "/v1/payouts" && req.method === "POST") {
          return send(201, {
            id: "po_1",
            bank_account_id: "ba_1",
            mode: "live",
            status: "awaiting_confirmation",
            amount: 100000,
            currency: "IDR",
            confirmation: {
              required: true,
              expires_at: "2026-12-16T10:15:00Z",
              url: "https://getwaffle.id/funds/payouts/po_1/confirm",
              message: "This payout needs confirmation by the account owner or an admin in the Waffle dashboard.",
            },
          });
        }
        send(404, { error: "not found" });
      });
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    apiPort = (api.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const a of apps) await a.close().catch(() => {});
    apps = [];
    await new Promise<void>((r) => {
      api.close(() => r());
      api.closeAllConnections();
    });
  });

  function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
    return {
      WAFFLE_MCP_SERVICE_TOKEN: SERVICE,
      WAFFLE_API_BASE: `http://127.0.0.1:${apiPort}`,
      MCP_PUBLIC_BASE_URL: "https://mcp.example.test",
      PORT: "0",
      HOST: "127.0.0.1",
      ...extra,
    };
  }

  async function start(extra: Record<string, string> = {}, now?: () => number): Promise<{ app: RemoteApp; url: string; config: RemoteConfig }> {
    const config = parseRemoteConfig(baseEnv(extra));
    const sink = makeLogger(makeRedactor([SERVICE]), (l) => logs.push(l));
    const app = createRemoteApp({ config, logger: sink, ...(now ? { now } : {}) });
    apps.push(app);
    await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
    return { app, url: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`, config };
  }

  const MCP_HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  const initBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
  });

  async function connect(url: string, token: string): Promise<Client> {
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
    const client = new Client({ name: "test-harness", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(transport);
    return client;
  }

  const apiCallsFor = (path: string): Seen[] => seen.filter((s) => s.url.startsWith(path));

  describe("configuration", () => {
    it("refuses to start without a service token, or with a short one", () => {
      expect(() => parseRemoteConfig({})).toThrow(/WAFFLE_MCP_SERVICE_TOKEN is required/);
      expect(() => parseRemoteConfig({ WAFFLE_MCP_SERVICE_TOKEN: "x".repeat(31) })).toThrow(/at least 32/);
      expect(() => parseRemoteConfig({ WAFFLE_MCP_SERVICE_TOKEN: `${"x".repeat(31)} y` })).toThrow(/printable/);
      const c = parseRemoteConfig({ WAFFLE_MCP_SERVICE_TOKEN: "x".repeat(32) });
      expect(c.port).toBe(8787);
      expect(c.apiBase).toBe("https://api.getwaffle.id");
      expect(c.resource).toBe("https://mcp.getwaffle.id/mcp");
      expect(c.maxBodyBytes).toBe(1_048_576);
    });

    it("never puts the service token in a configuration error", () => {
      for (const env of [{ WAFFLE_MCP_SERVICE_TOKEN: SERVICE, WAFFLE_API_BASE: "http://evil.example" }, { WAFFLE_MCP_SERVICE_TOKEN: SERVICE, PORT: "nope" }]) {
        try {
          parseRemoteConfig(env);
          throw new Error("should have thrown");
        } catch (e) {
          expect(String((e as Error).message)).not.toContain(SERVICE);
        }
      }
    });

    it("refuses a non-https API base that is not loopback", () => {
      expect(() => parseRemoteConfig({ WAFFLE_MCP_SERVICE_TOKEN: SERVICE, WAFFLE_API_BASE: "http://api.getwaffle.id" })).toThrow(/https/);
    });
  });

  describe("protected resource metadata", () => {
    it("serves RFC 9728 metadata on both well-known paths from configuration, not from the Host header", async () => {
      const { url } = await start({ MCP_PUBLIC_BASE_URL: "https://mcp.example.test" });
      for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
        const res = await fetch(`${url}${p}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("application/json");
        expect(await res.json()).toEqual({
          resource: "https://mcp.example.test/mcp",
          authorization_servers: ["https://mcp.example.test"],
          bearer_methods_supported: ["header"],
          scopes_supported: scopesAll,
          resource_name: "Waffle",
        });
      }
    });

    it("scopes_supported comes from MCP_SCOPES_SUPPORTED when set", async () => {
      const { url } = await start({ MCP_SCOPES_SUPPORTED: "charges:read,balance:read" });
      const body = (await (await fetch(`${url}/.well-known/oauth-protected-resource`)).json()) as { scopes_supported: string[] };
      expect(body.scopes_supported).toEqual(["charges:read", "balance:read"]);
    });
  });

  describe("authentication", () => {
    it("401 with the resource_metadata challenge when no credential is sent", async () => {
      const { url } = await start();
      const res = await fetch(`${url}/mcp`, { method: "POST", headers: MCP_HEADERS, body: initBody });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe('Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource"');
      expect(seen).toHaveLength(0);
    });

    it("401 with error=invalid_token when a token was given but is bad", async () => {
      const { url } = await start();
      const res = await fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOK_REVOKED}` }, body: initBody });
      expect(res.status).toBe(401);
      const h = res.headers.get("www-authenticate") ?? "";
      expect(h).toMatch(/^Bearer resource_metadata="https:\/\/mcp\.example\.test\/\.well-known\/oauth-protected-resource", error="invalid_token"/);
      expect(h).not.toContain(TOK_REVOKED);
      expect(JSON.stringify(await res.json())).not.toContain(TOK_REVOKED);
    });

    it.each(["wf_live_abcdefghijklmnopqrstuvwxyz0123456789", "wf_sandbox_abcdefghijklmnopqrstuvwxyz0123456789", "wf_ort_abcdefghijklmnopqrstuvwxyz", "sk_test_123456789", "wf_oat_x"])(
      "refuses %s without ever contacting the API",
      async (tok) => {
        const { url } = await start();
        const res = await fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${tok}` }, body: initBody });
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
        expect(seen).toHaveLength(0);
      },
    );

    it("refuses a token the API validates but that is not an OAuth grant", async () => {
      const { url } = await start();
      const res = await fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOK_NOT_OAUTH}` }, body: initBody });
      expect(res.status).toBe(401);
    });

    it("non-Bearer schemes and query-string tokens are not credentials", async () => {
      const { url } = await start();
      const a = await fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Basic ${TOK_FULL}` }, body: initBody });
      expect(a.status).toBe(401);
      const b = await fetch(`${url}/mcp?access_token=${TOK_FULL}`, { method: "POST", headers: MCP_HEADERS, body: initBody });
      expect(b.status).toBe(401);
      expect(seen).toHaveLength(0);
    });

    it("answers 503 (not 401) when the API is unreachable, and does not cache the failure", async () => {
      const { url } = await start();
      apiDown = true;
      const res = await fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOK_FULL}` }, body: initBody });
      expect(res.status).toBe(503);
      apiDown = false;
      const ok = await fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOK_FULL}` }, body: initBody });
      expect(ok.status).toBe(200);
    });

    it("caches a validation for at most 60s, keyed by token hash, and revalidates afterwards", async () => {
      let t = 1_000_000;
      const { url, app } = await start({}, () => t);
      const call = (): Promise<Response> => fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOK_FULL}` }, body: initBody });
      expect((await call()).status).toBe(200);
      expect((await call()).status).toBe(200);
      expect(apiCallsFor("/v1/whoami")).toHaveLength(1);
      expect(app.verifier.cacheSize).toBe(1);
      t += 59_000;
      await call();
      expect(apiCallsFor("/v1/whoami")).toHaveLength(1);
      t += 2_000;
      await call();
      expect(apiCallsFor("/v1/whoami")).toHaveLength(2);
    });

    it("never lets the cache TTL exceed 60 seconds even if configured higher", () => {
      expect(() => parseRemoteConfig({ WAFFLE_MCP_SERVICE_TOKEN: SERVICE, MCP_AUTH_CACHE_TTL_MS: "600000" })).toThrow(/between/);
    });

    it("shares one upstream whoami between concurrent requests with the same token", async () => {
      const { url } = await start();
      await Promise.all(
        Array.from({ length: 6 }, () => fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOK_FULL}` }, body: initBody })),
      );
      expect(apiCallsFor("/v1/whoami")).toHaveLength(1);
    });

    it("a revoked token stops working as soon as the cache expires", async () => {
      let t = 5_000;
      const { url } = await start({}, () => t);
      const call = (): Promise<Response> => fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOK_REVOKED}` }, body: initBody });
      expect((await call()).status).toBe(401);
      expect((await call()).status).toBe(401);
      expect(apiCallsFor("/v1/whoami")).toHaveLength(1); // negative result is cached briefly
      t += 11_000;
      expect((await call()).status).toBe(401);
      expect(apiCallsFor("/v1/whoami")).toHaveLength(2);
    });
  });

  describe("abuse resistance", () => {
    const post = (url: string, tok: string): Promise<Response> =>
      fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${tok}` }, body: initBody });

    it("refuses an address that already failed too often BEFORE validating anything upstream", async () => {
      const { url } = await start({ MCP_RATE_AUTH_FAIL_PER_IP_PER_MIN: "2" });
      expect((await post(url, "wf_oat_unknown_1_aaaaaaaaaaaaaaaaaaaaaa")).status).toBe(401);
      expect((await post(url, "wf_oat_unknown_2_aaaaaaaaaaaaaaaaaaaaaa")).status).toBe(401);
      const before = apiCallsFor("/v1/whoami").length;
      const blocked = await post(url, "wf_oat_unknown_3_aaaaaaaaaaaaaaaaaaaaaa");
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get("retry-after")).not.toBeNull();
      // Even a perfectly good token from that address is refused without an upstream call.
      expect((await post(url, TOK_FULL)).status).toBe(429);
      expect(apiCallsFor("/v1/whoami")).toHaveLength(before);
    });

    it("caps the service-wide number of upstream validations (503 + Retry-After, nothing sent upstream)", async () => {
      const { url } = await start({ MCP_WHOAMI_MISSES_PER_MIN: "2" });
      expect((await post(url, TOK_FULL)).status).toBe(200);
      expect((await post(url, TOK_READ)).status).toBe(200);
      const over = await post(url, TOK_LIVE);
      expect(over.status).toBe(503);
      expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(apiCallsFor("/v1/whoami")).toHaveLength(2);
      // A token already in the cache keeps working while the cap is exhausted.
      expect((await post(url, TOK_FULL)).status).toBe(200);
    });

    it("caps fresh validations per merchant", async () => {
      const { url } = await start({ MCP_WHOAMI_PER_MERCHANT_PER_MIN: "2" });
      expect((await post(url, TOK_FULL)).status).toBe(200);
      expect((await post(url, TOK_FULL_SAMEGRANT)).status).toBe(200);
      expect((await post(url, TOK_FULL_OTHERGRANT)).status).toBe(503);
      expect((await post(url, TOK_READ)).status).toBe(200); // another merchant is unaffected
    });

    it("a rejected service credential is a 503, never cached as invalid_token", async () => {
      const { url } = await start();
      serviceMismatch = true;
      const bad = await post(url, TOK_FULL);
      expect(bad.status).toBe(503);
      expect(bad.headers.get("www-authenticate")).toBeNull();
      expect(logs.join("\n")).toContain("MCP service credential");
      serviceMismatch = false;
      expect((await post(url, TOK_FULL)).status).toBe(200);
    });

    it("keys spend caps on the grant, not on the client name", async () => {
      const { app } = await start();
      const ok = async (t: string) => {
        const r = await app.verifier.verify(t);
        if (!r.ok) throw new Error("verify failed");
        return r.principal;
      };
      const a = await ok(TOK_FULL);
      const sameGrant = await ok(TOK_FULL_SAMEGRANT);
      const otherGrant = await ok(TOK_FULL_OTHERGRANT);
      expect(a.grantId).toBe("g_1");
      expect(sameGrant.guard).toBe(a.guard);
      expect(otherGrant.guard).not.toBe(a.guard); // same merchant, same client name, other grant
    });

    it("drops a cached token once the API answers 401 to a call made with it", async () => {
      const { url, app } = await start();
      const client = await connect(url, TOK_FULL);
      expect(app.verifier.cacheSize).toBe(1);
      revokeAll = true;
      const out = await client.callTool({ name: "waffle_get_balance", arguments: {} });
      expect(out.isError).toBe(true);
      await client.close();
      expect(app.verifier.cacheSize).toBe(0);
    });

    it("keeps the query string and validates tool settings once, at boot", async () => {
      const { url, config } = await start();
      const res = await fetch(`${url}/mcp?x=1`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOK_FULL}` }, body: initBody });
      expect(res.status).toBe(200);
      expect(() => createRemoteApp({ config, toolEnv: { WAFFLE_MCP_MAX_AMOUNT: "not-a-number" } })).toThrow(/WAFFLE_MCP_MAX_AMOUNT/);
    });

    it("logs the merchant, client name and client address of a request, never a credential", async () => {
      const { url } = await start();
      await post(url, TOK_FULL);
      const line = logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l["path"] === "/mcp" && l["status"] === 200);
      expect(line).toMatchObject({ merchant: "m_1", client: "Claude", ip: "127.0.0.1" });
      expect(logs.join("\n")).not.toContain(TOK_FULL);
    });
  });

  describe("tools", () => {
    it("injects the caller's token and the service credential into every API call", async () => {
      const { url } = await start();
      const client = await connect(url, TOK_FULL);
      const out = await client.callTool({ name: "waffle_get_balance", arguments: {} });
      expect(out.isError).not.toBe(true);
      await client.close();
      const calls = seen.filter((s) => s.url.startsWith("/v1/"));
      expect(calls.length).toBeGreaterThanOrEqual(2);
      for (const c of calls) {
        expect(c.headers["authorization"]).toBe(`Bearer ${TOK_FULL}`);
        expect(c.headers["x-waffle-mcp-service"]).toBe(SERVICE);
      }
      expect(apiCallsFor("/v1/balance")).toHaveLength(1);
    });

    it("does not forward the caller's Authorization header anywhere but the API as a Bearer, nor leak it into results", async () => {
      const { url } = await start();
      const client = await connect(url, TOK_FULL);
      const out = await client.callTool({ name: "waffle_whoami", arguments: {} });
      expect(JSON.stringify(out)).not.toContain(TOK_FULL);
      expect(JSON.stringify(out)).not.toContain(SERVICE);
      await client.close();
    });

    it("gates tools by the scopes the API reports: a read-only grant gets no write tools", async () => {
      const { url } = await start();
      const ro = await connect(url, TOK_READ);
      const roTools = (await ro.listTools()).tools.map((t) => t.name);
      await ro.close();
      expect(roTools).toContain("waffle_get_balance");
      expect(roTools).toContain("waffle_list_charges");
      expect(roTools).not.toContain("waffle_create_charge");
      expect(roTools).not.toContain("waffle_create_payout");
      expect(roTools).not.toContain("waffle_create_invoice");
      expect(roTools).toContain("waffle_list_payment_links");
      expect(roTools).toContain("waffle_get_payment_link");
      for (const n of ["create", "update", "deactivate", "activate"]) expect(roTools).not.toContain(`waffle_${n}_payment_link`);

      const full = await connect(url, TOK_FULL);
      const fullTools = (await full.listTools()).tools.map((t) => t.name);
      await full.close();
      expect(fullTools).toContain("waffle_create_charge");
      expect(fullTools).toContain("waffle_create_payout");
      expect(fullTools).toContain("waffle_create_invoice");
      for (const n of ["create", "update", "deactivate", "activate"]) expect(fullTools).toContain(`waffle_${n}_payment_link`);
      expect(fullTools).toContain("waffle_redeliver_event");
    });

    it("offers writes by scope alone (no env flag) and still requires confirm: true", async () => {
      const { url } = await start();
      const client = await connect(url, TOK_LIVE);
      const refused = await client.callTool({
        name: "waffle_create_payout",
        arguments: { idempotencyKey: "payout-key-0001", bankAccountId: "ba_1", amount: 100000, currency: "IDR", confirm: false },
      });
      expect(refused.isError).toBe(true);
      expect(apiCallsFor("/v1/payouts")).toHaveLength(0);
      await client.close();
    });

    it("tells the agent that a live payout is awaiting a human, with the dashboard link", async () => {
      const { url } = await start();
      const client = await connect(url, TOK_LIVE);
      const out = await client.callTool({
        name: "waffle_create_payout",
        arguments: { idempotencyKey: "payout-key-0002", bankAccountId: "ba_1", amount: 100000, currency: "IDR", confirm: true },
      });
      await client.close();
      expect(out.isError).not.toBe(true);
      const text = (out.content as { type: string; text: string }[]).map((c) => c.text).join("\n");
      expect(text).toContain("awaiting_confirmation");
      expect(text).toContain("NOT SENT YET");
      expect(text).toContain("You cannot confirm it");
      expect(text).toContain("https://getwaffle.id/funds/payouts/po_1/confirm");
      expect(text).toContain("2026-12-16T10:15:00Z");
      const sc = out.structuredContent as { status: string; confirmation: { required: boolean; url: string } };
      expect(sc.status).toBe("awaiting_confirmation");
      expect(sc.confirmation.required).toBe(true);
      expect(sc.confirmation.url).toBe("https://getwaffle.id/funds/payouts/po_1/confirm");
      const sent = apiCallsFor("/v1/payouts")[0];
      expect(sent?.headers["idempotency-key"]).toBe("payout-key-0002");
    });

    it("the per-call amount cap applies to remote callers too", async () => {
      const { url } = await start();
      const client = await connect(url, TOK_LIVE);
      const out = await client.callTool({
        name: "waffle_create_payout",
        arguments: { idempotencyKey: "payout-key-0003", bankAccountId: "ba_1", amount: 5_000_001, currency: "IDR", confirm: true },
      });
      await client.close();
      expect(out.isError).toBe(true);
      expect(apiCallsFor("/v1/payouts")).toHaveLength(0);
    });
  });

  describe("hardening", () => {
    it("rejects an oversized body with 413 (declared and streamed) after authenticating", async () => {
      const { url } = await start({ MCP_MAX_BODY_BYTES: "4096" });
      const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { pad: "x".repeat(8000) } });
      const res = await fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOK_FULL}` }, body: big });
      expect(res.status).toBe(413);
    });

    it("rejects an oversized chunked body with 413", async () => {
      const { url } = await start({ MCP_MAX_BODY_BYTES: "4096" });
      const u = new URL(url);
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: u.hostname, port: u.port, method: "POST", path: "/mcp", headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOK_FULL}`, "Transfer-Encoding": "chunked" } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.write("x".repeat(3000));
        req.write("x".repeat(3000));
        req.end();
      });
      expect(status).toBe(413);
    });

    it("does not read the body of an unauthenticated request", async () => {
      const { url } = await start({ MCP_MAX_BODY_BYTES: "4096" });
      const res = await fetch(`${url}/mcp`, { method: "POST", headers: MCP_HEADERS, body: "x".repeat(100_000) });
      expect(res.status).toBe(401);
    });

    it("rate-limits per token with Retry-After", async () => {
      const { url } = await start({ MCP_RATE_PER_TOKEN_PER_MIN: "3" });
      const call = (tok: string): Promise<Response> => fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${tok}` }, body: initBody });
      for (let i = 0; i < 3; i++) expect((await call(TOK_FULL)).status).toBe(200);
      const limited = await call(TOK_FULL);
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
      expect((await call(TOK_READ)).status).toBe(200); // another token is unaffected
    });

    it("rate-limits per IP, and throttles repeated failed authentication harder", async () => {
      const { url } = await start({ MCP_RATE_AUTH_FAIL_PER_IP_PER_MIN: "3" });
      const call = (): Promise<Response> => fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: "Bearer wf_live_abcdefghijklmnopqrstuvwx" }, body: initBody });
      for (let i = 0; i < 3; i++) expect((await call()).status).toBe(401);
      expect((await call()).status).toBe(429);

      const { url: url2 } = await start({ MCP_RATE_PER_IP_PER_MIN: "2" });
      const ok = (): Promise<Response> => fetch(`${url2}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOK_FULL}` }, body: initBody });
      expect((await ok()).status).toBe(200);
      expect((await ok()).status).toBe(200);
      expect((await ok()).status).toBe(429);
    });

    it("sends security headers and no CORS headers", async () => {
      const { url } = await start();
      const res = await fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOK_FULL}` }, body: initBody });
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("strict-transport-security")).toContain("max-age=");
      expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(res.headers.get("cache-control")).toContain("no-store");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      const pre = await fetch(`${url}/mcp`, { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" } });
      expect(pre.status).toBe(403);
      expect(pre.headers.get("access-control-allow-origin")).toBeNull();
    });

    it("rejects a foreign Origin and a foreign Host (DNS rebinding)", async () => {
      const { url } = await start();
      const o = await fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Origin: "https://evil.example", Authorization: `Bearer ${TOK_FULL}` }, body: initBody });
      expect(o.status).toBe(403);
      const u = new URL(url);
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: u.hostname, port: u.port, method: "POST", path: "/mcp", headers: { ...MCP_HEADERS, Host: "evil.example", Authorization: `Bearer ${TOK_FULL}` } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end(initBody);
      });
      expect(status).toBe(421);
      expect(seen).toHaveLength(0);
    });

    it("exposes /healthz without authentication or API calls; unknown paths are 404", async () => {
      const { url } = await start();
      const h = await fetch(`${url}/healthz`);
      expect(h.status).toBe(200);
      expect(await h.json()).toEqual({ status: "ok" });
      expect((await fetch(`${url}/nope`)).status).toBe(404);
      expect((await fetch(`${url}/oauth/token`, { method: "POST" })).status).toBe(404);
      expect(seen).toHaveLength(0);
    });

    it("answers GET and DELETE on /mcp only after authentication (stateless: no sessions)", async () => {
      const { url } = await start();
      expect((await fetch(`${url}/mcp`)).status).toBe(401);
      expect((await fetch(`${url}/mcp`, { method: "DELETE" })).status).toBe(401);
      const g = await fetch(`${url}/mcp`, { headers: { Accept: "text/event-stream", Authorization: `Bearer ${TOK_FULL}` } });
      expect([405, 400, 406]).toContain(g.status);
    });

    it("drains and closes on shutdown", async () => {
      const { app, url } = await start();
      await app.close();
      await expect(fetch(`${url}/healthz`)).rejects.toThrow();
    });
  });

  describe("logging", () => {
    it("never writes a token, the service credential or a Bearer value to the log", async () => {
      const { url } = await start();
      await fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOK_REVOKED}` }, body: initBody });
      await fetch(`${url}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, Authorization: "Bearer wf_live_abcdefghijklmnopqrstuvwxyz0123" }, body: initBody });
      const client = await connect(url, TOK_FULL);
      await client.callTool({ name: "waffle_get_balance", arguments: {} });
      await client.close();
      expect(logs.length).toBeGreaterThan(0);
      const all = logs.join("\n");
      for (const secret of [SERVICE, TOK_FULL, TOK_REVOKED, "wf_live_abcdefghijklmnopqrstuvwxyz0123"]) expect(all).not.toContain(secret);
      expect(all).not.toMatch(/bearer\s+\S/i);
    });

    it("the redactor scrubs exact secrets, token shapes and Bearer values", () => {
      const r = makeRedactor([SERVICE]);
      const out = r(`oops ${SERVICE} Bearer abc.def wf_oat_ZZZZZZZZZZ wf_live_QQQQQQQQQQQQ wf_ort_RRRRRRRR`);
      expect(out).not.toContain(SERVICE);
      expect(out).not.toMatch(/abc\.def|ZZZZ|QQQQ|RRRR/);
    });

    it("logs only known paths verbatim", async () => {
      const { url } = await start();
      await fetch(`${url}/${"a".repeat(50)}?x=${TOK_FULL}`);
      const all = logs.join("\n");
      expect(all).not.toContain("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
      expect(all).not.toContain(TOK_FULL);
    });
  });
});

describe("client IP and proxy trust", () => {
  const trusted = buildProxyMatcher(["10.0.0.0/8", "fd00::/8"]);

  it("ignores X-Forwarded-For from an untrusted peer", () => {
    expect(clientIp("203.0.113.9", "1.2.3.4", trusted)).toBe("203.0.113.9");
  });
  it("walks the chain from the right and stops at the first untrusted address", () => {
    expect(clientIp("10.0.0.5", "6.6.6.6, 198.51.100.7, 10.0.0.2", trusted)).toBe("198.51.100.7");
  });
  it("a spoofed left-most entry does not win", () => {
    expect(clientIp("10.0.0.5", "1.1.1.1, 198.51.100.7", trusted)).toBe("198.51.100.7");
  });
  it("falls back to the peer when the chain holds garbage", () => {
    expect(clientIp("10.0.0.5", "not-an-ip", trusted)).toBe("10.0.0.5");
  });
  it("handles IPv4-mapped IPv6 peers", () => {
    expect(clientIp("::ffff:10.0.0.5", "198.51.100.7", trusted)).toBe("198.51.100.7");
    expect(clientIp("::ffff:203.0.113.9", "198.51.100.7", trusted)).toBe("203.0.113.9");
  });
  it("behind Cloudflare and traefik the chain is spoof, client, cf-edge: the client wins", () => {
    const withCf = buildProxyMatcher(["172.31.251.0/24", "173.245.48.0/20", "104.16.0.0/13", "2606:4700::/32"]);
    expect(clientIp("172.31.251.2", "6.6.6.6, 198.51.100.7, 104.16.5.9", withCf)).toBe("198.51.100.7");
    expect(clientIp("172.31.251.2", "6.6.6.6, 2001:db8::7, 2606:4700::1", withCf)).toBe("2001:db8::7");
    // Without the Cloudflare ranges the edge address would be mistaken for the client.
    expect(clientIp("172.31.251.2", "6.6.6.6, 198.51.100.7, 104.16.5.9", buildProxyMatcher(["172.31.251.0/24"]))).toBe("104.16.5.9");
  });
  it("trusts nothing when no proxies are configured", () => {
    expect(clientIp("10.0.0.5", "198.51.100.7", buildProxyMatcher([]))).toBe("10.0.0.5");
  });
  it("rejects malformed CIDRs", () => {
    expect(() => buildProxyMatcher(["10.0.0.0/99"])).toThrow();
    expect(() => buildProxyMatcher(["nonsense"])).toThrow();
  });
});

describe("RateLimiter", () => {
  it("stays bounded under key flooding", () => {
    let t = 0;
    const rl = new RateLimiter(5, 60_000, 100, () => t);
    for (let i = 0; i < 10_000; i++) rl.hit(`k${i}`);
    expect(rl.size).toBeLessThanOrEqual(100);
  });
  it("resets after the window", () => {
    let t = 0;
    const rl = new RateLimiter(1, 1000, 10, () => t);
    expect(rl.hit("a").ok).toBe(true);
    expect(rl.hit("a").ok).toBe(false);
    t = 1001;
    expect(rl.hit("a").ok).toBe(true);
  });
});

describe("logPath", () => {
  it("names known paths and client probes, and hides everything else", () => {
    expect(logPath("/mcp")).toBe("/mcp");
    expect(logPath("/favicon.ico")).toBe("/favicon.ico");
    expect(logPath("/.well-known/openid-configuration?x=1")).toBe("/.well-known/openid-configuration");
    expect(logPath("/.well-known/oauth-authorization-server/mcp")).toBe("/.well-known/oauth-authorization-server/mcp");
    expect(logPath("/wp-login.php")).toBe("other");
    expect(logPath("/mcp/../../etc/passwd")).toBe("other");
    expect(logPath(undefined)).toBe("other");
  });
});
