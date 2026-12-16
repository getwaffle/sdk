# @getwaffle/sdk

TypeScript SDK for the Waffle merchant API. Works in Node (>=18),
browsers, and edge runtimes — it uses the global `fetch`, not a
Node-only HTTP client.

## Install

```bash
npm install @getwaffle/sdk
```

> **Warning: never put a secret key in browser code.** Keys starting with
> `wf_live_` or `wf_sandbox_` are server-side secrets. Do not bundle them into
> a web page, mobile app, or any client-side build (including `NEXT_PUBLIC_*`
> / `VITE_*` env vars). Anyone who loads the page can read them and move
> money from your account. Use this SDK from your backend only.

## Field naming

The Waffle wire format is snake_case JSON. This SDK exposes
**camelCase** fields on every request and response type and converts to
and from snake_case internally — you never write `gross_amount` or
`bank_account_id` yourself. All money amounts are integers in the
currency's minor unit; never treat an amount field as a float.

## Quick start

```ts
import { WaffleClient, generateIdempotencyKey } from "@getwaffle/sdk";

const client = new WaffleClient({
  apiKey: process.env.WAFFLE_API_KEY!,
  // Uses https://api.getwaffle.id (production) by default.
});
```

## Client options, timeouts and transport safety

```ts
const client = new WaffleClient({
  apiKey: process.env.WAFFLE_API_KEY!,
  baseUrl: "https://api.getwaffle.id", // optional
  timeoutMs: 30_000,                   // optional, default 30000
  signal: abortController.signal,      // optional, combined with the timeout
  fetch: customFetch,                  // optional
});
```

- **`timeoutMs`** (default 30000, must be a positive finite number) applies to
  every request, including `healthz()` and receipt downloads, and covers
  reading the body. On expiry a `WaffleTimeoutError` (a `WaffleError`,
  `status` 0) is thrown. **A POST that times out has an UNKNOWN outcome:** the
  server may already have created the charge or payout. Never assume it
  failed and never retry with a new key; retry with the **same** idempotency
  key (which returns the original resource if it was created), or look the
  resource up. Generate and persist the key yourself before the call if you
  need to do this after a crash.
- **`signal`** is an optional `AbortSignal`; aborting it rejects with the
  abort error (not a timeout error).
- **Redirects are never followed** (`redirect: "error"` on every request), so
  the `Authorization` header and POST bodies cannot be forwarded elsewhere by
  a redirect. A redirecting server surfaces as a thrown fetch error.
- **`baseUrl`** must be `https://`; plain `http://` is accepted only for
  `localhost`, `127.0.0.1` and `[::1]`. Userinfo, query strings, fragments,
  empty hosts and any path (other than `/`) are rejected; it is normalised
  to `scheme://host[:port]`. Behind a gateway path prefix, use a custom
  `fetch` that rewrites the URL instead. An invalid
  value throws from the constructor. A custom `fetch` is still supported.
- **Response size caps:** JSON/text bodies are limited to 8 MiB and receipt
  PDFs to 16 MiB (`Content-Length` is checked first, then enforced while
  streaming). Exceeding it throws `WaffleResponseTooLargeError`.
- **Local validation:** `amount` must be a positive safe integer
  (`createCharge`, `createPayout`, `calculateFee`), and a supplied
  idempotency key must be 1-255 characters of `[A-Za-z0-9._:-]`; otherwise a
  `WaffleValidationError` is thrown before any request is sent.
- **Secret hygiene:** the API key lives in a private field.
  `JSON.stringify(client)`, `console.log(client)` and `util.inspect` show only
  `sk_live_****` / `sk_test_****`. Server-provided error messages are
  truncated to 512 characters and control/format characters are replaced with
  spaces.

## Scopes and presets

API keys are scoped. A `*:write` scope does **not** imply the matching
`*:read` — a key with `charges:write` but not `charges:read` can create
charges but can't look them up.

