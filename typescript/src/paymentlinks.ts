import type {
  CreatePaymentLinkParams,
  Mode,
  PayerFieldRequirement,
  PaymentLink,
  PaymentLinkAmountType,
  PaymentLinkPayerFields,
  PaymentLinkStatus,
  UpdatePaymentLinkParams,
} from "./types.js";

/** Wire shape (snake_case) of a payment link, its camelCase mapper, and the request-body builders. */

export interface RawPaymentLink {
  id: string;
  mode: Mode;
  livemode: boolean;
  status: PaymentLinkStatus;
  slug: string;
  url: string;
  title: string;
  description?: string;
  metadata: Record<string, string> | null;
  amount_type: PaymentLinkAmountType;
  amount: number | null;
  min_amount: number | null;
  max_amount: number | null;
  currency: string;
  payer_fields: { name: PayerFieldRequirement; email: PayerFieldRequirement; phone: PayerFieldRequirement };
  expires_at: string | null;
  max_payments: number | null;
  paid_count: number;
  created_by: string;
  created_via: string;
  deactivated_at?: string | null;
  created_at: string;
  updated_at: string;
}

export function mapPaymentLink(raw: RawPaymentLink): PaymentLink {
  return {
    id: raw.id,
    mode: raw.mode,
    livemode: raw.livemode,
    status: raw.status,
    slug: raw.slug,
    url: raw.url,
    title: raw.title,
    ...(raw.description !== undefined && raw.description !== "" ? { description: raw.description } : {}),
    metadata: raw.metadata ?? {},
    amountType: raw.amount_type,
    amount: raw.amount ?? null,
    minAmount: raw.min_amount ?? null,
    maxAmount: raw.max_amount ?? null,
    currency: raw.currency,
    payerFields: raw.payer_fields,
    expiresAt: raw.expires_at ?? null,
    maxPayments: raw.max_payments ?? null,
    paidCount: raw.paid_count,
    createdBy: raw.created_by,
    createdVia: raw.created_via,
    ...(raw.deactivated_at != null ? { deactivatedAt: raw.deactivated_at } : {}),
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

function payerFieldsToWire(f: PaymentLinkPayerFields): Record<string, string> {
  const out: Record<string, string> = {};
  if (f.name !== undefined) out["name"] = f.name;
  if (f.email !== undefined) out["email"] = f.email;
  if (f.phone !== undefined) out["phone"] = f.phone;
  return out;
}

export function createPaymentLinkBody(p: CreatePaymentLinkParams): Record<string, unknown> {
  const body: Record<string, unknown> = { title: p.title, amount_type: p.amountType };
  if (p.description !== undefined) body["description"] = p.description;
  if (p.slug !== undefined) body["slug"] = p.slug;
  if (p.amount !== undefined) body["amount"] = p.amount;
  if (p.minAmount !== undefined) body["min_amount"] = p.minAmount;
  if (p.maxAmount !== undefined) body["max_amount"] = p.maxAmount;
  if (p.currency !== undefined) body["currency"] = p.currency;
  if (p.payerFields !== undefined) body["payer_fields"] = payerFieldsToWire(p.payerFields);
  if (p.expiresAt !== undefined) body["expires_at"] = p.expiresAt;
  if (p.maxPayments !== undefined) body["max_payments"] = p.maxPayments;
  if (p.metadata !== undefined) body["metadata"] = p.metadata;
  return body;
}

export function updatePaymentLinkBody(p: UpdatePaymentLinkParams): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (p.title !== undefined) body["title"] = p.title;
  if (p.description !== undefined) body["description"] = p.description;
  if (p.slug !== undefined) body["slug"] = p.slug;
  if (p.amountType !== undefined) body["amount_type"] = p.amountType;
  if (p.amount !== undefined) body["amount"] = p.amount;
  if (p.minAmount !== undefined) body["min_amount"] = p.minAmount;
  if (p.maxAmount !== undefined) body["max_amount"] = p.maxAmount;
  if (p.payerFields !== undefined) body["payer_fields"] = payerFieldsToWire(p.payerFields);
  if (p.expiresAt !== undefined) body["expires_at"] = p.expiresAt;
  if (p.maxPayments !== undefined) body["max_payments"] = p.maxPayments;
  if (p.metadata !== undefined) body["metadata"] = p.metadata;
  return body;
}
