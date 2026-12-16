/** ISO 4217-ish currency code. Amounts are integers in the minor unit. */

export type Currency = "IDR" | (string & {});

export type ChargeStatus = "pending" | "paid" | "failed" | "expired";

/**
 * Payment channel selecting a specific in-app payment method instead of
 * the default redirect-based checkout flow. The server currently defines
 * exactly these two values.
 */
export type Channel = "qris" | "virtual_account";

export type PayoutStatus =
  | "pending"
  | "held"
  | "processing"
  | "completed"
  | "failed"
  /** A live payout requested with an OAuth agent token, waiting for a human to confirm it in the dashboard. */
  | "awaiting_confirmation";

export type Mode = "live" | "sandbox";

/**
 * Which side of a charge's checkout gets to pick the payment channel.
 * `"merchant"` (the default when omitted) means the merchant picks
 * `channel`/`vaBank` up front, same as before this field existed.
 * `"payer"` defers the choice to whoever opens `checkoutUrl` — such a
 * charge has no `channel` until the payer picks one, and its `breakdown`
 * is `null` until then since the fee depends on the chosen channel.
 */
export type CheckoutChannelSelection = "merchant" | "payer";

/** Who absorbs a charge's fee. */
export type FeeBearer = "merchant" | "customer";

export type FeeRuleType = "percentage" | "flat";

/** The fee rule applied to a charge, as returned in `Charge.breakdown`. */
export interface FeeRule {
  type: FeeRuleType;
  /** Percentage fee in basis points (1/100 of a percent). */
  percentBps: number;
  /** Flat fee component, in the charge's minor currency unit. */
  flatAmount: number;
}

/**
 * Itemized fee breakdown for a charge. `null` on the `Charge` itself for
 * an unpriced `checkoutChannelSelection: "payer"` charge — there's no fee
 * to break down until the payer picks a channel.
 */
export interface ChargeBreakdown {
  /** `null` when the charge has no base amount to attribute yet (see above). */
  baseAmount: number | null;
  feeAmount: number;
  /** `null` alongside `baseAmount` for the same reason. */
  feeBearer: FeeBearer | null;
  feeRule: FeeRule;
  payerPaid: number;
  merchantReceives: number;
  channel?: Channel;
  vaBank?: string;
}

/**
 * Request body for `POST /v1/charges`. There is no `provider` field —
 * the server always auto-routes to the merchant's highest-priority
 * connected PSP; which PSPs are connected is an admin-only decision the
 * merchant never names or sees.
 */
export interface CreateChargeParams {
  amount: number;
  currency: Currency;
  description?: string;
  customerRef?: string;
  /**
   * Where the hosted checkout's return button (and, on live charges, the
   * automatic redirect) sends the payer once the charge is final. Waffle
   * appends `waffle_charge_id` and `waffle_status`; treat them as a hint,
   * never as proof of payment.
   */
  returnUrl?: string;
  /**
   * Text of the hosted checkout's return button. At most 40 characters, no
   * control characters, and only accepted together with `returnUrl`
   * (otherwise the API answers 400). Defaults to "Kembali ke {merchant name}".
   */
  returnLabel?: string;
  /**
   * Selects a specific payment channel instead of the default
   * redirect-based checkout flow. Omit for the original redirect-only
   * behavior (a `checkoutUrl` is returned). `vaBank` is required only
   * when `channel` is `"virtual_account"`.
   */
  channel?: Channel;
  /** Bank code (e.g. `"BCA"`, `"MANDIRI"`); required only when `channel` is `"virtual_account"`. */
  vaBank?: string;
  expiresInMinutes?: number;
  /** See {@link CheckoutChannelSelection}. Defaults server-side to `"merchant"`. */
  checkoutChannelSelection?: CheckoutChannelSelection;
  metadata?: Record<string, string>;
}

