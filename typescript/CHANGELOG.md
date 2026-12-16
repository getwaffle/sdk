# Changelog

## 0.4.0

### Security
- Every method that takes an id in the URL path (charges, payouts, receipts, invoices, payment links, plans, subscriptions, events) throws `WaffleValidationError` for an empty id or one made only of dots (`.`, `..`), which a URL parser would collapse into another route.

### Added
- Payment links: `createPaymentLink`, `getPaymentLink`, `listPaymentLinks`, `updatePaymentLink`, `activatePaymentLink`, `deactivatePaymentLink` (scopes `charges:read` / `charges:write`), with the `PaymentLink`, `CreatePaymentLinkParams`, `UpdatePaymentLinkParams` and `ListPaymentLinksParams` types. A payment link is a reusable public page (`link.url`) where each payer who pays makes one ordinary charge. Amounts are integer rupiah; `createPaymentLink` sends an `Idempotency-Key` (generated when omitted). The mode comes from the API key and cannot be sent. `updatePaymentLink` sends `PATCH`, and `null` clears `expiresAt`, `maxPayments` and `metadata`.

## 0.3.1

### Added
- `Payout.confirmation` and the `awaiting_confirmation` payout status: a live payout requested with an OAuth agent token waits for the account owner or an admin to confirm it in the dashboard (`PayoutConfirmation`: `required`, `expiresAt`, `url`, `message`). API-key payouts are unchanged and never carry it.

## 0.3.0

### Added
- Invoices: `createInvoice`, `getInvoice`, `listInvoices`, `cancelInvoice` (scopes `charges:read` / `charges:write`).
- Plans and subscriptions: `createPlan`, `getPlan`, `listPlans`, `archivePlan`, `createSubscription`, `getSubscription`, `listSubscriptions`, `pauseSubscription`, `resumeSubscription`, `cancelSubscription` (scopes `charges:read` / `charges:write`).
- Events: `listEvents`, `getEvent`, `redeliverEvent` (scopes `events:read` / `events:write`). `Scope` now includes `events:read` and `events:write`.
- Matching request/response types exported from the package root.

## Unreleased

### Security
- **BREAKING (behaviour):** `verifyWebhook` now defaults `allowLegacy` to `false`. A delivery carrying only the legacy `X-Waffle-Signature` header is rejected with `missing_signature`. Pass `{ allowLegacy: true }` to opt back in (this disables replay protection).
- Every request now has a timeout (`timeoutMs`, default 30000) and an optional `signal`. Timeouts throw `WaffleTimeoutError`; a timed-out POST has an unknown outcome, so retry with the same idempotency key.
- Every request uses `redirect: "error"`; redirects are never followed.
- `baseUrl` is validated: https only (http for localhost, 127.0.0.1, [::1]), no userinfo/query/fragment, and no path (normalised to `scheme://host[:port]`; behind a gateway path prefix use a custom `fetch`). Invalid values throw from the constructor.
- Response bodies are capped (8 MiB JSON/text, 16 MiB receipt PDFs); exceeding it throws `WaffleResponseTooLargeError`.
- Server error messages are truncated to 512 characters and control/format characters are replaced with spaces.
- The API key is held in a private field and redacted from `JSON.stringify` and `util.inspect`.
- `createCharge`, `createPayout` and `calculateFee` reject amounts that are not positive safe integers; caller-supplied idempotency keys must match `^[A-Za-z0-9._:-]{1,255}$` (`WaffleValidationError`).

- `verifyWebhook` throws `TypeError` (fail closed) unless `toleranceSeconds` is a finite number >= 0 and `now()` returns a finite number; previously `NaN` silently disabled the timestamp check.

### Added
- `createCharge` accepts `returnLabel` (text of the hosted checkout's return button, max 40 characters, only with `returnUrl`); `Charge` now carries the echoed `returnUrl` and `returnLabel` (omitted when not given). README: "Redirect after payment".
- Exports: `WaffleTimeoutError`, `WaffleResponseTooLargeError`, `WaffleValidationError`, `validateIdempotencyKey`, `normalizeBaseUrl`, `DEFAULT_TIMEOUT_MS`.
- README: warning against bundling secret keys in browser code; documentation of the options above.
