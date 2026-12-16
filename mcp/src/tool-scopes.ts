import type { Scope } from "@getwaffle/sdk";

/**
 * The API key / OAuth scope each tool needs, or `null` when it needs none.
 *
 * This mirrors the `scopes.has(...)` blocks in server.ts and billing-tools.ts (a test checks every registered
 * tool against it). It exists so each tool description can say which scope it uses: without that, a model reading
 * only the tool list guesses, e.g. that invoices, plans and subscriptions are not covered by `charges:write`.
 */
export const TOOL_SCOPES: Readonly<Record<string, Scope | null>> = {
  waffle_whoami: null,
  waffle_healthz: null,
  waffle_list_banks: null,

  waffle_get_charge: "charges:read",
  waffle_list_charges: "charges:read",
  waffle_get_charge_receipt: "charges:read",
  waffle_calculate_fee: "charges:read",
  waffle_get_invoice: "charges:read",
  waffle_list_invoices: "charges:read",
  waffle_get_payment_link: "charges:read",
  waffle_list_payment_links: "charges:read",
  waffle_get_plan: "charges:read",
  waffle_list_plans: "charges:read",
  waffle_get_subscription: "charges:read",
  waffle_list_subscriptions: "charges:read",

  waffle_create_charge: "charges:write",
  waffle_create_invoice: "charges:write",
  waffle_cancel_invoice: "charges:write",
  waffle_create_payment_link: "charges:write",
  waffle_update_payment_link: "charges:write",
  waffle_deactivate_payment_link: "charges:write",
  waffle_activate_payment_link: "charges:write",
  waffle_create_plan: "charges:write",
  waffle_archive_plan: "charges:write",
  waffle_create_subscription: "charges:write",
  waffle_pause_subscription: "charges:write",
  waffle_resume_subscription: "charges:write",
  waffle_cancel_subscription: "charges:write",

  waffle_get_payout: "payouts:read",
  waffle_list_payouts: "payouts:read",
  waffle_get_bank_account: "payouts:read",
  waffle_create_payout: "payouts:write",

  waffle_get_balance: "balance:read",

  waffle_list_events: "events:read",
  waffle_get_event: "events:read",
  waffle_redeliver_event: "events:write",
};

/** The sentence appended to a tool's description. Throws for a tool missing from {@link TOOL_SCOPES}. */
export function scopeNote(tool: string): string {
  if (!Object.prototype.hasOwnProperty.call(TOOL_SCOPES, tool)) {
    throw new Error(`tool-scopes: ${tool} has no entry in TOOL_SCOPES`);
  }
  const scope = TOOL_SCOPES[tool];
  return scope ? `Uses scope ${scope}.` : "Needs no scope.";
}
