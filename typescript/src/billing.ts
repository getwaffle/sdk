import type {
  EventDelivery,
  EventDeliveryAttempt,
  Invoice,
  InvoiceAttempt,
  InvoiceDetail,
  InvoiceEmail,
  InvoiceLineItem,
  IntervalUnit,
  MerchantEvent,
  MerchantEventDetail,
  Mode,
  Plan,
  Subscription,
  SubscriptionDetail,
} from "./types.js";

/** Wire shapes (snake_case) for invoices, plans, subscriptions and events, and their camelCase mappers. */

export interface RawLineItem {
  name: string;
  quantity: number;
  unit_amount: number;
}

export interface RawInvoice {
  id: string;
  number: string;
  template: string;
  mode: Mode;
  livemode: boolean;
  status: Invoice["status"];
  amount: number;
  currency: string;
  customer_name: string;
  customer_email: string;
  description?: string;
  line_items: RawLineItem[] | null;
  due_at: string;
  reminder_offsets_minutes: number[] | null;
  remind_on_due_date: boolean;
  created_by: string;
  created_via: string;
  subscription_id?: string;
  payment_url: string;
  paid_charge_id?: string;
  paid_at?: string;
  cancelled_at?: string;
  expired_at?: string;
  created_at: string;
}

export interface RawInvoiceDetail extends RawInvoice {
  charges: Array<{
    charge_id: string;
    status: string;
    channel?: string;
    amount: number;
    created_at: string;
    paid_at?: string;
  }> | null;
  emails: Array<{
    kind: string;
    slot: string;
    send_at: string;
    status: string;
    sent_at?: string;
  }> | null;
}

export interface RawPlan {
  id: string;
  mode: Mode;
  livemode: boolean;
  name: string;
  description?: string;
  amount: number;
  currency: string;
  interval_unit: IntervalUnit;
  interval_count: number;
  archived_at?: string;
  created_at: string;
}

export interface RawSubscription {
  id: string;
  mode: Mode;
  livemode: boolean;
  status: Subscription["status"];
  plan_id?: string;
  customer_name: string;
  customer_email: string;
  description?: string;
  line_items: RawLineItem[] | null;
  template: string;
  amount: number;
  currency: string;
  interval_unit: IntervalUnit;
  interval_count: number;
  start_date: string;
  end_after_count?: number;
  end_date?: string;
  invoice_due_days: number;
  reminder_offsets_minutes: number[] | null;
  remind_on_due_date: boolean;
  issued_count: number;
  next_invoice_date?: string;
  next_invoice_at?: string;
  issue_error?: string;
  created_by: string;
  created_via: string;
  paused_at?: string;
  cancelled_at?: string;
  completed_at?: string;
  created_at: string;
}

export interface RawSubscriptionDetail extends RawSubscription {
  invoices: RawInvoice[] | null;
}

export interface RawEvent {
  id: string;
  object?: string;
  type: string;
  livemode: boolean;
  created_at: string;
  charge_id: string | null;
  payout_id: string | null;
  delivery: {
    status: string;
    attempts: number;
    last_error: string;
    delivered_at: string | null;
    next_attempt_at: string | null;
  };
}

export interface RawEventDetail extends RawEvent {
  endpoint_url: string;
  data: unknown;
  attempts: Array<{
    attempt_no: number;
    target_url: string;
    http_status: number | null;
    error?: string;
    duration_ms: number;
    attempted_at: string;
    response_snippet: string;
  }> | null;
}

export function lineItemsToWire(items: InvoiceLineItem[]): RawLineItem[] {
  return items.map((i) => ({ name: i.name, quantity: i.quantity, unit_amount: i.unitAmount }));
}

function mapLineItems(items: RawLineItem[] | null | undefined): InvoiceLineItem[] {
  return (items ?? []).map((i) => ({ name: i.name, quantity: i.quantity, unitAmount: i.unit_amount }));
}

export function mapInvoice(raw: RawInvoice): Invoice {
  return {
    id: raw.id,
    number: raw.number,
    template: raw.template,
    mode: raw.mode,
    livemode: raw.livemode,
    status: raw.status,
    amount: raw.amount,
    currency: raw.currency,
    customerName: raw.customer_name,
    customerEmail: raw.customer_email,
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    lineItems: mapLineItems(raw.line_items),
    dueAt: raw.due_at,
    reminderOffsetsMinutes: raw.reminder_offsets_minutes ?? [],
    remindOnDueDate: raw.remind_on_due_date,
    createdBy: raw.created_by,
    createdVia: raw.created_via,
    ...(raw.subscription_id !== undefined ? { subscriptionId: raw.subscription_id } : {}),
    paymentUrl: raw.payment_url,
    ...(raw.paid_charge_id !== undefined ? { paidChargeId: raw.paid_charge_id } : {}),
    ...(raw.paid_at != null ? { paidAt: raw.paid_at } : {}),
    ...(raw.cancelled_at != null ? { cancelledAt: raw.cancelled_at } : {}),
    ...(raw.expired_at != null ? { expiredAt: raw.expired_at } : {}),
    createdAt: raw.created_at,
  };
}

