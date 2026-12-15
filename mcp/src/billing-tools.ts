import type { McpServer } from "@modelcontextprotocol/server";
import {
  type CreateInvoiceParams,
  type CreatePlanParams,
  type CreateSubscriptionParams,
  type Invoice,
  type InvoiceDetail,
  type MerchantEvent,
  type MerchantEventDetail,
  type Plan,
  type Scope,
  type Subscription,
  type SubscriptionDetail,
  type WaffleClient,
} from "@getwaffle/sdk";
import * as z from "zod/v4";
import { formatMoney } from "./format.js";
import { sanitizeText, safeHttpsUrl, hashArgs, type McpConfig, type WriteGuard } from "./safety.js";
import {
  amountSchema,
  currencySchema,
  dateSchema,
  definitelyRejected,
  errorResult,
  idSchema,
  idempotencyKeySchema,
  modeSchema,
  num,
  refusalResult,
  wrap,
} from "./shared.js";

/** What {@link registerBillingTools} needs from `createServer`. */
export interface BillingToolContext {
  server: McpServer;
  client: WaffleClient;
  scopes: Set<Scope>;
  writesAllowed: boolean;
  config: McpConfig;
  guard: WriteGuard;
  mode: "live" | "sandbox";
  moneyNote: string;
  limitNote: string;
  retryRule: string;
}

const readAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

const invoiceStatusSchema = z.enum(["open", "paid", "expired", "cancelled"]);
const subscriptionStatusSchema = z.enum(["active", "paused", "cancelled", "completed"]);
const intervalUnitSchema = z.enum(["day", "week", "month"]);
const templateSchema = z.enum(["klasik", "modern", "minimal", "struk", "elegan"]);
const deliveryStatusSchema = z.enum(["pending", "delivered", "dead"]);

const rfc3339Schema = z
  .string()
  .max(40)
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/, "must be an RFC 3339 timestamp, e.g. 2026-12-31T00:00:00+07:00")
  .refine((v) => !Number.isNaN(Date.parse(v)), "not a valid timestamp");
const ymdSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
  .refine((v) => !Number.isNaN(Date.parse(v)), "not a valid date");
const nameSchema = z.string().min(1).max(120);
const emailSchema = z.string().min(3).max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "must be an email address");
const reminderOffsetsSchema = z.array(z.number().int().min(0).max(525_600)).max(10);
const lineItemSchema = z.object({
  name: z.string().min(1).max(200),
  quantity: z.number().int().positive().max(1_000_000),
  unitAmount: amountSchema.describe("Integer rupiah per unit"),
});
const limitSchema = z.number().int().positive().max(100).optional().describe("Default 20, max 100");

const lineItemOutputSchema = z.object({ name: z.string(), quantity: z.number(), unitAmount: z.number() });

const invoiceOutputSchema = z.object({
  id: z.string(),
  number: z.string(),
  mode: modeSchema,
  status: invoiceStatusSchema,
  amount: z.number(),
  currency: z.string(),
  customerName: z.string(),
  customerEmail: z.string(),
  description: z.string().optional(),
  lineItems: z.array(lineItemOutputSchema),
  dueAt: z.string(),
  paymentUrl: z.string().optional(),
  subscriptionId: z.string().optional(),
  paidChargeId: z.string().optional(),
  paidAt: z.string().optional(),
  cancelledAt: z.string().optional(),
  expiredAt: z.string().optional(),
  createdAt: z.string(),
});

const invoiceDetailOutputSchema = invoiceOutputSchema.extend({
  charges: z.array(
    z.object({
      chargeId: z.string(),
      status: z.string(),
      channel: z.string().optional(),
      amount: z.number(),
      createdAt: z.string(),
      paidAt: z.string().optional(),
    }),
  ),
  emails: z.array(z.object({ kind: z.string(), slot: z.string(), sendAt: z.string(), status: z.string(), sentAt: z.string().optional() })),
});

const planOutputSchema = z.object({
  id: z.string(),
  mode: modeSchema,
  name: z.string(),
  description: z.string().optional(),
  amount: z.number(),
  currency: z.string(),
  intervalUnit: intervalUnitSchema,
  intervalCount: z.number(),
  archivedAt: z.string().optional(),
  createdAt: z.string(),
});

const subscriptionOutputSchema = z.object({
  id: z.string(),
  mode: modeSchema,
  status: subscriptionStatusSchema,
  planId: z.string().optional(),
  customerName: z.string(),
  customerEmail: z.string(),
  description: z.string().optional(),
  amount: z.number(),
  currency: z.string(),
  intervalUnit: intervalUnitSchema,
  intervalCount: z.number(),
  startDate: z.string(),
  endAfterCount: z.number().optional(),
  endDate: z.string().optional(),
  invoiceDueDays: z.number(),
  issuedCount: z.number(),
  nextInvoiceDate: z.string().optional(),
  issueError: z.string().optional(),
  pausedAt: z.string().optional(),
  cancelledAt: z.string().optional(),
  completedAt: z.string().optional(),
  createdAt: z.string(),
});