| Scope | Grants |
| --- | --- |
| `charges:read` | `getCharge`, `listCharges`/`listChargesAutoPaging`, `getChargeReceipt`, `calculateFee`, `getInvoice`, `listInvoices`, `getPaymentLink`, `listPaymentLinks`, `getPlan`, `listPlans`, `getSubscription`, `listSubscriptions` |
| `charges:write` | `createCharge`, `createInvoice`, `cancelInvoice`, `createPaymentLink`, `updatePaymentLink`, `activatePaymentLink`, `deactivatePaymentLink`, `createPlan`, `archivePlan`, `createSubscription`, `pauseSubscription`, `resumeSubscription`, `cancelSubscription` |
| `payouts:read` | `getBankAccount`, `getPayout`, `listPayouts`/`listPayoutsAutoPaging`, `getPayoutReceipt` |
| `payouts:write` | `createPayout` |
| `balance:read` | `getBalance` |
| `events:read` | `listEvents`, `getEvent` |
| `events:write` | `redeliverEvent` |

`whoami()` and `listBanks()`/`healthz()` need no scope at all.

Keys are issued from one of four presets:

| Preset | Scopes |
| --- | --- |
| `read_only` | `charges:read`, `payouts:read`, `balance:read` |
| `accept_payments` | `charges:read`, `charges:write`, `balance:read` |
| `full` | every scope a key can hold |
| `custom` | any other combination |

Call `whoami()` once at startup to discover a key's `preset` and
`scopes` rather than hardcoding assumptions about what it can do —
useful for tools (an MCP server, an internal dashboard) built on top of
this SDK that should only offer operations the configured key actually
has:

```ts
const who = await client.whoami();
// who.merchantId, who.businessName, who.mode, who.preset, who.scopes
if (who.scopes.includes("payouts:write")) {
  // safe to offer payout creation
}
```

A `read_only`-preset key example — safe for a reporting job or a
read-only dashboard integration:

```ts
const readOnlyClient = new WaffleClient({ apiKey: process.env.WAFFLE_READ_ONLY_KEY! });

const { data: charges } = await readOnlyClient.listCharges({ status: "paid", limit: 50 });
const balance = await readOnlyClient.getBalance("IDR");
// readOnlyClient.createCharge(...) would throw WafflePermissionError — the key has no charges:write
```

KYC, bank-account registration, team/member management, and other
account settings are **dashboard-only by design** — there is intentionally
no SDK method for any of them; the merchant dashboard is the only place
to perform onboarding/KYC and manage the account.

## Errors

Every non-2xx response throws a `WaffleError` carrying the HTTP
`status` and the server's `error` message (there is no machine-readable
error code — status is the only signal). A 403 caused by a missing
scope is thrown as the more specific `WafflePermissionError` subclass
(`instanceof WaffleError` still matches), which carries the missing
`scope` parsed out of the message:

```ts
import { WaffleError, WafflePermissionError } from "@getwaffle/sdk";

try {
  await client.createCharge({ amount: 100000, currency: "IDR" });
} catch (err) {
  if (err instanceof WafflePermissionError) {
    console.error(`missing scope: ${err.scope}`);
  } else if (err instanceof WaffleError) {
    if (err.status === 401) {
      // bad/missing API key
    } else if (err.status === 404) {
      // resource doesn't exist / doesn't belong to this merchant
    } else if (err.status === 409) {
      // resource exists but isn't in a state that allows this (e.g. receipt not ready)
    } else if (err.status === 422) {
      // well-formed request rejected by business logic
      // (e.g. no fee rule configured, insufficient balance, unknown provider)
    } else if (err.status === 429) {
      // rate limited or fraud velocity limit hit on POST /v1/charges — retry with backoff
    }
    console.error(err.status, err.message);
  }
  throw err;
}
```

## Verifying webhooks

`verifyWebhook` authenticates a delivery and returns the typed event. It
uses only `crypto.subtle`, so it runs on Node, edge runtimes, Deno and
Bun. Pass the **raw** body (read it as text before any `JSON.parse`; a
re-serialised body will not verify):

```ts
import { verifyWebhook, WebhookVerificationError } from "@getwaffle/sdk";

// Express: use express.raw({ type: "application/json" }) on this route.
app.post("/webhooks/waffle", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const event = await verifyWebhook(req.body, req.headers, process.env.WAFFLE_WEBHOOK_SECRET!);
    // Dedupe on event.eventId (signed, inside the body), not event.deliveryId.
    if (event.event === "charge.paid") await fulfil(event.chargeId!, event.amount!, event.currency!);
    res.sendStatus(200);
  } catch (err) {
    if (err instanceof WebhookVerificationError) {
      // err.reason: missing_signature | malformed_header | timestamp_out_of_tolerance
      //           | signature_mismatch | invalid_json
      return res.sendStatus(400);
    }
    throw err;
  }
});

// Fetch-style runtimes (Workers, Next.js route handlers):
//   const event = await verifyWebhook(await request.text(), request.headers, secret);
```