/** Response body for `POST /v1/charges` (`201`) and `GET /v1/charges/{id}` (`200`). No `provider` field. */
export interface Charge {
  id: string;
  mode: Mode;
  status: ChargeStatus;
  grossAmount: number;
  feeAmount: number;
  netAmount: number;
  currency: Currency;
  /** Echoes the request's `channel`, omitted when the default redirect flow was used. */
  channel?: Channel;
  /** Omitted by the server when empty. */
  checkoutUrl?: string;
  /** Raw QRIS payload string. Present only when `channel` was `"qris"`. */
  qrString?: string;
  /** Present only when `channel` was `"virtual_account"`. */
  vaBank?: string;
  /** Present only when `channel` was `"virtual_account"`. */
  vaNumber?: string;
  createdAt: string;
  /** Omitted by the server when empty. */
  metadata?: Record<string, string>;
  /** Itemized fee breakdown. `null`/omitted for an unpriced `"payer"`-selection charge until the payer picks a channel. */
  breakdown?: ChargeBreakdown | null;
  /** Echoes the request's `checkoutChannelSelection`. */
  checkoutChannelSelection?: CheckoutChannelSelection;
  /** Echoes the request's `returnUrl`. Omitted by the server when not given. */
  returnUrl?: string;
  /** Echoes the request's `returnLabel`. Omitted by the server when not given. */
  returnLabel?: string;
  /** Present only from `getCharge`/`listCharges`, once the charge has been paid. */
  paidAt?: string;
  /** Present only from `getCharge`/`listCharges`, when the charge has an expiry. */
  expiresAt?: string;
  /** Present only from `getCharge`/`listCharges`, once the charge has settled. */
  settledAt?: string;
}

/** Query params for `GET /v1/charges`. */
export interface ListChargesParams {
  /** Default 20, max 100. */
  limit?: number;
  /** Cursor: the `id` of the last charge from a previous page. */
  startingAfter?: string;
  status?: ChargeStatus;
  /** RFC3339 or `YYYY-MM-DD`. */
  createdGte?: string;
  /** RFC3339 or `YYYY-MM-DD`. */
  createdLte?: string;
}

/** Response body for `GET /v1/charges` (`200`). */
export interface ListChargesResponse {
  data: Charge[];
  hasMore: boolean;
}

/**
 * Request body for `POST /v1/fees/calculate`. No `provider` field — the
 * quote resolves against the same auto-routed PSP a real charge would
 * use, so a previewed fee always matches what a real charge would be
 * billed.
 */
export interface CalculateFeeParams {
  amount: number;
  currency: Currency;
  channel?: Channel;
  /** Bank code; only meaningful alongside `channel: "virtual_account"`. */
  vaBank?: string;
}

/** Response body for `POST /v1/fees/calculate` (`200`). No `provider` field. */
export interface FeeQuote {
  grossAmount: number;
  feeAmount: number;
  netAmount: number;
  currency: Currency;
}

/**
 * Response body for `GET /v1/bank-accounts` (`200`) — the caller's
 * currently registered withdrawal destination for their mode.
 * `accountNumber` comes back masked; bank-account registration is
 * dashboard-only and has no SDK method (see `docs/api-contract.md` —
 * `POST /v1/bank-accounts` no longer exists).
 */
export interface BankAccount {
  id: string;
  bankCode: string;
  /** Masked by the server, e.g. `"******7890"`. */
  accountNumber: string;
  accountHolderName: string;
  createdAt?: string;
}

/**
 * Request body for `POST /v1/payouts`. No `provider` field — like
 * `POST /v1/charges`, this auto-routes to the merchant's
 * highest-priority connected PSP.
 */
export interface CreatePayoutParams {
  bankAccountId: string;
  amount: number;
  currency: Currency;
}

/**
 * Response body for `POST /v1/payouts` (`201`) and `GET /v1/payouts/{id}`
 * (`200`). No `provider` field — which PSP handled the payout is never
 * surfaced to the merchant. `status: "held"` means the payout was claimed
 * (debited) but drawn against a recently-registered bank account — a
 * security hold on withdrawal-account changes — so it is deliberately not
 * yet dispatched to a PSP; the server resumes it automatically once the
 * hold clears, no caller action needed.
 */