const subscriptionDetailOutputSchema = subscriptionOutputSchema.extend({ invoices: z.array(invoiceOutputSchema) });

const deliveryOutputSchema = z.object({
  status: z.string(),
  attempts: z.number(),
  lastError: z.string(),
  deliveredAt: z.string().nullable(),
  nextAttemptAt: z.string().nullable(),
});

const eventOutputSchema = z.object({
  id: z.string(),
  type: z.string(),
  livemode: z.boolean(),
  createdAt: z.string(),
  chargeId: z.string().nullable(),
  payoutId: z.string().nullable(),
  delivery: deliveryOutputSchema,
});

const eventDetailOutputSchema = eventOutputSchema.extend({
  attempts: z.array(
    z.object({ attemptNo: z.number(), httpStatus: z.number().nullable(), error: z.string().optional(), durationMs: z.number(), attemptedAt: z.string() }),
  ),
});

// --- model-facing shaping: explicit allowlists, every string sanitized ------

const opt = (v: string | undefined, max = 64) => (v ? sanitizeText(v, max) : undefined);

function shapeInvoice(i: Invoice) {
  const paymentUrl = safeHttpsUrl(i.paymentUrl);
  const description = opt(i.description, 500);
  const subscriptionId = opt(i.subscriptionId);
  const paidChargeId = opt(i.paidChargeId);
  const paidAt = opt(i.paidAt);
  const cancelledAt = opt(i.cancelledAt);
  const expiredAt = opt(i.expiredAt);
  return {
    id: sanitizeText(i.id),
    number: sanitizeText(i.number, 64),
    mode: i.mode,
    status: i.status,
    amount: num(i.amount),
    currency: sanitizeText(i.currency, 16),
    customerName: sanitizeText(i.customerName),
    customerEmail: sanitizeText(i.customerEmail, 254),
    ...(description !== undefined ? { description } : {}),
    lineItems: i.lineItems.map((l) => ({ name: sanitizeText(l.name), quantity: num(l.quantity), unitAmount: num(l.unitAmount) })),
    dueAt: sanitizeText(i.dueAt, 64),
    ...(paymentUrl !== undefined ? { paymentUrl } : {}),
    ...(subscriptionId !== undefined ? { subscriptionId } : {}),
    ...(paidChargeId !== undefined ? { paidChargeId } : {}),
    ...(paidAt !== undefined ? { paidAt } : {}),
    ...(cancelledAt !== undefined ? { cancelledAt } : {}),
    ...(expiredAt !== undefined ? { expiredAt } : {}),
    createdAt: sanitizeText(i.createdAt, 64),
  };
}
type ShapedInvoice = ReturnType<typeof shapeInvoice>;

function shapeInvoiceDetail(i: InvoiceDetail) {
  return {
    ...shapeInvoice(i),
    charges: i.charges.map((c) => ({
      chargeId: sanitizeText(c.chargeId),
      status: sanitizeText(c.status, 32),
      ...(c.channel ? { channel: sanitizeText(c.channel, 32) } : {}),
      amount: num(c.amount),
      createdAt: sanitizeText(c.createdAt, 64),
      ...(c.paidAt ? { paidAt: sanitizeText(c.paidAt, 64) } : {}),
    })),
    emails: i.emails.map((e) => ({
      kind: sanitizeText(e.kind, 32),
      slot: sanitizeText(e.slot, 64),
      sendAt: sanitizeText(e.sendAt, 64),
      status: sanitizeText(e.status, 32),
      ...(e.sentAt ? { sentAt: sanitizeText(e.sentAt, 64) } : {}),
    })),
  };
}

function shapePlan(p: Plan) {
  const description = opt(p.description, 500);
  const archivedAt = opt(p.archivedAt);
  return {
    id: sanitizeText(p.id),
    mode: p.mode,
    name: sanitizeText(p.name),
    ...(description !== undefined ? { description } : {}),
    amount: num(p.amount),
    currency: sanitizeText(p.currency, 16),
    intervalUnit: p.intervalUnit,
    intervalCount: num(p.intervalCount),
    ...(archivedAt !== undefined ? { archivedAt } : {}),
    createdAt: sanitizeText(p.createdAt, 64),
  };
}