`X-Waffle-Signature-V2` (`t=<unix>,v1=<hex>`, HMAC-SHA256 over
`"<t>.<body>"`) is verified in constant time with a 300 s tolerance in
both directions. The legacy `X-Waffle-Signature` header is accepted
**only when V2 is absent and you opt in with `{ allowLegacy: true }`**. It
is **rejected by default**: Waffle sends both headers on every delivery, so
if legacy were accepted an attacker could strip the V2 header and replay a
captured legacy-only request forever. Setting `allowLegacy: true` disables
replay protection; do not use it unless you must support a sender that
cannot produce V2. Other options:
`{ toleranceSeconds, now }` (`now` returns unix seconds). `toleranceSeconds` must be a finite number >= 0, otherwise a `TypeError` is thrown (fail closed). `event.raw`
holds the full decoded snake_case payload.

`event.deliveryId` comes from the **unsigned** `X-Waffle-Delivery` header,
so it can be altered in transit. The **signed** `event.eventId` (the
`event_id` field in the body) is the safer key for de-duplicating
deliveries. Respond 2xx only after the
event is durably recorded; anything else is retried with the same
delivery id.

## Idempotency keys

`createCharge` and `createPayout` take an optional `Idempotency-Key` as
their second argument. If omitted, the SDK generates one automatically.
Retrying the exact same key returns the original charge/payout instead
of creating a duplicate — pass one explicitly only if you need to
control retry semantics yourself (e.g. persisting the key before a
request so a retry after a crash reuses it). Use the exported
`generateIdempotencyKey()` helper (backed by `crypto.randomUUID()`) for
that case:

```ts
import { generateIdempotencyKey } from "@getwaffle/sdk";

const key = generateIdempotencyKey();
const charge = await client.createCharge({ amount: 100000, currency: "IDR" }, key);
```

## Methods

### `createCharge(params, idempotencyKey?)`

Scope: `charges:write`. `POST /v1/charges`. There is no `provider` field
— the server always auto-routes to the merchant's highest-priority
connected PSP. Which PSPs are connected is exclusively an admin-controlled
decision — a merchant never names or is told which PSP handled a charge.
If the merchant has zero connected PSPs this is a `422`.

```ts
const charge = await client.createCharge({
  amount: 100000,
  currency: "IDR",
  description: "Order #42",
  customerRef: "cust-42",
  returnUrl: "https://shop.example/return",
  returnLabel: "Back to Example Shop", // optional, max 40 chars, needs returnUrl
  expiresInMinutes: 60,
  checkoutChannelSelection: "merchant", // or "payer" to let the payer pick a channel
  metadata: { orderId: "42" },
});

// charge.id, charge.status ("pending" | "paid" | "failed" | "expired"),
// charge.checkoutUrl, charge.grossAmount, charge.feeAmount, charge.netAmount,
// charge.breakdown (null for an unpriced "payer"-selection charge), ...
```

#### Redirect after payment

Pass `returnUrl` (and optionally `returnLabel`, at most 40 characters, only allowed together with `returnUrl`; otherwise the API answers `400`) to send the payer back to your site from the hosted checkout (`/pay/{id}`). Once the charge is final (paid, failed or expired) the page shows a button to that URL, labelled with your label, else "Kembali ke {merchant name}". If the charge has no return URL, the merchant's dashboard default return URL is used.

- Waffle adds two query params to the link: `waffle_charge_id` (the charge id) and `waffle_status` (`paid`, `failed` or `expired`). Params with those names are replaced; your own params are kept.
- On **live** charges only, if the page watched the charge go from pending to final, the URL is `https` on your own domain (the same registrable domain as the website in your Waffle business profile, or as your dashboard default return URL) and the page is not embedded, it counts down 5 seconds and redirects automatically (the payer can cancel). Sandbox charges only show the button.
- The redirect can arrive **before** the `charge.paid` webhook. `waffle_status` is a hint for which page to show, **never proof of payment**: confirm via the webhook or by fetching the charge (`GET /v1/charges/{id}`) before fulfilling the order.