export interface Payout {
  id: string;
  bankAccountId: string;
  mode: Mode;
  status: PayoutStatus;
  amount: number;
  currency: Currency;
  /** Present only from `getPayout`/`listPayouts`. */
  bankCode?: string;
  /** Present only from `getPayout`/`listPayouts`. */
  accountNumber?: string;
  /** Present only from `getPayout`/`listPayouts`. */
  accountHolderName?: string;
  /** Present only from `getPayout`/`listPayouts`. */
  createdAt?: string;
  /** Present only from `getPayout`/`listPayouts`, once completed. */
  completedAt?: string;
  /** Omitted by the server when empty. */
  failureReason?: string;
  /**
   * Present only on a payout in status `awaiting_confirmation` (a live payout requested with an OAuth
   * agent token): the payout is not sent until the account owner or an admin confirms it in the
   * dashboard. The caller cannot confirm it.
   */
  confirmation?: PayoutConfirmation;
}

/** Why an OAuth-agent payout is not moving yet and what happens next. */
export interface PayoutConfirmation {
  required: boolean;
  /** RFC3339; unconfirmed payouts are cancelled and the balance returned at this time. */
  expiresAt?: string;
  /** Dashboard page where the owner or an admin confirms. */
  url?: string;
  message: string;
}

/** Query params for `GET /v1/payouts`. */
export interface ListPayoutsParams {
  /** Default 20, max 100. */
  limit?: number;
  /** Cursor: the `id` of the last payout from a previous page. */
  startingAfter?: string;
  status?: PayoutStatus;
  /** RFC3339 or `YYYY-MM-DD`. */
  createdGte?: string;
  /** RFC3339 or `YYYY-MM-DD`. */
  createdLte?: string;
}

/** Response body for `GET /v1/payouts` (`200`). */
export interface ListPayoutsResponse {
  data: Payout[];
  hasMore: boolean;
}

/** Response body for `GET /v1/balance` (`200`). Withdrawable balance only. */
export interface Balance {
  currency: Currency;
  amount: number;
}

/**
 * Response body entry for `GET /v1/banks` (`200`, array). Public,
 * unauthenticated, active-only, ordered by `sortOrder` — the same
 * directory the checkout page and dashboard bank pickers render from.
 * No `id`/`active` field: every returned row is already active by
 * construction (the server always calls `ListActive`).
 */
export interface Bank {
  code: string;
  name: string;
  /** Omitted when the bank has no logo asset on file. */
  logoUrl?: string;
  sortOrder: number;
}

/** An API key scope. A `*:write` scope does not imply the matching `*:read`. */
export type Scope =
  | "charges:read"
  | "charges:write"
  | "payouts:read"
  | "payouts:write"
  | "balance:read"
  | "events:read"
  | "events:write";

/**
 * A named bundle of scopes an API key was issued with. `"read_only"` is
 * `charges:read` + `payouts:read` + `balance:read`; `"accept_payments"` is
 * `charges:read` + `charges:write` + `balance:read`; `"full"` is every
 * scope a key can hold; `"custom"` is any other combination.
 */
export type Preset = "read_only" | "accept_payments" | "full" | "custom";

/**
 * Response body for `GET /v1/whoami` (`200`). No scope required — safe to
 * call with any valid key. Callers (e.g. an MCP server built on this SDK)
 * should call this once at startup and use `scopes` to decide which
 * operations to expose, rather than hardcoding assumptions about a key's
 * permissions.
 */
export interface WhoAmI {
  merchantId: string;
  businessName: string;
  mode: Mode;
  preset: Preset;
  scopes: Scope[];
}

// --- invoices ---------------------------------------------------------------

export type InvoiceStatus = "open" | "paid" | "expired" | "cancelled";

