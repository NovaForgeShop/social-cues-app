import dns from "node:dns/promises";
import net from "node:net";

const blockedHostnames = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata.google.com",
  "metadata",
  "instance-data"
]);

function cleanText(value = "", max = 500) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

export function oauthTestOverrideEnabled() {
  return process.env.SOCIAL_CUES_OAUTH_TEST_OVERRIDE === "1";
}

function ipv4ToInt(ip) {
  return ip.split(".").reduce((sum, octet) => (sum << 8) + Number(octet), 0) >>> 0;
}

function ipv4InCidr(ip, cidr, bits) {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(cidr) & mask);
}

function expandIpv6(address = "") {
  let ip = String(address || "").trim().toLowerCase();
  const dotted = ip.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const octets = dotted[2].split(".").map(Number);
    ip = `${dotted[1]}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (head.some(part => !part) || tail.some(part => !part)) return null;
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  return [...head, ...Array(Math.max(0, fill)).fill("0"), ...tail].map(part => part.padStart(4, "0"));
}

function ipv4FromHextets(high, low) {
  const hi = Number.parseInt(high, 16);
  const lo = Number.parseInt(low, 16);
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

export function isPrivateOrReservedIp(address = "") {
  const ip = String(address || "").trim().toLowerCase();
  if (!ip) return true;
  if (net.isIP(ip) === 4) {
    return ipv4InCidr(ip, "0.0.0.0", 8)
      || ipv4InCidr(ip, "10.0.0.0", 8)
      || ipv4InCidr(ip, "100.64.0.0", 10)
      || ipv4InCidr(ip, "127.0.0.0", 8)
      || ipv4InCidr(ip, "169.254.0.0", 16)
      || ipv4InCidr(ip, "172.16.0.0", 12)
      || ipv4InCidr(ip, "192.0.0.0", 24)
      || ipv4InCidr(ip, "192.0.2.0", 24)
      || ipv4InCidr(ip, "192.168.0.0", 16)
      || ipv4InCidr(ip, "198.18.0.0", 15)
      || ipv4InCidr(ip, "198.51.100.0", 24)
      || ipv4InCidr(ip, "203.0.113.0", 24)
      || ipv4InCidr(ip, "224.0.0.0", 4)
      || ipv4InCidr(ip, "240.0.0.0", 4)
      || ip === "255.255.255.255";
  }
  if (net.isIP(ip) === 6) {
    const groups = expandIpv6(ip);
    if (!groups) return true;
    if (groups.every(part => part === "0000")) return true;
    if (groups.slice(0, 7).every(part => part === "0000") && groups[7] === "0001") return true;
    const first = Number.parseInt(groups[0], 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
    if ((first & 0xff00) === 0xff00) return true; // multicast
    if (groups[0] === "0064" && groups[1] === "ff9b" && groups.slice(2, 6).every(part => part === "0000")) {
      return true; // NAT64 well-known prefix
    }
    const mapped = groups.slice(0, 5).every(part => part === "0000") && groups[5] === "ffff";
    const compatible = groups.slice(0, 6).every(part => part === "0000");
    if (mapped || compatible) return isPrivateOrReservedIp(ipv4FromHextets(groups[6], groups[7]));
    return false;
  }
  return true;
}

function hostnameLooksBlocked(hostname = "") {
  const host = String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (blockedHostnames.has(host)) return true;
  if (host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (host === "metadata.google.internal") return true;
  return false;
}

export class OAuthUrlSafetyError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "OAuthUrlSafetyError";
    this.code = code;
    this.status = status;
  }
}

function safetyError(code, message, status = 400) {
  return new OAuthUrlSafetyError(code, message, status);
}

export function parsePublicOriginInput(value = "", { defaultOrigin = "", allowBareHost = true } = {}) {
  const raw = cleanText(value, 300);
  if (!raw) {
    if (!defaultOrigin) throw safetyError("oauth_origin_required", "A public HTTPS origin is required.");
    return defaultOrigin.replace(/\/$/, "");
  }
  if (allowBareHost && /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/i.test(raw) && !raw.includes("://")) {
    return `https://${raw.toLowerCase()}`;
  }
  let url;
  try {
    url = new URL(raw.includes("://") ? raw : `https://${raw}`);
  } catch {
    throw safetyError("oauth_origin_invalid", "The provider URL is not a valid origin.");
  }
  return url.href;
}

export async function assertSafePublicHttpsUrl(value, {
  allowHttpForTests = oauthTestOverrideEnabled(),
  allowCustomPortForTests = oauthTestOverrideEnabled(),
  resolveDns = true
} = {}) {
  let url;
  try {
    url = new URL(String(value || ""));
  } catch {
    throw safetyError("oauth_url_invalid", "The provider URL is invalid.");
  }
  const protocolOk = url.protocol === "https:" || (allowHttpForTests && url.protocol === "http:");
  if (!protocolOk) throw safetyError("oauth_url_https_required", "Provider URLs must use HTTPS.");
  if (url.username || url.password || url.hash) {
    throw safetyError("oauth_url_invalid", "Provider URLs cannot include credentials or fragments.");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (hostnameLooksBlocked(hostname) && !(allowHttpForTests && (hostname === "localhost" || hostname === "127.0.0.1"))) {
    throw safetyError("oauth_url_blocked_host", "That provider host is not allowed.");
  }
  if (net.isIP(hostname)) {
    if (!(allowHttpForTests && (hostname === "127.0.0.1" || hostname === "::1"))) {
      throw safetyError("oauth_url_ip_literal", "Provider URLs cannot use IP addresses.");
    }
  }
  const defaultPort = url.protocol === "https:" ? "443" : "80";
  if (url.port && url.port !== defaultPort && !allowCustomPortForTests) {
    throw safetyError("oauth_url_custom_port", "Provider URLs cannot use custom ports.");
  }
  if (resolveDns && !net.isIP(hostname)) {
    let records = [];
    try {
      records = await dns.lookup(hostname, { all: true, verbatim: true });
    } catch {
      throw safetyError("oauth_url_dns_failed", "The provider host could not be resolved.", 502);
    }
    if (!records.length) throw safetyError("oauth_url_dns_failed", "The provider host could not be resolved.", 502);
    for (const record of records) {
      if (isPrivateOrReservedIp(record.address) && !(allowHttpForTests && (record.address === "127.0.0.1" || record.address === "::1"))) {
        throw safetyError("oauth_url_private_address", "The provider host resolved to a private or reserved address.");
      }
    }
  } else if (net.isIP(hostname) && isPrivateOrReservedIp(hostname) && !(allowHttpForTests && (hostname === "127.0.0.1" || hostname === "::1"))) {
    throw safetyError("oauth_url_private_address", "The provider host resolved to a private or reserved address.");
  }
  return url;
}

export async function normalizeSafeHttpsOrigin(value, options = {}) {
  const parsed = parsePublicOriginInput(value, options);
  const url = await assertSafePublicHttpsUrl(parsed, options);
  return url.origin;
}