The charge echoes `returnUrl` and `returnLabel` (omitted when not given).

### `getCharge(id)`

Scope: `charges:read`. `GET /v1/charges/{id}`. Throws `WaffleError` with
status 404 if the charge doesn't exist. Adds `paidAt`, `expiresAt`, and
`settledAt` (each optional) on top of the `createCharge` response shape.

### `listCharges(params?)` / `listChargesAutoPaging(params?)`

Scope: `charges:read`. `GET /v1/charges`, cursor-paginated by
`startingAfter`/`hasMore`. `listCharges` returns one page
(`{ data, hasMore }`); `listChargesAutoPaging` is an async iterator that
pages through everything automatically:

```ts
const page = await client.listCharges({ status: "paid", limit: 50 });

for await (const charge of client.listChargesAutoPaging({ status: "paid" })) {
  // one charge at a time, across as many pages as needed
}
```

### `getChargeReceipt(id)`

Scope: `charges:read`. `GET /v1/charges/{id}/receipt.pdf`. Returns raw
PDF bytes as a `Uint8Array`. Throws `WaffleError` with status 409 if the
charge isn't `"paid"` yet.

```ts
const pdfBytes = await client.getChargeReceipt(charge.id);
```

### `calculateFee(params)`

Scope: `charges:read`. `POST /v1/fees/calculate`. Preview-only — no
charge, no ledger write, no provider call, no idempotency key needed.
There is no `provider` field: the quote resolves against the same
auto-routed PSP a real charge would use, so a previewed fee always
matches what a real charge would be billed.

```ts
const quote = await client.calculateFee({
  amount: 100000,
  currency: "IDR",
  channel: "virtual_account",
  vaBank: "BCA",
});
// quote.grossAmount, quote.feeAmount, quote.netAmount
```

### `getBankAccount()`

Scope: `payouts:read`. `GET /v1/bank-accounts`. Returns the merchant's
currently registered withdrawal account for their mode, with
`accountNumber` masked. Throws `WaffleError` with status 404 if none is
registered. **There is no SDK method to register a bank account** — that
is dashboard-only.

```ts
const account = await client.getBankAccount();
// account.id, account.bankCode, account.accountNumber (masked), account.accountHolderName
```

### `createPayout(params, idempotencyKey?)`

Scope: `payouts:write`. `POST /v1/payouts`. There is no `provider` field
— like `createCharge`, this auto-routes to the merchant's
highest-priority connected PSP. A `422` with message `"insufficient
available balance"` means the merchant's withdrawable balance can't
cover the payout.

```ts
const payout = await client.createPayout({
  bankAccountId: account.id,
  amount: 40000,
  currency: "IDR",
});
// payout.status ("pending" | "held" | "processing" | "completed" | "failed")
// payout.failureReason (present when status is "failed")
```

### `getPayout(id)`

Scope: `payouts:read`. `GET /v1/payouts/{id}`. Throws `WaffleError` with
status 404 if the payout doesn't exist. Adds `bankCode`, `accountNumber`,
`accountHolderName`, `createdAt`, `completedAt` (each optional) on top of
the `createPayout` response shape.

### `listPayouts(params?)` / `listPayoutsAutoPaging(params?)`

Scope: `payouts:read`. `GET /v1/payouts`, same cursor-pagination pattern
as `listCharges`/`listChargesAutoPaging`, filterable by `status`
(`pending | held | processing | completed | failed`).

### `getPayoutReceipt(id)`

Scope: `payouts:read`. `GET /v1/payouts/{id}/receipt.pdf`. Returns raw
PDF bytes as a `Uint8Array`. Throws `WaffleError` with status 409 if the
payout isn't `"completed"` yet.

### `getBalance(currency?)`

Scope: `balance:read`. `GET /v1/balance`. `currency` is optional and
defaults server-side to `IDR`. This is **withdrawable** balance —
settled paid charges minus non-failed payouts. A charge inside its
settlement hold window does not count yet even if its status is
`"paid"`.

```ts
const balance = await client.getBalance("IDR");
// balance.currency, balance.amount
```

### Invoices