/** The look of an invoice. `"klasik"` is the server default. */
export type InvoiceTemplate = "klasik" | "modern" | "minimal" | "struk" | "elegan";

export interface InvoiceLineItem {
  name: string;
  quantity: number;
  /** Integer in the currency's minor unit (IDR: rupiah). */
  unitAmount: number;
}

/**
 * Request body for `POST /v1/invoices` (scope `charges:write`). An invoice is
 * a deferred charge emailed to the customer. Amounts are integers in the
 * currency's minor unit. `dueAt` is an RFC 3339 timestamp.
 */
export interface CreateInvoiceParams {
  customerName: string;
  customerEmail: string;
  description?: string;
  /** Line items may replace `amount` (their total). */
  lineItems?: InvoiceLineItem[];
  template?: InvoiceTemplate;
  amount?: number;
  currency: Currency;
  /** RFC 3339 timestamp. */
  dueAt: string;
  /** Omitted: one reminder a day before the due date. `[]`: none. */
  reminderOffsetsMinutes?: number[];
  remindOnDueDate?: boolean;
}

export interface Invoice {
  id: string;
  number: string;
  template: string;
  mode: Mode;
  livemode: boolean;
  status: InvoiceStatus;
  amount: number;
  currency: Currency;
  customerName: string;
  customerEmail: string;
  description?: string;
  lineItems: InvoiceLineItem[];
  dueAt: string;
  reminderOffsetsMinutes: number[];
  remindOnDueDate: boolean;
  createdBy: string;
  createdVia: string;
  subscriptionId?: string;
  /** Hosted payment page the customer opens. */
  paymentUrl: string;
  paidChargeId?: string;
  paidAt?: string;
  cancelledAt?: string;
  expiredAt?: string;
  createdAt: string;
}

/** A charge attempt made against an invoice (in `InvoiceDetail.charges`). */
export interface InvoiceAttempt {
  chargeId: string;
  status: string;
  channel?: string;
  amount: number;
  createdAt: string;
  paidAt?: string;
}

/** A reminder/notification email scheduled or sent for an invoice. */
export interface InvoiceEmail {
  kind: string;
  slot: string;
  sendAt: string;
  status: string;
  sentAt?: string;
}

/** Response body for `GET /v1/invoices/{id}`: the invoice plus its attempts and emails. */
export interface InvoiceDetail extends Invoice {
  charges: InvoiceAttempt[];
  emails: InvoiceEmail[];
}

export interface ListInvoicesParams {
  /** Default 20, max 100. */
  limit?: number;
  /** Cursor: the `id` of the last invoice from a previous page. */
  startingAfter?: string;
  status?: InvoiceStatus;
}

export interface ListInvoicesResponse {
  data: Invoice[];
  hasMore: boolean;
}

// --- plans and subscriptions -----------------------------------------------

export type SubscriptionStatus = "active" | "paused" | "cancelled" | "completed";

export type IntervalUnit = "day" | "week" | "month";

/** Request body for `POST /v1/plans` (scope `charges:write`). */
export interface CreatePlanParams {
  name: string;
  description?: string;
  /** Integer in the currency's minor unit. */
  amount: number;
  currency: Currency;
  intervalUnit: IntervalUnit;
  /** Defaults server-side to 1. */
  intervalCount?: number;
}

export interface Plan {
  id: string;
  mode: Mode;
  livemode: boolean;
  name: string;
  description?: string;
  amount: number;
  currency: Currency;
  intervalUnit: IntervalUnit;
  intervalCount: number;
  archivedAt?: string;
  createdAt: string;
}

export interface ListPlansParams {
  /** Max 100. */
  limit?: number;
  includeArchived?: boolean;
}

/** `GET /v1/plans` is not cursor-paginated: it returns `data` only. */
export interface ListPlansResponse {
  data: Plan[];
}

