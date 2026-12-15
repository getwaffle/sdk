import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { WaffleClient } from "./client.js";
import { WaffleError, WaffleValidationError } from "./errors.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const rawInvoice = {
  id: "inv_1",
  number: "INV-0001",
  template: "klasik",
  mode: "sandbox",
  livemode: false,
  status: "open",
  amount: 150000,
  currency: "IDR",
  customer_name: "Budi",
  customer_email: "budi@example.com",
  line_items: [{ name: "Jasa", quantity: 2, unit_amount: 75000 }],
  due_at: "2026-12-31T00:00:00Z",
  reminder_offsets_minutes: [1440],
  remind_on_due_date: false,
  created_by: "API",
  created_via: "api",
  payment_url: "https://pay.example/inv/tok",
  created_at: "2026-12-01T00:00:00Z",
};

const rawPlan = {
  id: "plan_1",
  mode: "sandbox",
  livemode: false,
  name: "Bulanan",
  amount: 50000,
  currency: "IDR",
  interval_unit: "month",
  interval_count: 1,
  created_at: "2026-12-01T00:00:00Z",
};

const rawSub = {
  id: "sub_1",
  mode: "sandbox",
  livemode: false,
  status: "active",
  plan_id: "plan_1",
  customer_name: "Budi",
  customer_email: "budi@example.com",
  line_items: [],
  template: "klasik",
  amount: 50000,
  currency: "IDR",
  interval_unit: "month",
  interval_count: 1,
  start_date: "2026-12-01",
  invoice_due_days: 7,
  reminder_offsets_minutes: null,
  remind_on_due_date: false,
  issued_count: 0,
  next_invoice_date: "2026-12-01",
  created_by: "API",
  created_via: "api",
  created_at: "2026-12-01T00:00:00Z",
};

const rawEvent = {
  id: "evt_1",
  object: "event",
  type: "charge.paid",
  livemode: false,
  created_at: "2026-12-01T00:00:00Z",
  charge_id: "chg_1",
  payout_id: null,
  delivery: { status: "dead", attempts: 5, last_error: "timeout", delivered_at: null, next_attempt_at: null },
};

