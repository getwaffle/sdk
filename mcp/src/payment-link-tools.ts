import { type PaymentLink, type UpdatePaymentLinkParams } from "@getwaffle/sdk";
import * as z from "zod/v4";
import type { BillingToolContext } from "./billing-tools.js";
import { formatMoney } from "./format.js";
import { hashArgs, safeHttpsUrl, sanitizeText } from "./safety.js";
import {
  amountSchema,
  currencySchema,
  definitelyRejected,
  errorResult,
  idSchema,
  idempotencyKeySchema,
  modeSchema,
  num,
  refusalResult,
  rfc3339Schema,
  wrap,
} from "./shared.js";

const readAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

const statusSchema = z.enum(["active", "inactive", "expired", "completed"]);
const amountTypeSchema = z.enum(["fixed", "open"]);
const requirementSchema = z.enum(["required", "optional", "off"]);
const slugSchema = z
  .string()
  .min(3)
  .max(48)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "must be lowercase letters, digits and single hyphens, 3-48 characters");
const titleSchema = z.string().min(1).max(120);
const descriptionSchema = z.string().max(500);
const maxPaymentsSchema = z.number().int().positive().max(1_000_000);
const payerFieldsSchema = z
  .object({ name: requirementSchema.optional(), email: requirementSchema.optional(), phone: requirementSchema.optional() })
  .describe("What the payment page asks the payer for. Server defaults: name required, email required, phone off");
const metadataSchema = z.record(z.string().min(1).max(40), z.string().max(500)).refine((m) => Object.keys(m).length <= 20, "at most 20 keys");