/**
 * Request body for `POST /v1/subscriptions` (scope `charges:write`). Either
 * give `planId` (amount, currency and interval then come from the plan and
 * must not be sent) or give `amount`/`lineItems` + `currency` + `intervalUnit`.
 */
export interface CreateSubscriptionParams {
  planId?: string;
  customerName: string;
  customerEmail: string;
  description?: string;
  lineItems?: InvoiceLineItem[];
  template?: InvoiceTemplate;
  amount?: number;
  currency?: Currency;
  intervalUnit?: IntervalUnit;
  /** Defaults server-side to 1 when `intervalUnit` is given. */
  intervalCount?: number;
  /** `YYYY-MM-DD` in WIB; omitted means today. */
  startDate?: string;
  endAfterCount?: number;
  /** `YYYY-MM-DD`. */
  endDate?: string;
  /** Days each issued invoice stays payable (1-30, default 7). */
  invoiceDueDays?: number;
  reminderOffsetsMinutes?: number[];
  remindOnDueDate?: boolean;
}

export interface Subscription {
  id: string;
  mode: Mode;
  livemode: boolean;
  status: SubscriptionStatus;
  planId?: string;
  customerName: string;
  customerEmail: string;
  description?: string;
  lineItems: InvoiceLineItem[];
  template: string;
  amount: number;
  currency: Currency;
  intervalUnit: IntervalUnit;
  intervalCount: number;
  startDate: string;
  endAfterCount?: number;
  endDate?: string;
  invoiceDueDays: number;
  reminderOffsetsMinutes: number[];
  remindOnDueDate: boolean;
  issuedCount: number;
  nextInvoiceDate?: string;
  nextInvoiceAt?: string;
  issueError?: string;
  createdBy: string;
  createdVia: string;
  pausedAt?: string;
  cancelledAt?: string;
  completedAt?: string;
  createdAt: string;
}

/** Response body for `GET /v1/subscriptions/{id}`: the subscription plus the invoices it issued. */
export interface SubscriptionDetail extends Subscription {
  invoices: Invoice[];
}

export interface ListSubscriptionsParams {
  /** Default 20, max 100. */
  limit?: number;
  startingAfter?: string;
  status?: SubscriptionStatus;
}

export interface ListSubscriptionsResponse {
  data: Subscription[];
  hasMore: boolean;
}

export interface CancelSubscriptionOptions {
  /** Also cancel invoices the subscription already issued that are still open. */
  cancelOpenInvoices?: boolean;
}

// --- events -----------------------------------------------------------------

/** Delivery state of a webhook event. */
export type EventDeliveryStatus = "pending" | "delivered" | "dead";

export interface EventDelivery {
  status: string;
  attempts: number;
  lastError: string;
  deliveredAt: string | null;
  nextAttemptAt: string | null;
}

/**
 * A webhook event Waffle queued for the merchant (scope `events:read`). Its
 * `id` is the `X-Waffle-Delivery` id receivers see. Sandbox keys only see
 * sandbox events and live keys only live ones.
 */
export interface MerchantEvent {
  id: string;
  type: string;
  livemode: boolean;
  createdAt: string;
  chargeId: string | null;
  payoutId: string | null;
  delivery: EventDelivery;
}

export interface EventDeliveryAttempt {
  attemptNo: number;
  targetUrl: string;
  httpStatus: number | null;
  error?: string;
  durationMs: number;
  attemptedAt: string;
  /** First bytes of the endpoint's response body. */
  responseSnippet: string;
}

/** `GET /v1/events/{id}`: the event, its exact payload and every delivery attempt. */
export interface MerchantEventDetail extends MerchantEvent {
  endpointUrl: string;
  /** The exact webhook payload, as JSON. */
  data: unknown;
  attempts: EventDeliveryAttempt[];
}

/** `POST /v1/events/{id}/redeliver` (scope `events:write`). */
export interface RedeliverEventResult extends MerchantEventDetail {
  /** `false` when the event was already waiting for delivery (nothing was reset). */
  queued: boolean;
}