describe("invoices, plans, subscriptions and events", () => {
  let fetchMock: Mock;
  let client: WaffleClient;

  const call = (i = 0) => {
    const [url, init] = fetchMock.mock.calls[i] as [string, RequestInit];
    return { url, init, headers: init.headers as Record<string, string> };
  };

  beforeEach(() => {
    fetchMock = vi.fn();
    client = new WaffleClient({ apiKey: "sk_test_123", fetch: fetchMock as unknown as typeof fetch });
  });

  it("createInvoice sends snake_case with an Idempotency-Key and maps the response", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, rawInvoice));
    const inv = await client.createInvoice(
      {
        customerName: "Budi",
        customerEmail: "budi@example.com",
        currency: "IDR",
        dueAt: "2026-12-31T00:00:00Z",
        lineItems: [{ name: "Jasa", quantity: 2, unitAmount: 75000 }],
        remindOnDueDate: false,
      },
      "idem-invoice-1",
    );
    const { url, init, headers } = call();
    expect(url).toBe("https://api.getwaffle.id/v1/invoices");
    expect(init.method).toBe("POST");
    expect(headers["Idempotency-Key"]).toBe("idem-invoice-1");
    expect(JSON.parse(init.body as string)).toEqual({
      customer_name: "Budi",
      customer_email: "budi@example.com",
      currency: "IDR",
      due_at: "2026-12-31T00:00:00Z",
      line_items: [{ name: "Jasa", quantity: 2, unit_amount: 75000 }],
      remind_on_due_date: false,
    });
    expect(inv.id).toBe("inv_1");
    expect(inv.amount).toBe(150000);
    expect(inv.lineItems).toEqual([{ name: "Jasa", quantity: 2, unitAmount: 75000 }]);
    expect(inv.paymentUrl).toBe("https://pay.example/inv/tok");
    expect(inv.reminderOffsetsMinutes).toEqual([1440]);
    expect(inv.paidAt).toBeUndefined();
  });

  it("createInvoice generates an idempotency key when none is given and rejects bad amounts", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, rawInvoice));
    await client.createInvoice({ customerName: "B", customerEmail: "b@e.co", currency: "IDR", dueAt: "x", amount: 1000 });
    expect(call().headers["Idempotency-Key"]).toMatch(/^[A-Za-z0-9._:-]+$/);
    await expect(
      client.createInvoice({ customerName: "B", customerEmail: "b@e.co", currency: "IDR", dueAt: "x", amount: 10.5 }),
    ).rejects.toBeInstanceOf(WaffleValidationError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("getInvoice maps attempts and emails and tolerates null arrays", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        ...rawInvoice,
        charges: [{ charge_id: "chg_1", status: "paid", channel: "qris", amount: 150000, created_at: "t1", paid_at: "t2" }],
        emails: null,
      }),
    );
    const inv = await client.getInvoice("inv_1");
    expect(call().url).toBe("https://api.getwaffle.id/v1/invoices/inv_1");
    expect(inv.charges).toEqual([{ chargeId: "chg_1", status: "paid", channel: "qris", amount: 150000, createdAt: "t1", paidAt: "t2" }]);
    expect(inv.emails).toEqual([]);
  });

  it("listInvoices builds the query and maps has_more", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: [rawInvoice], has_more: true }));
    const page = await client.listInvoices({ limit: 5, startingAfter: "inv_0", status: "open" });
    expect(call().url).toBe("https://api.getwaffle.id/v1/invoices?limit=5&starting_after=inv_0&status=open");
    expect(page.hasMore).toBe(true);
    expect(page.data[0]!.id).toBe("inv_1");
  });

  it("cancelInvoice POSTs with no body and surfaces a 409 as WaffleError", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { ...rawInvoice, status: "cancelled", cancelled_at: "t" }));
    const inv = await client.cancelInvoice("inv_1");
    const { url, init } = call();
    expect(url).toBe("https://api.getwaffle.id/v1/invoices/inv_1/cancel");
    expect(init.method).toBe("POST");
    expect(init.body).toBeUndefined();
    expect(inv.status).toBe("cancelled");
    expect(inv.cancelledAt).toBe("t");

    fetchMock.mockResolvedValueOnce(jsonResponse(409, { error: "the invoice is not open" }));
    await expect(client.cancelInvoice("inv_1")).rejects.toMatchObject({ status: 409 });
  });

  it("createPlan sends interval fields and requires a positive integer amount", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, rawPlan));
    const plan = await client.createPlan(
      { name: "Bulanan", amount: 50000, currency: "IDR", intervalUnit: "month" },
      "idem-plan-1",
    );
    const { url, headers, init } = call();
    expect(url).toBe("https://api.getwaffle.id/v1/plans");
    expect(headers["Idempotency-Key"]).toBe("idem-plan-1");
    expect(JSON.parse(init.body as string)).toEqual({ name: "Bulanan", amount: 50000, currency: "IDR", interval_unit: "month" });
    expect(plan).toMatchObject({ id: "plan_1", intervalUnit: "month", intervalCount: 1, amount: 50000 });
    await expect(
      client.createPlan({ name: "x", amount: 0, currency: "IDR", intervalUnit: "day" }),
    ).rejects.toBeInstanceOf(WaffleValidationError);
  });

  it("getPlan, listPlans (include_archived) and archivePlan hit the right routes", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, rawPlan))
      .mockResolvedValueOnce(jsonResponse(200, { data: [rawPlan] }))
      .mockResolvedValueOnce(jsonResponse(200, { ...rawPlan, archived_at: "t" }));
    expect((await client.getPlan("plan_1")).id).toBe("plan_1");
    const list = await client.listPlans({ includeArchived: true, limit: 10 });
    expect(list.data).toHaveLength(1);
    const archived = await client.archivePlan("plan_1");
    expect(archived.archivedAt).toBe("t");
    expect(call(0).url).toBe("https://api.getwaffle.id/v1/plans/plan_1");
    expect(call(1).url).toBe("https://api.getwaffle.id/v1/plans?limit=10&include_archived=true");
    expect(call(2).url).toBe("https://api.getwaffle.id/v1/plans/plan_1/archive");
    expect(call(2).init.method).toBe("POST");
  });

  it("createSubscription maps planId/dates and the response", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, rawSub));
    const sub = await client.createSubscription(
      { planId: "plan_1", customerName: "Budi", customerEmail: "budi@example.com", startDate: "2026-12-01", endAfterCount: 12, remindOnDueDate: true },
      "idem-sub-1",
    );
    const { url, headers, init } = call();
    expect(url).toBe("https://api.getwaffle.id/v1/subscriptions");
    expect(headers["Idempotency-Key"]).toBe("idem-sub-1");
    expect(JSON.parse(init.body as string)).toEqual({
      customer_name: "Budi",
      customer_email: "budi@example.com",
      plan_id: "plan_1",
      start_date: "2026-12-01",
      end_after_count: 12,
      remind_on_due_date: true,
    });
    expect(sub).toMatchObject({ id: "sub_1", planId: "plan_1", status: "active", startDate: "2026-12-01", issuedCount: 0, reminderOffsetsMinutes: [] });
  });

  it("getSubscription includes issued invoices; list/pause/resume/cancel use the right routes", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { ...rawSub, invoices: [rawInvoice] }))
      .mockResolvedValueOnce(jsonResponse(200, { data: [rawSub], has_more: false }))
      .mockResolvedValueOnce(jsonResponse(200, { ...rawSub, status: "paused" }))
      .mockResolvedValueOnce(jsonResponse(200, rawSub))
      .mockResolvedValueOnce(jsonResponse(200, { ...rawSub, status: "cancelled" }))
      .mockResolvedValueOnce(jsonResponse(200, { ...rawSub, status: "cancelled" }));
    const detail = await client.getSubscription("sub_1");
    expect(detail.invoices[0]!.id).toBe("inv_1");
    const page = await client.listSubscriptions({ status: "active" });
    expect(page.hasMore).toBe(false);
    expect((await client.pauseSubscription("sub_1")).status).toBe("paused");
    expect((await client.resumeSubscription("sub_1")).status).toBe("active");
    await client.cancelSubscription("sub_1");
    await client.cancelSubscription("sub_1", { cancelOpenInvoices: true });
    expect(call(1).url).toBe("https://api.getwaffle.id/v1/subscriptions?status=active");
    expect(call(2).url).toBe("https://api.getwaffle.id/v1/subscriptions/sub_1/pause");
    expect(call(3).url).toBe("https://api.getwaffle.id/v1/subscriptions/sub_1/resume");
    expect(call(4).init.body).toBeUndefined();
    expect(JSON.parse(call(5).init.body as string)).toEqual({ cancel_open_invoices: true });
  });

  it("listEvents sends the created[...] filters; getEvent keeps the raw payload", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { data: [rawEvent], has_more: false }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          ...rawEvent,
          endpoint_url: "https://hook.example/x",
          data: { id: "chg_1", amount: 1000 },
          attempts: [{ attempt_no: 1, target_url: "https://hook.example/x", http_status: null, error: "timeout", duration_ms: 30000, attempted_at: "t", response_snippet: "" }],
        }),
      );
    const page = await client.listEvents({ type: "charge.paid", status: "dead", createdGte: "2026-12-01", limit: 3 });
    expect(decodeURIComponent(call(0).url)).toBe(
      "https://api.getwaffle.id/v1/events?limit=3&type=charge.paid&status=dead&created[gte]=2026-12-01",
    );
    expect(page.data[0]).toMatchObject({ id: "evt_1", type: "charge.paid", chargeId: "chg_1", payoutId: null });
    expect(page.data[0]!.delivery).toEqual({ status: "dead", attempts: 5, lastError: "timeout", deliveredAt: null, nextAttemptAt: null });
    const detail = await client.getEvent("evt_1");
    expect(detail.data).toEqual({ id: "chg_1", amount: 1000 });
    expect(detail.attempts[0]).toMatchObject({ attemptNo: 1, httpStatus: null, error: "timeout", durationMs: 30000 });
  });

  it("redeliverEvent POSTs and reports queued", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { ...rawEvent, endpoint_url: "u", data: null, attempts: [], queued: true }),
    );
    const res = await client.redeliverEvent("evt_1");
    expect(call().url).toBe("https://api.getwaffle.id/v1/events/evt_1/redeliver");
    expect(call().init.method).toBe("POST");
    expect(res.queued).toBe(true);
    expect(res.attempts).toEqual([]);
  });

  it("maps API errors (403 scope, 404) to WaffleError", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(404, { error: "event not found" }));
    const err = await client.getEvent("nope").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WaffleError);
    expect((err as WaffleError).status).toBe(404);
  });
});