export function mapInvoiceDetail(raw: RawInvoiceDetail): InvoiceDetail {
  const charges: InvoiceAttempt[] = (raw.charges ?? []).map((c) => ({
    chargeId: c.charge_id,
    status: c.status,
    ...(c.channel !== undefined ? { channel: c.channel } : {}),
    amount: c.amount,
    createdAt: c.created_at,
    ...(c.paid_at != null ? { paidAt: c.paid_at } : {}),
  }));
  const emails: InvoiceEmail[] = (raw.emails ?? []).map((e) => ({
    kind: e.kind,
    slot: e.slot,
    sendAt: e.send_at,
    status: e.status,
    ...(e.sent_at != null ? { sentAt: e.sent_at } : {}),
  }));
  return { ...mapInvoice(raw), charges, emails };
}

export function mapPlan(raw: RawPlan): Plan {
  return {
    id: raw.id,
    mode: raw.mode,
    livemode: raw.livemode,
    name: raw.name,
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    amount: raw.amount,
    currency: raw.currency,
    intervalUnit: raw.interval_unit,
    intervalCount: raw.interval_count,
    ...(raw.archived_at != null ? { archivedAt: raw.archived_at } : {}),
    createdAt: raw.created_at,
  };
}

export function mapSubscription(raw: RawSubscription): Subscription {
  return {
    id: raw.id,
    mode: raw.mode,
    livemode: raw.livemode,
    status: raw.status,
    ...(raw.plan_id !== undefined ? { planId: raw.plan_id } : {}),
    customerName: raw.customer_name,
    customerEmail: raw.customer_email,
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    lineItems: mapLineItems(raw.line_items),
    template: raw.template,
    amount: raw.amount,
    currency: raw.currency,
    intervalUnit: raw.interval_unit,
    intervalCount: raw.interval_count,
    startDate: raw.start_date,
    ...(raw.end_after_count !== undefined ? { endAfterCount: raw.end_after_count } : {}),
    ...(raw.end_date !== undefined ? { endDate: raw.end_date } : {}),
    invoiceDueDays: raw.invoice_due_days,
    reminderOffsetsMinutes: raw.reminder_offsets_minutes ?? [],
    remindOnDueDate: raw.remind_on_due_date,
    issuedCount: raw.issued_count,
    ...(raw.next_invoice_date !== undefined ? { nextInvoiceDate: raw.next_invoice_date } : {}),
    ...(raw.next_invoice_at != null ? { nextInvoiceAt: raw.next_invoice_at } : {}),
    ...(raw.issue_error !== undefined ? { issueError: raw.issue_error } : {}),
    createdBy: raw.created_by,
    createdVia: raw.created_via,
    ...(raw.paused_at != null ? { pausedAt: raw.paused_at } : {}),
    ...(raw.cancelled_at != null ? { cancelledAt: raw.cancelled_at } : {}),
    ...(raw.completed_at != null ? { completedAt: raw.completed_at } : {}),
    createdAt: raw.created_at,
  };
}

export function mapSubscriptionDetail(raw: RawSubscriptionDetail): SubscriptionDetail {
  return { ...mapSubscription(raw), invoices: (raw.invoices ?? []).map(mapInvoice) };
}

export function mapEvent(raw: RawEvent): MerchantEvent {
  const delivery: EventDelivery = {
    status: raw.delivery.status,
    attempts: raw.delivery.attempts,
    lastError: raw.delivery.last_error,
    deliveredAt: raw.delivery.delivered_at ?? null,
    nextAttemptAt: raw.delivery.next_attempt_at ?? null,
  };
  return {
    id: raw.id,
    type: raw.type,
    livemode: raw.livemode,
    createdAt: raw.created_at,
    chargeId: raw.charge_id ?? null,
    payoutId: raw.payout_id ?? null,
    delivery,
  };
}

export function mapEventDetail(raw: RawEventDetail): MerchantEventDetail {
  const attempts: EventDeliveryAttempt[] = (raw.attempts ?? []).map((a) => ({
    attemptNo: a.attempt_no,
    targetUrl: a.target_url,
    httpStatus: a.http_status ?? null,
    ...(a.error !== undefined ? { error: a.error } : {}),
    durationMs: a.duration_ms,
    attemptedAt: a.attempted_at,
    responseSnippet: a.response_snippet,
  }));
  return { ...mapEvent(raw), endpointUrl: raw.endpoint_url, data: raw.data, attempts };
}
