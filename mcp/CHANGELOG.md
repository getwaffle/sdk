# Changelog

## 0.4.0

### Added
- Payment link tools. Read (`charges:read`): `waffle_list_payment_links`, `waffle_get_payment_link`. Write (`charges:write`): `waffle_create_payment_link`, `waffle_update_payment_link`, `waffle_deactivate_payment_link`, `waffle_activate_payment_link`. A payment link is a reusable public payment page; each result carries its public URL.
  - Write tools need `confirm: true`, and are registered only when the write gates allow it (`WAFFLE_MCP_ENABLE_WRITES=1`, plus `WAFFLE_MCP_ALLOW_LIVE=1` for a live key) or, remotely, by the grant's scope alone. A read-only key or grant sees only the two read tools.
  - `waffle_create_payment_link` requires an `idempotencyKey`. The per-call and per-session amount caps apply to `amount` of a fixed link and to `maxAmount` of an open one; `waffle_update_payment_link` applies the per-call cap to `amount`, `minAmount` and `maxAmount`.
  - The mode (sandbox or live) comes from the API key or OAuth grant, never from an argument; the tool descriptions say so.

### Security
- `waffle_update_payment_link` counts an increase of `amount`/`maxAmount` over the highest value set for that link in the session against `WAFFLE_MCP_SESSION_MAX_AMOUNT` (seeded from a GET for links created elsewhere); lowering is free. It also refuses `minAmount` above `maxAmount`.
- `waffle_activate_payment_link` reads the link first and refuses one whose `amount` or `maxAmount` exceeds `WAFFLE_MCP_MAX_AMOUNT`.
- The update description states that `null` on `expiresAt`/`maxPayments` removes the limit.
- Ids made only of dots (`.`, `..`) are rejected by every tool's id argument; they would have collapsed in the request URL.

### Changed
- Requires `@getwaffle/sdk` 0.4.0 or later (payment links).

## 0.3.1

### Changed
- Every tool description now ends with the scope it uses ("Uses scope charges:write." / "Needs no scope."), from one map (`src/tool-scopes.ts`) that a test checks against the actual gating. A model no longer has to guess, for example, that invoices, plans and subscriptions fall under `charges:read` / `charges:write`.
- The missing-key message and the README point to the dashboard menu by its real name, Developer → Kredensial (was "Integrations -> API keys").
- Remote: the request log names common client probes (`/`, `/favicon.ico`, `/robots.txt`, OpenID and path-inserted discovery URLs) instead of `other`, so a client's discovery 404s can be told apart from scanners. Arbitrary paths are still logged as `other`.
- README: the quick-start config is read-only; it now says how to enable write tools and points hosted agents at the remote server.

## 0.3.0

### Added
- Remote MCP over Streamable HTTP: new bin `waffle-mcp-http` (stateless `POST /mcp`, `/healthz`, `/.well-known/oauth-protected-resource`). OAuth 2.1 resource server for hosted agents: accepts only `wf_oat_` access tokens (every API key is refused), validates them with `GET /v1/whoami` plus the `X-Waffle-MCP-Service` credential, caches the answer for at most 60 seconds, gates tools by the grant's scopes. Request body, time and rate limits, Host/Origin checks, security headers, token redaction in logs. See "Remote MCP" in the README.
- Payout results carry the `confirmation` object and the `awaiting_confirmation` status; the tool text tells the agent that a human must confirm in the dashboard.
- `createRemoteServer` export for embedding the tool surface behind your own authentication.

### Security
- Failed-authentication budget is checked before validating a token; service-wide and per-merchant caps on upstream validations (`503` + `Retry-After`).
- A `401` carrying code `mcp_service_unauthorized` (the API rejected the service credential) is answered `503`, logged as a configuration fault and never cached as an invalid token.
- Spend caps and idempotency memory follow the OAuth grant (`grant_id` from `/v1/whoami`), not the client name; a cached token is dropped as soon as the API answers `401` to a call made with it.
- Request logs carry merchant id, client name and client address (never a credential); tool settings are validated once at boot.

### Changed
- Requires `@getwaffle/sdk` 0.3.1 or later (payout confirmation). The stdio `waffle-mcp` entrypoint and its environment variables are unchanged.

## 0.2.0
- Invoice, plan, subscription and event tools.
