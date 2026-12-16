# Changelog

## 0.3.0

### Added
- Remote MCP over Streamable HTTP: new bin `waffle-mcp-http` (stateless `POST /mcp`, `/healthz`, `/.well-known/oauth-protected-resource`). OAuth 2.1 resource server for hosted agents: accepts only `wf_oat_` access tokens (every API key is refused), validates them with `GET /v1/whoami` plus the `X-Waffle-MCP-Service` credential, caches the answer for at most 60 seconds, gates tools by the grant's scopes. Request body, time and rate limits, Host/Origin checks, security headers, token redaction in logs. See "Remote MCP" in the README.
- Payout results carry the `confirmation` object and the `awaiting_confirmation` status; the tool text tells the agent that a human must confirm in the dashboard.
- `createRemoteServer` export for embedding the tool surface behind your own authentication.

### Changed
- Requires `@getwaffle/sdk` 0.3.1 or later (payout confirmation). The stdio `waffle-mcp` entrypoint and its environment variables are unchanged.

## 0.2.0
- Invoice, plan, subscription and event tools.