export interface ListEventsParams {
  /** Default 20, max 100. */
  limit?: number;
  startingAfter?: string;
  /** Event type, e.g. `charge.paid`. */
  type?: string;
  status?: EventDeliveryStatus;
  /** RFC3339 or `YYYY-MM-DD`. */
  createdGte?: string;
  /** RFC3339 or `YYYY-MM-DD`. */
  createdLte?: string;
}

export interface ListEventsResponse {
  data: MerchantEvent[];
  hasMore: boolean;
}

// --- payment links ----------------------------------------------------------

export type PaymentLinkStatus = "active" | "inactive" | "expired" | "completed";

/** `"fixed"`: the link has one price. `"open"`: the payer enters an amount between `minAmount` and `maxAmount`. */
export type PaymentLinkAmountType = "fixed" | "open";

/** Whether the payer must give, may give, or is not asked for a field. */
export type PayerFieldRequirement = "required" | "optional" | "off";

/** What the payment page asks the payer for. Server defaults: name and email required, phone off. */
export interface PaymentLinkPayerFields {
  name?: PayerFieldRequirement | undefined;
  email?: PayerFieldRequirement | undefined;
  phone?: PayerFieldRequirement | undefined;
}

/**
 * Request body for `POST /v1/payment-links` (scope `charges:write`). The mode (sandbox or live) comes from the
 * API key or OAuth grant and cannot be sent. Amounts are integers in the currency's minor unit (IDR: rupiah).
 * A `fixed` link needs `amount`; an `open` link needs `minAmount` and `maxAmount` and no `amount`.
 */
export interface CreatePaymentLinkParams {
  title: string;
  description?: string;
  /** Custom slug: 3-48 chars of a-z, 0-9 and hyphen. Omitted: the server picks a random one. */
  slug?: string;
  amountType: PaymentLinkAmountType;
  amount?: number;
  minAmount?: number;
  maxAmount?: number;
  /** Defaults to "IDR". */
  currency?: Currency;
  payerFields?: PaymentLinkPayerFields;
  /** RFC 3339 timestamp, in the future. */
  expiresAt?: string;
  /** Stop accepting payments after this many paid charges. */
  maxPayments?: number;
  metadata?: Record<string, string>;
}

/**
 * Request body for `PATCH /v1/payment-links/{id}`. A field left out is unchanged. `expiresAt`, `maxPayments`
 * and `metadata` set to `null` clear them. `amountType` cannot change once the link has a paid charge.
 */
export interface UpdatePaymentLinkParams {
  title?: string;
  description?: string;
  slug?: string;
  amountType?: PaymentLinkAmountType;
  amount?: number;
  minAmount?: number;
  maxAmount?: number;
  payerFields?: PaymentLinkPayerFields;
  expiresAt?: string | null;
  maxPayments?: number | null;
  metadata?: Record<string, string> | null;
}

export interface PaymentLink {
  id: string;
  mode: Mode;
  livemode: boolean;
  status: PaymentLinkStatus;
  slug: string;
  /** The public payment page, e.g. https://getwaffle.id/l/{slug}. */
  url: string;
  title: string;
  description?: string;
  metadata: Record<string, string>;
  amountType: PaymentLinkAmountType;
  /** Set on a fixed link, `null` on an open one. */
  amount: number | null;
  minAmount: number | null;
  maxAmount: number | null;
  currency: string;
  payerFields: { name: PayerFieldRequirement; email: PayerFieldRequirement; phone: PayerFieldRequirement };
  expiresAt: string | null;
  maxPayments: number | null;
  paidCount: number;
  createdBy: string;
  createdVia: string;
  deactivatedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ListPaymentLinksParams {
  /** Default 20, max 100. */
  limit?: number;
  /** Cursor: the `id` of the last payment link from a previous page. */
  startingAfter?: string;
  status?: PaymentLinkStatus;
}

export interface ListPaymentLinksResponse {
  data: PaymentLink[];
  hasMore: boolean;
}