Scopes: `charges:read` (get/list), `charges:write` (create/cancel). An invoice is
a deferred charge emailed to the customer; every amount is an integer in the
currency's minor unit (IDR: rupiah). Money fields are never floats.

```ts
const invoice = await client.createInvoice(
  {
    customerName: "Budi",
    customerEmail: "budi@example.com",
    currency: "IDR",
    dueAt: "2026-12-31T00:00:00Z",
    lineItems: [{ name: "Jasa desain", quantity: 2, unitAmount: 75000 }],
  },
  "invoice-order-42", // optional idempotency key; generated when omitted
);
// invoice.paymentUrl, invoice.status ("open" | "paid" | "expired" | "cancelled")

const detail = await client.getInvoice(invoice.id); // + detail.charges, detail.emails
const page = await client.listInvoices({ status: "open", limit: 20 }); // page.data, page.hasMore
await client.cancelInvoice(invoice.id); // 409 WaffleError if the invoice is not open
```

### Payment links

Scopes: `charges:read` (get/list), `charges:write` (create/update/activate/deactivate).
A payment link is a reusable public payment page: every payer who opens
`link.url` and pays makes one ordinary charge. Amounts are integers in the
currency's minor unit (IDR: rupiah). The mode (sandbox or live) comes from the
API key and cannot be sent.

```ts
// Fixed price: amount. Open price: minAmount + maxAmount, no amount.
const link = await client.createPaymentLink(
  { title: "Kopi susu", amountType: "fixed", amount: 25000, maxPayments: 100 },
  "link-kopi-susu", // optional idempotency key; generated when omitted
);
// link.url, link.status ("active" | "inactive" | "expired" | "completed"), link.paidCount

await client.getPaymentLink(link.id);
await client.listPaymentLinks({ status: "active", limit: 20 }); // .data, .hasMore
await client.updatePaymentLink(link.id, { title: "Kopi susu besar", maxPayments: null }); // null clears a limit
await client.deactivatePaymentLink(link.id); // the page stops accepting payments
await client.activatePaymentLink(link.id);
```

### Plans and subscriptions

Scopes: `charges:read` / `charges:write`. A subscription issues invoices on a
schedule. `createPlan` and `createSubscription` take an optional idempotency
key (generated when omitted), like `createCharge`.

```ts
const plan = await client.createPlan({ name: "Bulanan", amount: 50000, currency: "IDR", intervalUnit: "month" });
const sub = await client.createSubscription({ planId: plan.id, customerName: "Budi", customerEmail: "budi@example.com", startDate: "2026-12-01" });

await client.pauseSubscription(sub.id);
await client.resumeSubscription(sub.id);
await client.cancelSubscription(sub.id, { cancelOpenInvoices: true });

await client.getSubscription(sub.id); // + the invoices it issued
await client.listSubscriptions({ status: "active" });
await client.listPlans({ includeArchived: false }); // not cursor-paginated: { data }
await client.archivePlan(plan.id);
```

### Events

Scopes: `events:read` (list/get), `events:write` (redeliver). An event is a
webhook delivery Waffle queued for the merchant; its `id` is the
`X-Waffle-Delivery` id your receiver sees. A key only sees events of its own
mode.

```ts
const { data } = await client.listEvents({ status: "dead", type: "charge.paid" });
const evt = await client.getEvent(data[0]!.id); // evt.data (exact payload), evt.attempts
const res = await client.redeliverEvent(evt.id); // res.queued === false if it was already waiting
```

### `whoami()`

No scope required. `GET /v1/whoami`. See [Scopes and presets](#scopes-and-presets).

### `listBanks()`

No scope required (public, unauthenticated route). `GET /v1/banks`.
Active-only, ordered by `sortOrder`.

```ts
const banks = await client.listBanks();
// banks[0].code, banks[0].name, banks[0].logoUrl (omitted if unset), banks[0].sortOrder
```

### `healthz()`

No auth. `GET /healthz`. Resolves `true` when the server returns `200
"ok"`; throws `WaffleError` otherwise.

```ts
const healthy = await client.healthz();
```

## Custom `fetch`

Pass `fetch` in the constructor options to use a custom implementation
(useful for testing or non-standard runtimes):

```ts
const client = new WaffleClient({
  apiKey: "wf_live_...",
  fetch: myFetchImplementation,
});
```
