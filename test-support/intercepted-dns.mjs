// Test-only DNS adapter. Some sandboxes intercept lookups and answer public
// hostnames with RFC 2544 benchmark addresses in 198.18.0.0/15. Production
// SSRF checks correctly treat that range as reserved. Contract tests still
// need those fake provider hosts to look publicly routable, while leaving
// real private, loopback, and metadata answers blocked.
import dns from "node:dns";
import dnsPromises from "node:dns/promises";

const PUBLIC_TEST_ADDRESS = "1.1.1.1";

function ipv4Octets(address = "") {
  const parts = String(address || "").trim().split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map(part => Number(part));
  if (octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
  return octets;
}

export function isInterceptedBenchmarkAddress(address = "") {
  const octets = ipv4Octets(address);
  return Boolean(octets && octets[0] === 198 && (octets[1] === 18 || octets[1] === 19));
}

function remapRecord(record) {
  if (!record || !isInterceptedBenchmarkAddress(record.address)) return record;
  return { ...record, address: PUBLIC_TEST_ADDRESS, family: 4 };
}

function remapLookupResult(result, options) {
  const all = Boolean(options && typeof options === "object" && options.all);
  if (all) {
    const records = Array.isArray(result) ? result : [];
    if (records.length && records.every(record => isInterceptedBenchmarkAddress(record?.address))) {
      return records.map(remapRecord);
    }
    return records;
  }
  return remapRecord(result);
}

function lookupOptions(options) {
  return options && typeof options === "object" ? options : {};
}

const originalPromiseLookup = dnsPromises.lookup.bind(dnsPromises);
dnsPromises.lookup = async (hostname, options) => {
  const result = await originalPromiseLookup(hostname, options);
  return remapLookupResult(result, lookupOptions(options));
};

const originalCallbackLookup = dns.lookup.bind(dns);
dns.lookup = (hostname, options, callback) => {
  const cb = typeof options === "function" ? options : callback;
  const opts = typeof options === "function" ? {} : lookupOptions(options);
  return originalCallbackLookup(hostname, opts, (error, address, family) => {
    if (error) return cb(error, address, family);
    if (opts.all) return cb(null, remapLookupResult(address, opts));
    const remapped = remapRecord({ address, family });
    return cb(null, remapped.address, remapped.family);
  });
};