function shapeSubscription(s: Subscription) {
  const planId = opt(s.planId);
  const description = opt(s.description, 500);
  const endDate = opt(s.endDate);
  const nextInvoiceDate = opt(s.nextInvoiceDate);
  const issueError = opt(s.issueError, 512);
  const pausedAt = opt(s.pausedAt);
  const cancelledAt = opt(s.cancelledAt);
  const completedAt = opt(s.completedAt);
  return {
    id: sanitizeText(s.id),
    mode: s.mode,
    status: s.status,
    ...(planId !== undefined ? { planId } : {}),
    customerName: sanitizeText(s.customerName),
    customerEmail: sanitizeText(s.customerEmail, 254),
    ...(description !== undefined ? { description } : {}),
    amount: num(s.amount),
    currency: sanitizeText(s.currency, 16),
    intervalUnit: s.intervalUnit,
    intervalCount: num(s.intervalCount),
    startDate: sanitizeText(s.startDate, 32),
    ...(s.endAfterCount !== undefined ? { endAfterCount: num(s.endAfterCount) } : {}),
    ...(endDate !== undefined ? { endDate } : {}),
    invoiceDueDays: num(s.invoiceDueDays),
    issuedCount: num(s.issuedCount),
    ...(nextInvoiceDate !== undefined ? { nextInvoiceDate } : {}),
    ...(issueError !== undefined ? { issueError } : {}),
    ...(pausedAt !== undefined ? { pausedAt } : {}),
    ...(cancelledAt !== undefined ? { cancelledAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    createdAt: sanitizeText(s.createdAt, 64),
  };
}
type ShapedSubscription = ReturnType<typeof shapeSubscription>;

function shapeSubscriptionDetail(s: SubscriptionDetail) {
  return { ...shapeSubscription(s), invoices: s.invoices.map(shapeInvoice) };
}

function shapeEvent(e: MerchantEvent) {
  return {
    id: sanitizeText(e.id),
    type: sanitizeText(e.type, 64),
    livemode: e.livemode === true,
    createdAt: sanitizeText(e.createdAt, 64),
    chargeId: e.chargeId === null ? null : sanitizeText(e.chargeId),
    payoutId: e.payoutId === null ? null : sanitizeText(e.payoutId),
    delivery: {
      status: sanitizeText(e.delivery.status, 32),
      attempts: num(e.delivery.attempts),
      lastError: sanitizeText(e.delivery.lastError, 512),
      deliveredAt: e.delivery.deliveredAt === null ? null : sanitizeText(e.delivery.deliveredAt, 64),
      nextAttemptAt: e.delivery.nextAttemptAt === null ? null : sanitizeText(e.delivery.nextAttemptAt, 64),
    },
  };
}
type ShapedEvent = ReturnType<typeof shapeEvent>;

/**
 * The event payload (`data`), the endpoint URL and each attempt's response
 * snippet are deliberately NOT forwarded to the model: the payload carries
 * charge metadata and customer free text, and a snippet is whatever the
 * merchant's endpoint answered.
 */
function shapeEventDetail(e: MerchantEventDetail) {
  return {
    ...shapeEvent(e),
    attempts: e.attempts.map((a) => ({
      attemptNo: num(a.attemptNo),
      httpStatus: a.httpStatus === null ? null : num(a.httpStatus),
      ...(a.error ? { error: sanitizeText(a.error, 512) } : {}),
      durationMs: num(a.durationMs),
      attemptedAt: sanitizeText(a.attemptedAt, 64),
    })),
  };
}

function invoiceLine(i: ShapedInvoice): string {
  const due = `due ${i.dueAt}`;
  return `Invoice ${i.number} (${i.id}, ${i.mode}) — ${i.status}, ${formatMoney(i.amount, i.currency)}, ${i.customerName} <${i.customerEmail}>, ${due}`;
}

function invoiceSummaryLines(i: ShapedInvoice): string[] {
  const lines = [invoiceLine(i)];
  if (i.paymentUrl) lines.push(`Payment page: ${i.paymentUrl}`);
  if (i.paidAt) lines.push(`Paid at: ${i.paidAt}`);
  return lines;
}

function subscriptionLine(s: ShapedSubscription): string {
  const every = `${s.intervalCount} ${s.intervalUnit}${s.intervalCount === 1 ? "" : "s"}`;
  return `Subscription ${s.id} (${s.mode}) — ${s.status}, ${formatMoney(s.amount, s.currency)} every ${every}, ${s.customerName} <${s.customerEmail}>, ${s.issuedCount} invoice(s) issued${s.nextInvoiceDate ? `, next ${s.nextInvoiceDate}` : ""}`;
}

function planLine(p: ReturnType<typeof shapePlan>): string {
  const every = `${p.intervalCount} ${p.intervalUnit}${p.intervalCount === 1 ? "" : "s"}`;
  return `Plan ${p.id} (${p.mode}) — ${p.name}, ${formatMoney(p.amount, p.currency)} every ${every}${p.archivedAt ? ` (archived ${p.archivedAt})` : ""}`;
}

function eventLine(e: ShapedEvent): string {
  return `Event ${e.id} — ${e.type}, ${e.livemode ? "live" : "sandbox"}, delivery ${e.delivery.status} after ${e.delivery.attempts} attempt(s)${e.delivery.lastError ? `, last error: ${e.delivery.lastError}` : ""}`;
}

function lineItemsTotal(items: Array<{ quantity: number; unitAmount: number }> | undefined): number {
  return (items ?? []).reduce((sum, l) => sum + l.quantity * l.unitAmount, 0);
}

/**
 * Registers the invoice, plan, subscription and event tools. Read tools need
 * `charges:read` (invoices/plans/subscriptions) or `events:read`. Write tools
 * need the matching `*:write` scope AND the same env gate as every other
 * write tool (`WAFFLE_MCP_ENABLE_WRITES=1`, plus `WAFFLE_MCP_ALLOW_LIVE=1`
 * for a live key). Amounts are integer rupiah.
 *
 * Deliberately absent: anything that registers or changes bank accounts,
 * KYC, team members or webhook endpoints (dashboard-only).
 */
export function registerBillingTools(ctx: BillingToolContext): void {
  const { server, client, scopes, writesAllowed, config, guard, mode, moneyNote, limitNote, retryRule } = ctx;
  const confirmField = (what: string) =>
    z.boolean().describe(`Must be exactly true to ${what} in ${mode} mode; refused otherwise. Advisory: only set it after the user asked for exactly this.`);
  const moneyUnit = "Amounts are integer rupiah (minor unit, no decimals): 150000 means Rp150.000.";

  // ---------------------------------------------------------------- charges:read

  if (scopes.has("charges:read")) {
    server.registerTool(
      "waffle_get_invoice",
      {
        title: "Get an invoice",
        description: `Look up an invoice by id with its charge attempts and reminder emails. ${moneyUnit} 404s if it does not exist or is not this merchant's.`,
        inputSchema: z.object({ id: idSchema.describe("Invoice id") }),
        outputSchema: invoiceDetailOutputSchema,
        annotations: readAnnotations,
      },
      async ({ id }) => {
        try {
          const inv = shapeInvoiceDetail(await client.getInvoice(id));
          const lines = [...invoiceSummaryLines(inv)];
          if (inv.charges.length > 0) lines.push(`Charge attempts: ${inv.charges.map((c) => `${c.chargeId} ${c.status}`).join(", ")}`);
          if (inv.emails.length > 0) lines.push(`Emails: ${inv.emails.map((e) => `${e.kind} ${e.status}`).join(", ")}`);
          return { content: [{ type: "text", text: wrap(lines.join("\n")) }], structuredContent: inv };
        } catch (err) {
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_list_invoices",
      {
        title: "List invoices",
        description: `List invoices for this merchant, newest first, cursor-paginated; optionally filter by status. ${moneyUnit}`,
        inputSchema: z.object({
          limit: limitSchema,
          startingAfter: idSchema.optional().describe("Cursor: the id of the last invoice from a previous page"),
          status: invoiceStatusSchema.optional(),
        }),
        outputSchema: z.object({ data: z.array(invoiceOutputSchema), hasMore: z.boolean() }),
        annotations: readAnnotations,
      },
      async (params) => {
        try {
          const page = await client.listInvoices({
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
            ...(params.startingAfter !== undefined ? { startingAfter: params.startingAfter } : {}),
            ...(params.status !== undefined ? { status: params.status } : {}),
          });
          const shaped = { data: page.data.map(shapeInvoice), hasMore: page.hasMore === true };
          const text = wrap(
            shaped.data.length > 0
              ? `${shaped.data.length} invoice(s)${shaped.hasMore ? " (more available)" : ""}:\n${shaped.data.map(invoiceLine).join("\n")}`
              : "No invoices found.",
          );
          return { content: [{ type: "text", text }], structuredContent: shaped };
        } catch (err) {
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_get_plan",
      {
        title: "Get a subscription plan",
        description: `Look up a subscription plan by id. ${moneyUnit}`,
        inputSchema: z.object({ id: idSchema.describe("Plan id") }),
        outputSchema: planOutputSchema,
        annotations: readAnnotations,
      },
      async ({ id }) => {
        try {
          const plan = shapePlan(await client.getPlan(id));
          return { content: [{ type: "text", text: wrap(planLine(plan)) }], structuredContent: plan };
        } catch (err) {
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_list_plans",
      {
        title: "List subscription plans",
        description: `List subscription plans (archived ones are hidden unless includeArchived is true). Not cursor-paginated. ${moneyUnit}`,
        inputSchema: z.object({ limit: limitSchema, includeArchived: z.boolean().optional() }),
        outputSchema: z.object({ data: z.array(planOutputSchema) }),
        annotations: readAnnotations,
      },
      async (params) => {
        try {
          const res = await client.listPlans({
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
            ...(params.includeArchived !== undefined ? { includeArchived: params.includeArchived } : {}),
          });
          const shaped = { data: res.data.map(shapePlan) };
          const text = wrap(shaped.data.length > 0 ? `${shaped.data.length} plan(s):\n${shaped.data.map(planLine).join("\n")}` : "No plans found.");
          return { content: [{ type: "text", text }], structuredContent: shaped };
        } catch (err) {
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_get_subscription",
      {
        title: "Get a subscription",
        description: `Look up a subscription by id, with the invoices it has issued. ${moneyUnit}`,
        inputSchema: z.object({ id: idSchema.describe("Subscription id") }),
        outputSchema: subscriptionDetailOutputSchema,
        annotations: readAnnotations,
      },
      async ({ id }) => {
        try {
          const sub = shapeSubscriptionDetail(await client.getSubscription(id));
          const lines = [subscriptionLine(sub)];
          if (sub.issueError) lines.push(`Last issue error: ${sub.issueError}`);
          if (sub.invoices.length > 0) lines.push(`Invoices:\n${sub.invoices.map(invoiceLine).join("\n")}`);
          return { content: [{ type: "text", text: wrap(lines.join("\n")) }], structuredContent: sub };
        } catch (err) {
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_list_subscriptions",
      {
        title: "List subscriptions",
        description: `List subscriptions, newest first, cursor-paginated; optionally filter by status. ${moneyUnit}`,
        inputSchema: z.object({
          limit: limitSchema,
          startingAfter: idSchema.optional().describe("Cursor: the id of the last subscription from a previous page"),
          status: subscriptionStatusSchema.optional(),
        }),
        outputSchema: z.object({ data: z.array(subscriptionOutputSchema), hasMore: z.boolean() }),
        annotations: readAnnotations,
      },
      async (params) => {
        try {
          const page = await client.listSubscriptions({
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
            ...(params.startingAfter !== undefined ? { startingAfter: params.startingAfter } : {}),
            ...(params.status !== undefined ? { status: params.status } : {}),
          });
          const shaped = { data: page.data.map(shapeSubscription), hasMore: page.hasMore === true };
          const text = wrap(
            shaped.data.length > 0
              ? `${shaped.data.length} subscription(s)${shaped.hasMore ? " (more available)" : ""}:\n${shaped.data.map(subscriptionLine).join("\n")}`
              : "No subscriptions found.",
          );
          return { content: [{ type: "text", text }], structuredContent: shaped };
        } catch (err) {
          return errorResult(err);
        }
      },
    );
  }

  // --------------------------------------------------------------- charges:write

  if (scopes.has("charges:write") && writesAllowed) {
    server.registerTool(
      "waffle_create_invoice",
      {
        title: "Create an invoice",
        description: `Create an invoice (a deferred charge) and email it to the customer, against a ${mode.toUpperCase()} Waffle account. Give either amount or lineItems (their total is the amount). ${moneyUnit} ${moneyNote} ${limitNote} ${retryRule} Sends real email to the customer, so confirm: true must only be set after the user asked for this exact invoice.`,
        inputSchema: z.object({
          idempotencyKey: idempotencyKeySchema,
          customerName: nameSchema,
          customerEmail: emailSchema,
          currency: currencySchema.describe('e.g. "IDR"'),
          dueAt: rfc3339Schema.describe("RFC 3339 due date-time"),
          amount: amountSchema.optional().describe("Integer rupiah; omit when lineItems is given"),
          lineItems: z.array(lineItemSchema).min(1).max(50).optional(),
          description: z.string().max(460).optional(),
          template: templateSchema.optional().describe("Invoice look; defaults to klasik"),
          reminderOffsetsMinutes: reminderOffsetsSchema.optional().describe("Minutes before the due date to remind; omitted means one reminder a day before, [] means none"),
          remindOnDueDate: z.boolean().optional(),
          confirm: confirmField("create this invoice"),
        }),
        outputSchema: invoiceOutputSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async (params) => {
        if (params.confirm !== true) {
          return refusalResult("Refusing to create an invoice without confirm: true. Pass confirm: true once you intend to actually create and email this invoice.");
        }
        if ((params.amount === undefined) === (params.lineItems === undefined)) {
          return refusalResult("Refused: give exactly one of amount or lineItems.");
        }
        const total = params.amount ?? lineItemsTotal(params.lineItems);
        if (!Number.isSafeInteger(total) || total <= 0) return refusalResult("Refused: the invoice total must be a positive safe integer.");
        if (total > config.maxAmount) {
          return refusalResult(`Refused: amount ${total} exceeds the per-call limit WAFFLE_MCP_MAX_AMOUNT (${config.maxAmount}).`);
        }
        const { idempotencyKey, confirm: _confirm, ...args } = params;
        const begun = guard.begin(idempotencyKey, hashArgs("waffle_create_invoice", args), total, config.sessionMaxAmount);
        if ("error" in begun) return refusalResult(begun.error);
        try {
          const invoiceParams: CreateInvoiceParams = {
            customerName: params.customerName,
            customerEmail: params.customerEmail,
            currency: params.currency,
            dueAt: params.dueAt,
            ...(params.amount !== undefined ? { amount: params.amount } : {}),
            ...(params.lineItems !== undefined ? { lineItems: params.lineItems } : {}),
            ...(params.description !== undefined ? { description: params.description } : {}),
            ...(params.template !== undefined ? { template: params.template } : {}),
            ...(params.reminderOffsetsMinutes !== undefined ? { reminderOffsetsMinutes: params.reminderOffsetsMinutes } : {}),
            ...(params.remindOnDueDate !== undefined ? { remindOnDueDate: params.remindOnDueDate } : {}),
          };
          const inv = shapeInvoice(await client.createInvoice(invoiceParams, idempotencyKey));
          begun.settle("ok");
          return { content: [{ type: "text", text: wrap(invoiceSummaryLines(inv).join("\n")) }], structuredContent: inv };
        } catch (err) {
          begun.settle(definitelyRejected(err) ? "rejected" : "unknown");
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_cancel_invoice",
      {
        title: "Cancel an open invoice",
        description: `Cancel an open invoice so the customer can no longer pay it. Fails with a 409 if the invoice is not open. Cannot be undone. confirm: true must only be set after the user asked to cancel this exact invoice.`,
        inputSchema: z.object({ id: idSchema.describe("Invoice id"), confirm: confirmField("cancel this invoice") }),
        outputSchema: invoiceOutputSchema,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      },
      async ({ id, confirm }) => {
        if (confirm !== true) return refusalResult("Refusing to cancel an invoice without confirm: true.");
        try {
          const inv = shapeInvoice(await client.cancelInvoice(id));
          return { content: [{ type: "text", text: wrap(invoiceSummaryLines(inv).join("\n")) }], structuredContent: inv };
        } catch (err) {
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_create_plan",
      {
        title: "Create a subscription plan",
        description: `Create a reusable subscription plan (name, price, billing interval) against a ${mode.toUpperCase()} Waffle account. Creating a plan charges nobody. ${moneyUnit} ${limitNote} ${retryRule}`,
        inputSchema: z.object({
          idempotencyKey: idempotencyKeySchema,
          name: nameSchema,
          description: z.string().max(500).optional(),
          amount: amountSchema.describe("Integer rupiah per billing interval"),
          currency: currencySchema.describe('e.g. "IDR"'),
          intervalUnit: intervalUnitSchema,
          intervalCount: z.number().int().positive().max(365).optional().describe("Every N units; defaults to 1"),
        }),
        outputSchema: planOutputSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async (params) => {
        if (params.amount > config.maxAmount) {
          return refusalResult(`Refused: amount ${params.amount} exceeds the per-call limit WAFFLE_MCP_MAX_AMOUNT (${config.maxAmount}).`);
        }
        const { idempotencyKey, ...args } = params;
        // A plan charges nothing by itself, so it reserves no amount from the session total.
        const begun = guard.begin(idempotencyKey, hashArgs("waffle_create_plan", args), 0, config.sessionMaxAmount);
        if ("error" in begun) return refusalResult(begun.error);
        try {
          const planParams: CreatePlanParams = {
            name: params.name,
            amount: params.amount,
            currency: params.currency,
            intervalUnit: params.intervalUnit,
            ...(params.description !== undefined ? { description: params.description } : {}),
            ...(params.intervalCount !== undefined ? { intervalCount: params.intervalCount } : {}),
          };
          const plan = shapePlan(await client.createPlan(planParams, idempotencyKey));
          begun.settle("ok");
          return { content: [{ type: "text", text: wrap(planLine(plan)) }], structuredContent: plan };
        } catch (err) {
          begun.settle(definitelyRejected(err) ? "rejected" : "unknown");
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_archive_plan",
      {
        title: "Archive a subscription plan",
        description: "Archive a plan so no new subscription can use it. Existing subscriptions keep running.",
        inputSchema: z.object({ id: idSchema.describe("Plan id") }),
        outputSchema: planOutputSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async ({ id }) => {
        try {
          const plan = shapePlan(await client.archivePlan(id));
          return { content: [{ type: "text", text: wrap(planLine(plan)) }], structuredContent: plan };
        } catch (err) {
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_create_subscription",
      {
        title: "Create a subscription",
        description: `Create a subscription that emails the customer a new invoice every billing interval, against a ${mode.toUpperCase()} Waffle account. Give planId (price and interval then come from the plan; do not send amount/currency/interval) OR amount/lineItems + currency + intervalUnit. ${moneyUnit} ${moneyNote} ${limitNote} (the cap applies to one invoice's amount; the subscription repeats it every interval). ${retryRule} Sends real email to the customer, so confirm: true must only be set after the user asked for this exact subscription.`,
        inputSchema: z.object({
          idempotencyKey: idempotencyKeySchema,
          customerName: nameSchema,
          customerEmail: emailSchema,
          planId: idSchema.optional().describe("Plan id from waffle_list_plans / waffle_create_plan"),
          amount: amountSchema.optional().describe("Integer rupiah per interval; only without planId"),
          lineItems: z.array(lineItemSchema).min(1).max(50).optional().describe("Only without planId; their total replaces amount"),
          currency: currencySchema.optional().describe("Only without planId"),
          intervalUnit: intervalUnitSchema.optional().describe("Only without planId"),
          intervalCount: z.number().int().positive().max(365).optional().describe("Every N units; defaults to 1"),
          description: z.string().max(460).optional(),
          template: templateSchema.optional(),
          startDate: ymdSchema.optional().describe("YYYY-MM-DD in WIB; omitted means today"),
          endAfterCount: z.number().int().min(1).max(1000).optional(),
          endDate: ymdSchema.optional(),
          invoiceDueDays: z.number().int().min(1).max(30).optional().describe("Days each invoice stays payable; default 7"),
          reminderOffsetsMinutes: reminderOffsetsSchema.optional(),
          remindOnDueDate: z.boolean().optional(),
          confirm: confirmField("create this subscription"),
        }),
        outputSchema: subscriptionOutputSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async (params) => {
        if (params.confirm !== true) {
          return refusalResult("Refusing to create a subscription without confirm: true. Pass confirm: true once you intend to actually create it.");
        }
        if (params.planId !== undefined) {
          if (params.amount !== undefined || params.lineItems !== undefined || params.currency !== undefined || params.intervalUnit !== undefined) {
            return refusalResult("Refused: with planId, do not send amount, lineItems, currency or intervalUnit; they come from the plan.");
          }
        } else if (params.currency === undefined || params.intervalUnit === undefined || (params.amount === undefined) === (params.lineItems === undefined)) {
          return refusalResult("Refused: without planId, give currency, intervalUnit and exactly one of amount or lineItems.");
        }
        const total = params.amount ?? lineItemsTotal(params.lineItems);
        if (params.planId === undefined && (!Number.isSafeInteger(total) || total <= 0)) {
          return refusalResult("Refused: the subscription amount must be a positive safe integer.");
        }
        if (total > config.maxAmount) {
          return refusalResult(`Refused: amount ${total} exceeds the per-call limit WAFFLE_MCP_MAX_AMOUNT (${config.maxAmount}).`);
        }
        const { idempotencyKey, confirm: _confirm, ...args } = params;
        const begun = guard.begin(idempotencyKey, hashArgs("waffle_create_subscription", args), total, config.sessionMaxAmount);
        if ("error" in begun) return refusalResult(begun.error);
        try {
          const subParams: CreateSubscriptionParams = {
            customerName: params.customerName,
            customerEmail: params.customerEmail,
            ...(params.planId !== undefined ? { planId: params.planId } : {}),
            ...(params.amount !== undefined ? { amount: params.amount } : {}),
            ...(params.lineItems !== undefined ? { lineItems: params.lineItems } : {}),
            ...(params.currency !== undefined ? { currency: params.currency } : {}),
            ...(params.intervalUnit !== undefined ? { intervalUnit: params.intervalUnit } : {}),
            ...(params.intervalCount !== undefined ? { intervalCount: params.intervalCount } : {}),
            ...(params.description !== undefined ? { description: params.description } : {}),
            ...(params.template !== undefined ? { template: params.template } : {}),
            ...(params.startDate !== undefined ? { startDate: params.startDate } : {}),
            ...(params.endAfterCount !== undefined ? { endAfterCount: params.endAfterCount } : {}),
            ...(params.endDate !== undefined ? { endDate: params.endDate } : {}),
            ...(params.invoiceDueDays !== undefined ? { invoiceDueDays: params.invoiceDueDays } : {}),
            ...(params.reminderOffsetsMinutes !== undefined ? { reminderOffsetsMinutes: params.reminderOffsetsMinutes } : {}),
            ...(params.remindOnDueDate !== undefined ? { remindOnDueDate: params.remindOnDueDate } : {}),
          };
          const sub = shapeSubscription(await client.createSubscription(subParams, idempotencyKey));
          begun.settle("ok");
          return { content: [{ type: "text", text: wrap(subscriptionLine(sub)) }], structuredContent: sub };
        } catch (err) {
          begun.settle(definitelyRejected(err) ? "rejected" : "unknown");
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_pause_subscription",
      {
        title: "Pause a subscription",
        description: "Pause an active subscription: no new invoices are issued until it is resumed. Fails with a 409 if it is not active.",
        inputSchema: z.object({ id: idSchema.describe("Subscription id") }),
        outputSchema: subscriptionOutputSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async ({ id }) => {
        try {
          const sub = shapeSubscription(await client.pauseSubscription(id));
          return { content: [{ type: "text", text: wrap(subscriptionLine(sub)) }], structuredContent: sub };
        } catch (err) {
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_resume_subscription",
      {
        title: "Resume a subscription",
        description: "Resume a paused subscription. Fails with a 409 if it is not paused.",
        inputSchema: z.object({ id: idSchema.describe("Subscription id") }),
        outputSchema: subscriptionOutputSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async ({ id }) => {
        try {
          const sub = shapeSubscription(await client.resumeSubscription(id));
          return { content: [{ type: "text", text: wrap(subscriptionLine(sub)) }], structuredContent: sub };
        } catch (err) {
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_cancel_subscription",
      {
        title: "Cancel a subscription",
        description: "Cancel a subscription permanently so no further invoices are issued; optionally also cancel invoices it already issued that are still open. Cannot be undone. confirm: true must only be set after the user asked to cancel this exact subscription.",
        inputSchema: z.object({
          id: idSchema.describe("Subscription id"),
          cancelOpenInvoices: z.boolean().optional().describe("Also cancel already-issued invoices that are still open"),
          confirm: confirmField("cancel this subscription"),
        }),
        outputSchema: subscriptionOutputSchema,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      },
      async ({ id, cancelOpenInvoices, confirm }) => {
        if (confirm !== true) return refusalResult("Refusing to cancel a subscription without confirm: true.");
        try {
          const sub = shapeSubscription(await client.cancelSubscription(id, cancelOpenInvoices !== undefined ? { cancelOpenInvoices } : {}));
          return { content: [{ type: "text", text: wrap(subscriptionLine(sub)) }], structuredContent: sub };
        } catch (err) {
          return errorResult(err);
        }
      },
    );
  }

  // ----------------------------------------------------------------- events:read

  if (scopes.has("events:read")) {
    server.registerTool(
      "waffle_list_events",
      {
        title: "List webhook events",
        description:
          "List the webhook events Waffle queued for this merchant in this key's mode, newest first, cursor-paginated, with their delivery status. Filter by event type, delivery status (pending, delivered, dead) or created-at range.",
        inputSchema: z.object({
          limit: limitSchema,
          startingAfter: idSchema.optional().describe("Cursor: the id of the last event from a previous page"),
          type: z.string().min(1).max(64).regex(/^[A-Za-z0-9_.-]+$/).optional().describe("Event type, e.g. charge.paid"),
          status: deliveryStatusSchema.optional(),
          createdGte: dateSchema.optional().describe("RFC3339 or YYYY-MM-DD"),
          createdLte: dateSchema.optional().describe("RFC3339 or YYYY-MM-DD"),
        }),
        outputSchema: z.object({ data: z.array(eventOutputSchema), hasMore: z.boolean() }),
        annotations: readAnnotations,
      },
      async (params) => {
        try {
          const page = await client.listEvents({
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
            ...(params.startingAfter !== undefined ? { startingAfter: params.startingAfter } : {}),
            ...(params.type !== undefined ? { type: params.type } : {}),
            ...(params.status !== undefined ? { status: params.status } : {}),
            ...(params.createdGte !== undefined ? { createdGte: params.createdGte } : {}),
            ...(params.createdLte !== undefined ? { createdLte: params.createdLte } : {}),
          });
          const shaped = { data: page.data.map(shapeEvent), hasMore: page.hasMore === true };
          const text = wrap(
            shaped.data.length > 0
              ? `${shaped.data.length} event(s)${shaped.hasMore ? " (more available)" : ""}:\n${shaped.data.map(eventLine).join("\n")}`
              : "No events found.",
          );
          return { content: [{ type: "text", text }], structuredContent: shaped };
        } catch (err) {
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_get_event",
      {
        title: "Get a webhook event",
        description:
          "Look up one webhook event by id with its delivery status and every delivery attempt (status code, error, duration). The event payload and the endpoint's response bodies are intentionally not returned.",
        inputSchema: z.object({ id: idSchema.describe("Event id (the X-Waffle-Delivery id)") }),
        outputSchema: eventDetailOutputSchema,
        annotations: readAnnotations,
      },
      async ({ id }) => {
        try {
          const evt = shapeEventDetail(await client.getEvent(id));
          const lines = [eventLine(evt), ...evt.attempts.map((a) => `Attempt ${a.attemptNo}: HTTP ${a.httpStatus ?? "none"}${a.error ? `, error: ${a.error}` : ""}, ${a.durationMs} ms, at ${a.attemptedAt}`)];
          return { content: [{ type: "text", text: wrap(lines.join("\n")) }], structuredContent: evt };
        } catch (err) {
          return errorResult(err);
        }
      },
    );
  }

  // ---------------------------------------------------------------- events:write

  if (scopes.has("events:write") && writesAllowed) {
    server.registerTool(
      "waffle_redeliver_event",
      {
        title: "Redeliver a webhook event",
        description: `Requeue a webhook event for immediate delivery to the merchant's own webhook endpoint with a fresh retry budget. Idempotent: queued is false when the event was already waiting. It does not create, change or move any money; it only re-sends the notification. This server cannot register or change webhook endpoints.`,
        inputSchema: z.object({ id: idSchema.describe("Event id") }),
        outputSchema: eventDetailOutputSchema.extend({ queued: z.boolean() }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async ({ id }) => {
        try {
          const res = await client.redeliverEvent(id);
          const evt = { ...shapeEventDetail(res), queued: res.queued === true };
          const text = wrap(`${evt.queued ? "Queued for redelivery." : "Already waiting for delivery; nothing was reset."}\n${eventLine(evt)}`);
          return { content: [{ type: "text", text }], structuredContent: evt };
        } catch (err) {
          return errorResult(err);
        }
      },
    );
  }
}