const paymentLinkOutputSchema = z.object({
  id: z.string(),
  mode: modeSchema,
  status: statusSchema,
  slug: z.string(),
  url: z.string().optional(),
  title: z.string(),
  description: z.string().optional(),
  amountType: amountTypeSchema,
  amount: z.number().nullable(),
  minAmount: z.number().nullable(),
  maxAmount: z.number().nullable(),
  currency: z.string(),
  payerFields: z.object({ name: requirementSchema, email: requirementSchema, phone: requirementSchema }),
  expiresAt: z.string().nullable(),
  maxPayments: z.number().nullable(),
  paidCount: z.number(),
  createdVia: z.string(),
  deactivatedAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const nullableNum = (n: number | null) => (n === null ? null : num(n));
const nullableText = (v: string | null, max = 64) => (v === null ? null : sanitizeText(v, max));

/** Model-facing shape: an explicit allowlist, every string sanitized. Metadata is deliberately not returned. */
function shapePaymentLink(l: PaymentLink) {
  const url = safeHttpsUrl(l.url);
  const description = l.description ? sanitizeText(l.description, 500) : undefined;
  const deactivatedAt = l.deactivatedAt ? sanitizeText(l.deactivatedAt, 64) : undefined;
  return {
    id: sanitizeText(l.id),
    mode: l.mode,
    status: l.status,
    slug: sanitizeText(l.slug, 64),
    ...(url !== undefined ? { url } : {}),
    title: sanitizeText(l.title, 120),
    ...(description !== undefined ? { description } : {}),
    amountType: l.amountType,
    amount: nullableNum(l.amount),
    minAmount: nullableNum(l.minAmount),
    maxAmount: nullableNum(l.maxAmount),
    currency: sanitizeText(l.currency, 16),
    payerFields: { name: l.payerFields.name, email: l.payerFields.email, phone: l.payerFields.phone },
    expiresAt: nullableText(l.expiresAt),
    maxPayments: nullableNum(l.maxPayments),
    paidCount: num(l.paidCount),
    createdVia: sanitizeText(l.createdVia, 32),
    ...(deactivatedAt !== undefined ? { deactivatedAt } : {}),
    createdAt: sanitizeText(l.createdAt, 64),
    updatedAt: sanitizeText(l.updatedAt, 64),
  };
}
type ShapedLink = ReturnType<typeof shapePaymentLink>;

function priceText(l: ShapedLink): string {
  if (l.amountType === "fixed") return l.amount !== null ? formatMoney(l.amount, l.currency) : "fixed price";
  const min = l.minAmount !== null ? formatMoney(l.minAmount, l.currency) : "?";
  const max = l.maxAmount !== null ? formatMoney(l.maxAmount, l.currency) : "?";
  return `payer chooses ${min} to ${max}`;
}

function linkLine(l: ShapedLink): string {
  const limit = l.maxPayments !== null ? `${l.paidCount}/${l.maxPayments} paid` : `${l.paidCount} paid`;
  return `Payment link ${l.id} (${l.mode}) — ${l.status}, "${l.title}", ${priceText(l)}, ${limit}${l.expiresAt ? `, expires ${l.expiresAt}` : ""}`;
}

function linkLines(l: ShapedLink): string[] {
  const lines = [linkLine(l)];
  if (l.url) lines.push(`Public payment page: ${l.url}`);
  return lines;
}

/**
 * Registers the payment link tools (a reusable public payment page; every payer who pays makes one ordinary
 * charge). Read tools need `charges:read`; write tools need `charges:write` AND the same env gate as every other
 * write tool. The mode comes from the key or OAuth grant, never from an argument. Amount caps apply to the fixed
 * amount and to `maxAmount` of an open link (the most a single payer can be asked for).
 */
export function registerPaymentLinkTools(ctx: BillingToolContext): void {
  const { server, client, scopes, writesAllowed, config, guard, mode, moneyNote, limitNote, retryRule } = ctx;
  const confirmField = (what: string) =>
    z.boolean().describe(`Must be exactly true to ${what} in ${mode} mode; refused otherwise. Advisory: only set it after the user asked for exactly this.`);
  const moneyUnit = "Amounts are integer rupiah (minor unit, no decimals): 25000 means Rp25.000.";
  const modeNote = `The mode (sandbox or live) comes from the API key or OAuth grant, never from an argument; this connection is in ${mode.toUpperCase()} mode, and a sandbox link never moves real money.`;
  const urlNote = "Returns the public payment page URL to share with payers.";

  if (scopes.has("charges:read")) {
    server.registerTool(
      "waffle_get_payment_link",
      {
        title: "Get a payment link",
        description: `Look up a payment link by id: its status, price, limits, how many payers have paid, and its public payment page URL. ${modeNote} ${moneyUnit} 404s if it does not exist, is not this merchant's, or belongs to the other mode.`,
        inputSchema: z.object({ id: idSchema.describe("Payment link id") }),
        outputSchema: paymentLinkOutputSchema,
        annotations: readAnnotations,
      },
      async ({ id }) => {
        try {
          const link = shapePaymentLink(await client.getPaymentLink(id));
          return { content: [{ type: "text", text: wrap(linkLines(link).join("\n")) }], structuredContent: link };
        } catch (err) {
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_list_payment_links",
      {
        title: "List payment links",
        description: `List payment links for this key's mode, newest first, cursor-paginated; optionally filter by status. ${modeNote} ${moneyUnit}`,
        inputSchema: z.object({
          limit: z.number().int().positive().max(100).optional().describe("Default 20, max 100"),
          startingAfter: idSchema.optional().describe("Cursor: the id of the last payment link from a previous page"),
          status: statusSchema.optional(),
        }),
        outputSchema: z.object({ data: z.array(paymentLinkOutputSchema), hasMore: z.boolean() }),
        annotations: readAnnotations,
      },
      async (params) => {
        try {
          const page = await client.listPaymentLinks({
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
            ...(params.startingAfter !== undefined ? { startingAfter: params.startingAfter } : {}),
            ...(params.status !== undefined ? { status: params.status } : {}),
          });
          const shaped = { data: page.data.map(shapePaymentLink), hasMore: page.hasMore === true };
          const text = wrap(
            shaped.data.length > 0
              ? `${shaped.data.length} payment link(s)${shaped.hasMore ? " (more available)" : ""}:\n${shaped.data.map((l) => linkLines(l).join("\n  ")).join("\n")}`
              : "No payment links found.",
          );
          return { content: [{ type: "text", text }], structuredContent: shaped };
        } catch (err) {
          return errorResult(err);
        }
      },
    );
  }

  if (scopes.has("charges:write") && writesAllowed) {
    server.registerTool(
      "waffle_create_payment_link",
      {
        title: "Create a payment link",
        description: `Create a reusable public payment page that any number of payers can open and pay; each payment makes one ordinary charge. Fixed link: give amountType "fixed" and amount. Open link: give amountType "open" with minAmount and maxAmount (the payer enters the price). ${urlNote} ${modeNote} ${moneyUnit} ${moneyNote} ${limitNote} The caps apply to amount, or to maxAmount for an open link. ${retryRule} The link is live and payable immediately, so confirm: true must only be set after the user asked for this exact link.`,
        inputSchema: z.object({
          idempotencyKey: idempotencyKeySchema,
          title: titleSchema,
          description: descriptionSchema.optional(),
          slug: slugSchema.optional().describe("Custom URL slug; omitted means a random one"),
          amountType: amountTypeSchema,
          amount: amountSchema.optional().describe('Integer rupiah; required for "fixed", not allowed for "open"'),
          minAmount: amountSchema.optional().describe('Integer rupiah; required for "open", not allowed for "fixed"'),
          maxAmount: amountSchema.optional().describe('Integer rupiah; required for "open", not allowed for "fixed"'),
          currency: currencySchema.optional().describe('Defaults to "IDR"'),
          payerFields: payerFieldsSchema.optional(),
          expiresAt: rfc3339Schema.optional().describe("RFC 3339 timestamp, in the future; omitted means no expiry"),
          maxPayments: maxPaymentsSchema.optional().describe("Stop accepting payments after this many paid charges; omitted means unlimited"),
          metadata: metadataSchema.optional(),
          confirm: confirmField("create this payment link"),
        }),
        outputSchema: paymentLinkOutputSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async (params) => {
        if (params.confirm !== true) {
          return refusalResult("Refusing to create a payment link without confirm: true. Pass confirm: true once you intend to actually create this public payment page.");
        }
        let capAmount: number;
        if (params.amountType === "fixed") {
          if (params.amount === undefined) return refusalResult('Refused: a "fixed" payment link needs amount.');
          if (params.minAmount !== undefined || params.maxAmount !== undefined) return refusalResult('Refused: minAmount and maxAmount are only for an "open" payment link.');
          capAmount = params.amount;
        } else {
          if (params.minAmount === undefined || params.maxAmount === undefined) return refusalResult('Refused: an "open" payment link needs minAmount and maxAmount.');
          if (params.amount !== undefined) return refusalResult('Refused: amount is only for a "fixed" payment link.');
          if (params.minAmount > params.maxAmount) return refusalResult("Refused: minAmount must not exceed maxAmount.");
          capAmount = params.maxAmount;
        }
        if (!Number.isSafeInteger(capAmount) || capAmount <= 0) return refusalResult("Refused: the payment link amount must be a positive safe integer.");
        if (capAmount > config.maxAmount) {
          return refusalResult(`Refused: ${params.amountType === "open" ? "maxAmount" : "amount"} ${capAmount} exceeds the per-call limit WAFFLE_MCP_MAX_AMOUNT (${config.maxAmount}).`);
        }
        const { idempotencyKey, confirm: _confirm, ...args } = params;
        const begun = guard.begin(idempotencyKey, hashArgs("waffle_create_payment_link", args), capAmount, config.sessionMaxAmount);
        if ("error" in begun) return refusalResult(begun.error);
        try {
          const link = shapePaymentLink(
            await client.createPaymentLink(
              {
                title: params.title,
                amountType: params.amountType,
                ...(params.description !== undefined ? { description: params.description } : {}),
                ...(params.slug !== undefined ? { slug: params.slug } : {}),
                ...(params.amount !== undefined ? { amount: params.amount } : {}),
                ...(params.minAmount !== undefined ? { minAmount: params.minAmount } : {}),
                ...(params.maxAmount !== undefined ? { maxAmount: params.maxAmount } : {}),
                ...(params.currency !== undefined ? { currency: params.currency } : {}),
                ...(params.payerFields !== undefined ? { payerFields: params.payerFields } : {}),
                ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
                ...(params.maxPayments !== undefined ? { maxPayments: params.maxPayments } : {}),
                ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
              },
              idempotencyKey,
            ),
          );
          begun.settle("ok");
          guard.noteLinkCap(link.id, capAmount);
          return { content: [{ type: "text", text: wrap(linkLines(link).join("\n")) }], structuredContent: link };
        } catch (err) {
          begun.settle(definitelyRejected(err) ? "rejected" : "unknown");
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_update_payment_link",
      {
        title: "Update a payment link",
        description: `Change a payment link's title, description, slug, price, payer fields, expiry or payment limit; fields left out stay as they are. expiresAt, maxPayments and metadata set to null remove them. Changing the slug retires the old URL for good, so shared links stop working. amountType cannot change once the link has a paid charge. ${urlNote} ${modeNote} ${moneyUnit} ${limitNote} The per-call cap applies to amount, minAmount and maxAmount, and raising amount or maxAmount above the highest value this session has set for the link counts the increase against the per-session cap (lowering is free). WARNING: setting expiresAt or maxPayments to null REMOVES that limit, so the link can accept payments without end; only do it when the user asked to lift the limit. confirm: true must only be set after the user asked for exactly this change.`,
        inputSchema: z.object({
          id: idSchema.describe("Payment link id"),
          title: titleSchema.optional(),
          description: descriptionSchema.optional(),
          slug: slugSchema.optional(),
          amountType: amountTypeSchema.optional(),
          amount: amountSchema.optional(),
          minAmount: amountSchema.optional(),
          maxAmount: amountSchema.optional(),
          payerFields: payerFieldsSchema.optional(),
          expiresAt: rfc3339Schema.nullable().optional().describe("RFC 3339 timestamp, in the future; null removes the expiry"),
          maxPayments: maxPaymentsSchema.nullable().optional().describe("null removes the limit"),
          metadata: metadataSchema.nullable().optional().describe("Replaces all metadata; null clears it"),
          confirm: confirmField("update this payment link"),
        }),
        outputSchema: paymentLinkOutputSchema,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      },
      async ({ id, confirm, ...changes }) => {
        if (confirm !== true) return refusalResult("Refusing to update a payment link without confirm: true.");
        const patch: UpdatePaymentLinkParams = {
          ...(changes.title !== undefined ? { title: changes.title } : {}),
          ...(changes.description !== undefined ? { description: changes.description } : {}),
          ...(changes.slug !== undefined ? { slug: changes.slug } : {}),
          ...(changes.amountType !== undefined ? { amountType: changes.amountType } : {}),
          ...(changes.amount !== undefined ? { amount: changes.amount } : {}),
          ...(changes.minAmount !== undefined ? { minAmount: changes.minAmount } : {}),
          ...(changes.maxAmount !== undefined ? { maxAmount: changes.maxAmount } : {}),
          ...(changes.payerFields !== undefined ? { payerFields: changes.payerFields } : {}),
          ...(changes.expiresAt !== undefined ? { expiresAt: changes.expiresAt } : {}),
          ...(changes.maxPayments !== undefined ? { maxPayments: changes.maxPayments } : {}),
          ...(changes.metadata !== undefined ? { metadata: changes.metadata } : {}),
        };
        if (Object.keys(patch).length === 0) return refusalResult("Refused: give at least one field to change.");
        for (const [label, v] of [["amount", patch.amount], ["minAmount", patch.minAmount], ["maxAmount", patch.maxAmount]] as const) {
          if (v !== undefined && v > config.maxAmount) {
            return refusalResult(`Refused: ${label} ${v} exceeds the per-call limit WAFFLE_MCP_MAX_AMOUNT (${config.maxAmount}).`);
          }
        }
        if (patch.minAmount !== undefined && patch.maxAmount !== undefined && patch.minAmount > patch.maxAmount) {
          return refusalResult("Refused: minAmount must not exceed maxAmount.");
        }
        // The most one payer can now be asked for. Only an increase over the highest value seen for this link
        // in this session is counted against the session cap, so an update cannot get around it.
        const candidates = [patch.amount, patch.maxAmount].filter((v): v is number => v !== undefined);
        const newCap = candidates.length > 0 ? Math.max(...candidates) : undefined;
        let settle: ((outcome: "ok" | "unknown" | "rejected") => void) | undefined;
        try {
          if (newCap !== undefined) {
            let known = guard.linkCap(id);
            if (known === undefined) {
              // A link created outside this session: learn its current cap from the API.
              const current = await client.getPaymentLink(id);
              known = (current.amountType === "fixed" ? current.amount : current.maxAmount) ?? 0;
              guard.noteLinkCap(id, known);
            }
            const increase = newCap - known;
            if (increase > 0) {
              const begun = guard.begin(`plupd:${id}:${known}:${newCap}`, hashArgs("waffle_update_payment_link", { id, known, newCap }), increase, config.sessionMaxAmount);
              if ("error" in begun) return refusalResult(begun.error);
              settle = begun.settle;
            }
          }
          const link = shapePaymentLink(await client.updatePaymentLink(id, patch));
          settle?.("ok");
          if (newCap !== undefined) guard.noteLinkCap(id, newCap);
          return { content: [{ type: "text", text: wrap(linkLines(link).join("\n")) }], structuredContent: link };
        } catch (err) {
          settle?.(definitelyRejected(err) ? "rejected" : "unknown");
          if (settle && !definitelyRejected(err) && newCap !== undefined) guard.noteLinkCap(id, newCap);
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_deactivate_payment_link",
      {
        title: "Deactivate a payment link",
        description: `Turn a payment link off so its public page stops accepting payments. Payments already made are unaffected, and waffle_activate_payment_link turns it back on. ${modeNote} confirm: true must only be set after the user asked to deactivate this exact link.`,
        inputSchema: z.object({ id: idSchema.describe("Payment link id"), confirm: confirmField("deactivate this payment link") }),
        outputSchema: paymentLinkOutputSchema,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      },
      async ({ id, confirm }) => {
        if (confirm !== true) return refusalResult("Refusing to deactivate a payment link without confirm: true.");
        try {
          const link = shapePaymentLink(await client.deactivatePaymentLink(id));
          return { content: [{ type: "text", text: wrap(linkLines(link).join("\n")) }], structuredContent: link };
        } catch (err) {
          return errorResult(err);
        }
      },
    );

    server.registerTool(
      "waffle_activate_payment_link",
      {
        title: "Activate a payment link",
        description: `Turn a deactivated payment link back on so its public page accepts payments again; refused if the link asks for more than the per-call amount limit. An expired or completed link stays unpayable until its expiry or payment limit is changed. ${urlNote} ${modeNote} confirm: true must only be set after the user asked to activate this exact link.`,
        inputSchema: z.object({ id: idSchema.describe("Payment link id"), confirm: confirmField("activate this payment link") }),
        outputSchema: paymentLinkOutputSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async ({ id, confirm }) => {
        if (confirm !== true) return refusalResult("Refusing to activate a payment link without confirm: true.");
        try {
          // Activating makes the page payable again, so the per-call cap applies to what it asks of a payer now.
          const current = await client.getPaymentLink(id);
          for (const [label, v] of [["amount", current.amount], ["maxAmount", current.maxAmount]] as const) {
            if (v !== null && v > config.maxAmount) {
              return refusalResult(`Refused: this link's ${label} ${v} exceeds the per-call limit WAFFLE_MCP_MAX_AMOUNT (${config.maxAmount}); not activating it.`);
            }
          }
          const link = shapePaymentLink(await client.activatePaymentLink(id));
          return { content: [{ type: "text", text: wrap(linkLines(link).join("\n")) }], structuredContent: link };
        } catch (err) {
          return errorResult(err);
        }
      },
    );
  }
}
