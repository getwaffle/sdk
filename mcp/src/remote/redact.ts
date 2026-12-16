/** Matches anything that looks like a Waffle credential (API key, OAuth access or refresh token). */
const CREDENTIAL = /\bwf_(?:oat|ort|live|sandbox|test)_[A-Za-z0-9._~+/=-]+/g;
const BEARER = /\bBearer\s+[^\s,;"']+/gi;

/**
 * Builds a function that scrubs credentials out of any text before it is logged or returned:
 * the exact secrets this process holds, every token-shaped string, and Bearer values.
 */
export function makeRedactor(secrets: readonly string[]): (text: string) => string {
  const exact = secrets.filter((s) => s.length >= 8);
  return (text: string): string => {
    let out = String(text);
    for (const s of exact) out = out.split(s).join("[redacted]");
    return out.replace(CREDENTIAL, "[redacted]").replace(BEARER, "Bearer [redacted]");
  };
}

export interface Logger {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

/** One JSON object per line on stdout. Every string field passes through the redactor. */
export function makeLogger(redact: (t: string) => string, write: (line: string) => void = (l) => process.stdout.write(l)): Logger {
  const emit = (level: string, msg: string, fields: Record<string, unknown> = {}): void => {
    const safe: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) safe[k] = typeof v === "string" ? redact(v) : v;
    write(`${JSON.stringify({ ts: new Date().toISOString(), level, msg: redact(msg), ...safe })}\n`);
  };
  return {
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
  };
}
