import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { WaffleClient } from "./client.js";
import { WaffleError, WaffleValidationError } from "./errors.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const rawLink = {
  id: "7c1f0f6e-0000-4000-8000-000000000001",
  mode: "sandbox",
  livemode: false,
  status: "active",
  slug: "kopi-susu",
  url: "https://getwaffle.id/l/kopi-susu",
  title: "Kopi susu",
  description: "Satu gelas",
  metadata: { sku: "ks-1" },
  amount_type: "fixed",
  amount: 25000,
  min_amount: null,
  max_amount: null,
  currency: "IDR",
  payer_fields: { name: "required", email: "required", phone: "off" },
  expires_at: null,
  max_payments: null,
  paid_count: 0,
  created_by: "API",
  created_via: "api",
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
};

describe("payment links", () => {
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

  it("createPaymentLink sends snake_case with an Idempotency-Key and maps the response", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, rawLink));
    const link = await client.createPaymentLink(
      {
        title: "Kopi susu",
        amountType: "fixed",
        amount: 25000,
        slug: "kopi-susu",
        payerFields: { phone: "optional" },
        maxPayments: 10,
        metadata: { sku: "ks-1" },
      },
      "idem-link-0001",
    );
    const { url, init, headers } = call();
    expect(url).toBe("https://api.getwaffle.id/v1/payment-links");
    expect(init.method).toBe("POST");
    expect(headers["Idempotency-Key"]).toBe("idem-link-0001");
    expect(JSON.parse(init.body as string)).toEqual({
      title: "Kopi susu",
      amount_type: "fixed",
      amount: 25000,
      slug: "kopi-susu",
      payer_fields: { phone: "optional" },
      max_payments: 10,
      metadata: { sku: "ks-1" },
    });
    expect(link).toMatchObject({
      id: rawLink.id,
      url: "https://getwaffle.id/l/kopi-susu",
      amountType: "fixed",
      amount: 25000,
      minAmount: null,
      maxAmount: null,
      payerFields: { name: "required", email: "required", phone: "off" },
      expiresAt: null,
      maxPayments: null,
      paidCount: 0,
      livemode: false,
    });
  });

  it("createPaymentLink generates an idempotency key when none is given and never sends a mode", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, rawLink));
    await client.createPaymentLink({ title: "T", amountType: "open", minAmount: 1000, maxAmount: 500000 });
    const { headers, init } = call();
    expect(headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toEqual({ title: "T", amount_type: "open", min_amount: 1000, max_amount: 500000 });
    expect(body).not.toHaveProperty("mode");
  });

  it("rejects fractional, zero and unsafe amounts and bad idempotency keys before any request", async () => {
    await expect(client.createPaymentLink({ title: "T", amountType: "fixed", amount: 10.5 })).rejects.toBeInstanceOf(WaffleValidationError);
    await expect(client.createPaymentLink({ title: "T", amountType: "fixed", amount: 0 })).rejects.toBeInstanceOf(WaffleValidationError);
    await expect(client.createPaymentLink({ title: "T", amountType: "open", minAmount: 1, maxAmount: 2 ** 60 })).rejects.toBeInstanceOf(WaffleValidationError);
    await expect(client.createPaymentLink({ title: "T", amountType: "fixed", amount: 1000 }, "bad key!")).rejects.toBeInstanceOf(WaffleValidationError);
    await expect(client.updatePaymentLink("x", { amount: 1.5 })).rejects.toBeInstanceOf(WaffleValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("getPaymentLink maps open amounts and optional fields", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        ...rawLink,
        description: undefined,
        metadata: null,
        amount_type: "open",
        amount: null,
        min_amount: 1000,
        max_amount: 500000,
        status: "inactive",
        deactivated_at: "2026-12-02T00:00:00Z",
        expires_at: "2027-01-01T00:00:00Z",
        max_payments: 5,
      }),
    );
    const link = await client.getPaymentLink("a/b");
    expect(call().url).toBe("https://api.getwaffle.id/v1/payment-links/a%2Fb");
    expect(call().init.method).toBe("GET");
    expect(link).toMatchObject({
      amountType: "open",
      amount: null,
      minAmount: 1000,
      maxAmount: 500000,
      metadata: {},
      status: "inactive",
      deactivatedAt: "2026-12-02T00:00:00Z",
      expiresAt: "2027-01-01T00:00:00Z",
      maxPayments: 5,
    });
    expect(link).not.toHaveProperty("description");
  });

  it("listPaymentLinks builds the cursor query and maps has_more", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: [rawLink], has_more: true }));
    const page = await client.listPaymentLinks({ limit: 5, startingAfter: "abc", status: "active" });
    expect(call().url).toBe("https://api.getwaffle.id/v1/payment-links?limit=5&starting_after=abc&status=active");
    expect(page.hasMore).toBe(true);
    expect(page.data[0]?.slug).toBe("kopi-susu");

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: [], has_more: false }));
    await client.listPaymentLinks();
    expect(call(1).url).toBe("https://api.getwaffle.id/v1/payment-links");
  });

  it("updatePaymentLink PATCHes only the given fields and sends null to clear limits", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, rawLink));
    await client.updatePaymentLink("lnk_1", { title: "Baru", expiresAt: null, maxPayments: null, metadata: null, payerFields: { email: "optional" } });
    const { url, init, headers } = call();
    expect(url).toBe("https://api.getwaffle.id/v1/payment-links/lnk_1");
    expect(init.method).toBe("PATCH");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["Idempotency-Key"]).toBeUndefined();
    expect(JSON.parse(init.body as string)).toEqual({
      title: "Baru",
      expires_at: null,
      max_payments: null,
      metadata: null,
      payer_fields: { email: "optional" },
    });
  });

  it("activates and deactivates with POST and no body", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { ...rawLink, status: "inactive" }));
    const off = await client.deactivatePaymentLink("lnk_1");
    expect(call().url).toBe("https://api.getwaffle.id/v1/payment-links/lnk_1/deactivate");
    expect(call().init.method).toBe("POST");
    expect(call().init.body).toBeUndefined();
    expect(off.status).toBe("inactive");

    fetchMock.mockResolvedValueOnce(jsonResponse(200, rawLink));
    const on = await client.activatePaymentLink("lnk_1");
    expect(call(1).url).toBe("https://api.getwaffle.id/v1/payment-links/lnk_1/activate");
    expect(on.status).toBe("active");
  });

  it("surfaces API errors as WaffleError with the status", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { error: "slug sudah dipakai", code: "payment_link_slug_taken" }));
    const err = await client.updatePaymentLink("lnk_1", { slug: "kopi" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WaffleError);
    expect((err as WaffleError).status).toBe(409);
  });

  it("refuses ids that would collapse in a URL (. and ..) in every id-taking method, before any request", async () => {
    const calls: Array<() => Promise<unknown>> = [];
    for (const id of [".", "..", "...", ""]) {
      calls.push(
        () => client.getPaymentLink(id),
        () => client.updatePaymentLink(id, { title: "x" }),
        () => client.activatePaymentLink(id),
        () => client.deactivatePaymentLink(id),
        () => client.getCharge(id),
        () => client.getChargeReceipt(id),
        () => client.getPayout(id),
        () => client.getPayoutReceipt(id),
        () => client.getInvoice(id),
        () => client.cancelInvoice(id),
        () => client.getPlan(id),
        () => client.archivePlan(id),
        () => client.getSubscription(id),
        () => client.pauseSubscription(id),
        () => client.resumeSubscription(id),
        () => client.cancelSubscription(id),
        () => client.getEvent(id),
        () => client.redeliverEvent(id),
      );
    }
    for (const c of calls) await expect(c()).rejects.toBeInstanceOf(WaffleValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still accepts ordinary ids, including ones containing dots", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, rawLink));
    await client.getPaymentLink("a.b");
    expect(call().url).toBe("https://api.getwaffle.id/v1/payment-links/a.b");
  });
});
