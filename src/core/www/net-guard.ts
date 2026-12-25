import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

export interface SafeHttpResponse {
  url: string;
  status: number;
  contentType: string;
  body: string;
  resolvedIps: string[];
  redirects: number;
}

export interface SafeHttpOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Allow explicitly configured private SearXNG instance only when caller opts in. */
  allowConfiguredHost?: string;
}

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 AmmuKnowledge/2.0';

/**
 * Returns true if the IPv4/IPv6 literal falls inside loopback, RFC1918,
 * link-local, CGNAT, multicast, benchmarking, or other non-public ranges.
 */
export function isPrivateOrReservedIp(ipRaw: string): boolean {
  const ip = ipRaw.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b, c] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return true; // Link-local / cloud metadata 169.254.0.0/16
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
    if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking 198.18.0.0/15
    if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
    if (a >= 224) return true; // Multicast & reserved
    return false;
  }
  if (net.isIPv6(ip)) {
    const clean = ip.split('%')[0] ?? ip;
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) return true;
    if (clean.startsWith('ff')) return true; // Multicast
    if (clean.startsWith('::ffff:')) return isPrivateOrReservedIp(clean.slice(7));
    if (clean.startsWith('2001:db8:')) return true; // Documentation
    return false;
  }
  return true;
}

/**
 * Validates URL scheme, blocks obfuscated/internal hostnames, and resolves ALL DNS
 * A/AAAA records verifying none point to private/loopback/link-local ranges.
 */
export async function resolveAndVerifyPublicUrl(
  rawUrl: string,
  allowConfiguredHost?: string,
): Promise<{ parsed: URL; pinnedIp: string; family: 4 | 6; resolvedIps: string[] }> {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked URL scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Blocked URL containing embedded credentials.');
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) throw new Error('Empty hostname.');

  const allowMatch =
    Boolean(allowConfiguredHost) &&
    host === allowConfiguredHost!.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');

  if (!allowMatch) {
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.arpa')
    ) {
      throw new Error(`Blocked internal hostname: ${host}`);
    }
    if (/^(0x[0-9a-f]+|\d+)$/i.test(host) || /^0\d+\./.test(host)) {
      throw new Error('Blocked obfuscated IP representation.');
    }
  }

  if (net.isIP(host)) {
    if (!allowMatch && isPrivateOrReservedIp(host)) {
      throw new Error(`Blocked private/loopback IP: ${host}`);
    }
    const family: 4 | 6 = net.isIPv6(host) ? 6 : 4;
    return { parsed, pinnedIp: host, family, resolvedIps: [host] };
  }

  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records.length) {
    throw new Error(`DNS lookup returned no records for ${host}`);
  }
  const ips = records.map((r) => r.address);
  if (!allowMatch) {
    for (const ip of ips) {
      if (isPrivateOrReservedIp(ip)) {
        throw new Error(`Blocked DNS resolution to internal address (${host} -> ${ip}).`);
      }
    }
  }
  const first = records[0]!;
  return {
    parsed,
    pinnedIp: first.address,
    family: first.family === 6 ? 6 : 4,
    resolvedIps: ips,
  };
}

function decodeBody(buf: Buffer, encoding: string): string {
  const enc = encoding.trim().toLowerCase();
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf).toString('utf8');
    if (enc === 'deflate') return zlib.inflateSync(buf).toString('utf8');
    if (enc === 'br') return zlib.brotliDecompressSync(buf).toString('utf8');
  } catch {
    /* fallback to raw utf8 */
  }
  return buf.toString('utf8');
}

function requestPinnedOnce(
  parsed: URL,
  pinnedIp: string,
  family: 4 | 6,
  opts: { timeoutMs: number; maxBytes: number; headers: Record<string, string>; signal?: AbortSignal },
): Promise<{ status: number; location?: string; contentType: string; body: string }> {
  const client = parsed.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = client.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5',
          'Accept-Encoding': 'gzip, deflate, br',
          'Accept-Language': 'en-IN,en;q=0.9,hi;q=0.8',
          ...opts.headers,
        },
        // Pin socket connection strictly to the verified IP to defeat DNS rebinding TOCTOU.
        lookup: (_hostname, _lookupOpts, cb) => {
          const all = typeof _lookupOpts === 'object' && _lookupOpts !== null && 'all' in _lookupOpts && Boolean((_lookupOpts as { all?: boolean }).all);
          if (all) {
            (cb as unknown as (err: null, addrs: Array<{ address: string; family: number }>) => void)(null, [
              { address: pinnedIp, family },
            ]);
          } else {
            cb(null, pinnedIp, family);
          }
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = typeof res.headers.location === 'string' ? res.headers.location : undefined;
        const contentType = String(res.headers['content-type'] ?? '');
        if (status >= 300 && status < 400 && location) {
          res.resume();
          if (!settled) {
            settled = true;
            resolve({ status, location, contentType, body: '' });
          }
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > opts.maxBytes) {
            req.destroy();
            res.destroy();
            if (!settled) {
              settled = true;
              const body = decodeBody(Buffer.concat(chunks), String(res.headers['content-encoding'] ?? ''));
              resolve({ status, contentType, body });
            }
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const body = decodeBody(Buffer.concat(chunks), String(res.headers['content-encoding'] ?? ''));
          resolve({ status, contentType, body });
        });
        res.on('error', (err) => finishErr(err));
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new Error(`HTTP timeout after ${opts.timeoutMs}ms`));
    }, opts.timeoutMs);

    const onAbort = (): void => {
      req.destroy(new Error('HTTP request aborted'));
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        clearTimeout(timer);
        req.destroy(new Error('HTTP request aborted'));
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('close', () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    });
    req.on('error', (err) => finishErr(err));
    req.end();
  });
}

/**
 * DNS-pinned HTTP/HTTPS GET with manual hop-by-hop redirect SSRF validation,
 * byte cap, decompression, and timeout.
 */
export async function safeHttpGet(rawUrl: string, opts: SafeHttpOptions = {}): Promise<SafeHttpResponse> {
  const timeoutMs = opts.timeoutMs ?? 8000;
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
  const maxRedirects = opts.maxRedirects ?? 5;
  const headers = opts.headers ?? {};

  let currentUrl = rawUrl;
  let lastIps: string[] = [];

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const { parsed, pinnedIp, family, resolvedIps } = await resolveAndVerifyPublicUrl(
      currentUrl,
      hop === 0 ? opts.allowConfiguredHost : undefined,
    );
    lastIps = resolvedIps;

    const resp = await requestPinnedOnce(parsed, pinnedIp, family, {
      timeoutMs,
      maxBytes,
      headers,
      signal: opts.signal,
    });

    if (resp.status >= 300 && resp.status < 400 && resp.location) {
      if (hop === maxRedirects) {
        throw new Error(`Too many redirects (>${maxRedirects}).`);
      }
      currentUrl = new URL(resp.location, parsed).toString();
      continue;
    }

    return {
      url: parsed.toString(),
      status: resp.status,
      contentType: resp.contentType,
      body: resp.body,
      resolvedIps: lastIps,
      redirects: hop,
    };
  }

  throw new Error('Redirect loop exhausted.');
}
