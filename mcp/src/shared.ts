import { WaffleError } from "@getwaffle/sdk";
import * as z from "zod/v4";
import { MAX_ERROR_TEXT, UNTRUSTED_PREFACE, sanitizeText } from "./safety.js";

// Helpers shared by server.ts and billing-tools.ts.

export const modeSchema = z.enum(["live", "sandbox"]);

export const idSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.:-]+$/, "must contain only letters, digits and _ . : -")
  .refine((v) => !/^\.+$/.test(v), "must not be made only of dots");
export const currencySchema = z.string().regex(/^[A-Z]{3}$/, "must be a 3-letter uppercase currency code, e.g. IDR");
export const amountSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const dateSchema = z
  .string()
  .max(40)
  .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2}))?$/, "must be RFC3339 or YYYY-MM-DD")
  .refine((v) => !Number.isNaN(Date.parse(v)), "not a valid date");
export const rfc3339Schema = z
  .string()
  .max(40)
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/, "must be an RFC 3339 timestamp, e.g. 2026-12-31T00:00:00+07:00")
  .refine((v) => !Number.isNaN(Date.parse(v)), "not a valid timestamp");
export const idempotencyKeySchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/, "must contain only letters, digits and _ . : -")
  .describe(
    "REQUIRED. A unique key (8-128 chars, letters/digits/._:-) that you generate ONCE per intended operation. On ANY error, timeout or uncertainty, retry with the SAME key and the SAME arguments; NEVER invent a new key for the same intended operation (that creates a duplicate). Use a new key only for a genuinely new operation the user asked for.",
  );
/** An ordinary tool-error result: content the model reads and can react to, never a thrown protocol error. The message is API-originated, so it is sanitized and truncated. */
export function errorResult(err: unknown): { content: [{ type: "text"; text: string }]; isError: true } {
  const text =
    err instanceof WaffleError
      ? `${UNTRUSTED_PREFACE}\nWaffle API error (HTTP ${Number.isFinite(err.status) ? err.status : 0}): ${sanitizeText(err.message, MAX_ERROR_TEXT)}`
      : sanitizeText(err instanceof Error ? err.message : String(err), MAX_ERROR_TEXT);
  return { content: [{ type: "text", text }], isError: true };
}

/** Prefixes tool text that carries API-originated data with the untrusted-data notice. */
export function wrap(text: string): string {
  return `${UNTRUSTED_PREFACE}\n${text}`;
}


export function num(n: unknown): number {
  return typeof n === "number" && Number.isFinite(n) ? n : 0;
}

/** A hand-built tool-error result for a rejection that never touches the API (e.g. a missing `confirm: true`). */
export function refusalResult(text: string): { content: [{ type: "text"; text: string }]; isError: true } {
  return { content: [{ type: "text", text }], isError: true };
}

/** Whether a failed write definitely did not happen (so its amount can be released from the session total). */
export function definitelyRejected(err: unknown): boolean {
  return err instanceof WaffleError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 409;
}

