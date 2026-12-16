import { BlockList, isIP } from "node:net";

/** Normalises an address: strips an IPv4-mapped IPv6 prefix and an IPv6 zone. Returns undefined when it is not an IP. */
export function normalizeIp(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let ip = raw.trim();
  const pct = ip.indexOf("%");
  if (pct >= 0) ip = ip.slice(0, pct);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped?.[1]) ip = mapped[1];
  return isIP(ip) ? ip.toLowerCase() : undefined;
}

/** Builds a matcher from CIDRs or bare IPs. Throws on a malformed entry. */
export function buildProxyMatcher(entries: readonly string[]): (ip: string) => boolean {
  const list = new BlockList();
  for (const e of entries) {
    const [addr, prefixRaw] = e.split("/");
    const ip = normalizeIp(addr);
    if (ip === undefined || (prefixRaw !== undefined && !/^\d{1,3}$/.test(prefixRaw))) {
      throw new Error("waffle-mcp-http: MCP_TRUSTED_PROXY_CIDRS holds an invalid entry");
    }
    const fam = isIP(ip) === 4 ? "ipv4" : "ipv6";
    const max = fam === "ipv4" ? 32 : 128;
    const prefix = prefixRaw === undefined ? max : Number(prefixRaw);
    if (prefix > max) throw new Error("waffle-mcp-http: MCP_TRUSTED_PROXY_CIDRS holds an invalid prefix length");
    list.addSubnet(ip, prefix, fam);
  }
  return (ip) => {
    const n = normalizeIp(ip);
    return n !== undefined && list.check(n, isIP(n) === 4 ? "ipv4" : "ipv6");
  };
}

/**
 * The caller's address. `X-Forwarded-For` is honoured only when the TCP peer is a trusted proxy, and then
 * the chain is walked from the right: the first address that is not itself a trusted proxy is the client
 * (anything to its left is attacker-controlled). Falls back to the TCP peer.
 */
export function clientIp(peer: string | undefined, xff: string | string[] | undefined, isTrusted: (ip: string) => boolean): string {
  const p = normalizeIp(peer) ?? "unknown";
  if (p === "unknown" || !isTrusted(p) || xff === undefined) return p;
  const chain = (Array.isArray(xff) ? xff.join(",") : xff).split(",");
  for (let i = chain.length - 1; i >= 0; i--) {
    const ip = normalizeIp(chain[i]);
    if (ip === undefined) return p; // garbage in the chain: do not trust any of it
    if (!isTrusted(ip)) return ip;
  }
  return p;
}
