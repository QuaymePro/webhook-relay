import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { env } from '../config/env';
import { badRequest } from './errors';

/**
 * SSRF prevention, mirrored 1:1 in worker/internal/delivery/ssrf.go.
 *
 * Rules:
 *  - http/https only, no embedded credentials, hostname required.
 *  - The host is resolved and EVERY resolved address must be allowed.
 *  - Cloud metadata / link-local ranges are blocked ALWAYS (even in dev).
 *  - Loopback, RFC1918, CGNAT, ULA, multicast and unspecified ranges are
 *    blocked unless allowPrivate is true (dev/e2e escape hatch).
 */

const METADATA_IPS = new Set([
  '169.254.169.254', // AWS / GCP / Azure / DigitalOcean metadata
  '169.254.170.2', // ECS task metadata
  '100.100.100.200', // Alibaba Cloud metadata
]);

/** Returns a normalized IPv4 dotted quad when the input is IPv4 or IPv4-mapped IPv6. */
function toIPv4(ip: string): string | null {
  const v = isIP(ip);
  if (v === 4) return ip;
  if (v !== 6) return null;
  const lower = ip.toLowerCase();
  if (!lower.startsWith('::ffff:')) return null;
  const rest = lower.slice('::ffff:'.length);
  if (isIP(rest) === 4) return rest;
  const hex = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hex) return null;
  const hi = parseInt(hex[1], 16);
  const lo = parseInt(hex[2], 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

export function isBlockedIp(rawIp: string, allowPrivate: boolean): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '');
  const v4 = toIPv4(ip);

  if (v4) {
    const [a, b] = v4.split('.').map(Number);

    // Always blocked: link-local (includes all cloud metadata) and metadata IPs.
    if (METADATA_IPS.has(v4)) return true;
    if (a === 169 && b === 254) return true;

    if (allowPrivate) {
      // Even in dev, never allow "this network" or multicast/broadcast.
      if (a === 0) return true;
      if (a >= 224) return true;
      return false;
    }

    if (a === 0) return true; // 0.0.0.0/8 "this network"
    if (a === 10) return true; // RFC1918
    if (a === 127) return true; // loopback
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
    if (a === 192 && b === 168) return true; // RFC1918
    if (a === 192 && b === 0) return true; // 192.0.0.0/24 protocol assignments
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a >= 224) return true; // multicast + reserved + broadcast
    return false;
  }

  if (isIP(ip) === 6) {
    const lower = ip.toLowerCase();
    // AWS IPv6 instance metadata endpoint: always blocked, like its IPv4 counterpart.
    if (lower === 'fd00:ec2::254') return true;
    // Link-local unicast fe80::/10 is always blocked (covers metadata over v6).
    if (/^fe[89ab][0-9a-f]:/.test(lower)) return true;
    if (allowPrivate) {
      if (lower === '::') return true; // unspecified
      if (lower.startsWith('ff')) return true; // multicast
      return false;
    }
    if (lower === '::' || lower === '::1') return true; // unspecified / loopback
    if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true; // ULA fc00::/7
    if (lower.startsWith('ff')) return true; // multicast
    return false;
  }

  return true; // unparseable -> block
}

export interface ValidatedUrl {
  url: URL;
  hostname: string;
  addresses: string[];
}

export async function validateEndpointUrl(
  raw: string,
  allowPrivate: boolean = env.ALLOW_PRIVATE_ENDPOINTS,
): Promise<ValidatedUrl> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw badRequest('invalid_url', 'URL is not parseable');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw badRequest('invalid_url', `unsupported scheme ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw badRequest('invalid_url', 'credentials in URL are not allowed');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw badRequest('invalid_url', 'hostname is required');
  }
  // Reject explicit ports pointing at common non-web admin ports on metadata? Keep simple: port must be valid.
  if (url.port && (Number(url.port) < 1 || Number(url.port) > 65535)) {
    throw badRequest('invalid_url', 'invalid port');
  }

  let addresses: string[];
  if (isIP(hostname)) {
    addresses = [hostname];
  } else {
    try {
      const resolved = await lookup(hostname, { all: true, verbatim: true });
      addresses = resolved.map((r) => r.address);
    } catch {
      throw badRequest('dns_lookup_failed', `could not resolve host ${hostname}`);
    }
  }

  if (addresses.length === 0) {
    throw badRequest('dns_lookup_failed', `host ${hostname} did not resolve to any address`);
  }

  for (const address of addresses) {
    if (isBlockedIp(address, allowPrivate)) {
      throw badRequest(
        'ssrf_blocked',
        `target address ${address} is not allowed (private, loopback, link-local or metadata range)`,
      );
    }
  }

  return { url, hostname, addresses };
}
