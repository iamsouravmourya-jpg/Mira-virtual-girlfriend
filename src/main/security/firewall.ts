import dns from 'node:dns/promises';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { ElevationScope } from '../../shared/ipc';
import type { PolicyStore } from './policy-store';

export type FileOperation = 'read' | 'write' | 'delete' | 'exec';

export interface ElevationPromptFn {
  (req: {
    targetPath: string;
    operation: FileOperation;
    requestingAgent: string;
    reason: string;
    scopes: ElevationScope[];
  }, signal: AbortSignal): Promise<{ approved: boolean; scope?: ElevationScope }>;
}

export type FirewallResult =
  | { allowed: true; canonicalPath: string; isSymlink: boolean }
  | { allowed: false; canonicalPath: string; reason: string; hardDenied: boolean };

/**
 * Immutable hard-denylist patterns (case-insensitive forward-slash normalized).
 * Blocked even inside authorized roots and never auto-elevated.
 */
const HARD_DENY_PATTERNS: RegExp[] = [
  /(^|\/)\.env(\.[^/]+)?$/i,
  /\.(pem|key|pfx|p12|kdbx|ppk)$/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)\.aws(\/|$)/i,
  /(^|\/)\.gnupg(\/|$)/i,
  /(^|\/)\.kube(\/|$)/i,
  /(^|\/)appdata\/local\/google\/chrome\/user data(\/|$)/i,
  /(^|\/)appdata\/local\/microsoft\/edge\/user data(\/|$)/i,
  /(^|\/)appdata\/roaming\/mozilla\/firefox\/profiles(\/|$)/i,
  /(^|\/)ntuser\.dat(\.log\d*)?$/i,
  /^[a-z]:\/windows(\/|$)/i,
  /^[a-z]:\/programdata\/microsoft\/crypto(\/|$)/i,
  /^[a-z]:\/system volume information(\/|$)/i,
  /^[a-z]:\/\$recycle\.bin(\/|$)/i,
  /^\/(etc\/shadow|etc\/passwd|root\/\.ssh)(\/|$)/i,
];

const WIN_DRIVE_ROOT_RE = /^[a-z]:\/?$/i;
const WIN_PROGRAM_FILES_RE = /^[a-z]:\/program files( \(x86\))?\/?$/i;
const WIN_USERS_ROOT_RE = /^[a-z]:\/users\/?$/i;

function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, '/');
}

function stripExtendedPrefix(raw: string): string {
  if (/^\\\\\?\\UNC\\/i.test(raw)) return `\\\\${raw.slice(8)}`;
  if (/^\\\\\?\\[a-z]:/i.test(raw)) return raw.slice(4);
  if (/^\\\\\.\\[a-z]:/i.test(raw)) return raw.slice(4);
  return raw;
}

/**
 * Resolves the deepest existing ancestor via realpathSync.native() to defeat
 * symlinks, NTFS junctions, 8.3 aliases, and `..` traversal—even when the final leaf
 * does not yet exist (e.g., before write/create).
 */
export function canonicalizePath(rawInput: string, platform: NodeJS.Platform = process.platform): {
  canonical: string;
  isSymlink: boolean;
  adsRejected: boolean;
} {
  const stripped = stripExtendedPrefix(rawInput.trim());
  if (!stripped) {
    throw new Error('Empty path.');
  }

  // Reject NTFS Alternate Data Streams (colon anywhere past drive letter `C:`)
  const afterDrive = /^[a-z]:/i.test(stripped) ? stripped.slice(2) : stripped;
  if (afterDrive.includes(':')) {
    return { canonical: stripped, isSymlink: false, adsRejected: true };
  }

  const pMod = platform === 'win32' ? path.win32 : path;
  const resolved = pMod.resolve(stripped);
  let isSymlink = false;
  try {
    isSymlink = lstatSync(resolved).isSymbolicLink();
  } catch {
    /* path may not exist yet */
  }

  // Walk upward until an existing ancestor is found, resolve its real native path, then re-append tail.
  const tail: string[] = [];
  let probe = resolved;
  while (!existsSync(probe)) {
    const parent = pMod.dirname(probe);
    if (parent === probe) break;
    tail.unshift(pMod.basename(probe));
    probe = parent;
  }

  let baseReal = probe;
  if (existsSync(probe)) {
    try {
      baseReal = typeof realpathSync.native === 'function' ? realpathSync.native(probe) : realpathSync(probe);
    } catch {
      baseReal = probe;
    }
  }

  const finalPath = tail.length ? pMod.join(baseReal, ...tail) : baseReal;
  const cleaned = stripExtendedPrefix(finalPath);
  return {
    canonical: platform === 'win32' ? cleaned.toLowerCase() : cleaned,
    isSymlink,
    adsRejected: false,
  };
}

export function isWithinRoot(candidate: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  const pMod = platform === 'win32' ? path.win32 : path;
  const c = platform === 'win32' ? pMod.resolve(candidate).toLowerCase() : pMod.resolve(candidate);
  const r = platform === 'win32' ? pMod.resolve(root).toLowerCase() : pMod.resolve(root);
  if (c === r) return true;
  const sep = r.endsWith(pMod.sep) ? '' : pMod.sep;
  return c.startsWith(`${r}${sep}`);
}

export function isIpPrivateOrReserved(ipRaw: string): boolean {
  const ip = ipRaw.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast/reserved
    return false;
  }
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd')) return true;
    if (ip.startsWith('::ffff:')) return isIpPrivateOrReserved(ip.slice(7));
    return false;
  }
  return true;
}

export class CivicFirewall {
  constructor(
    private readonly policy: PolicyStore,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  isHardDenied(canonicalPath: string): boolean {
    const norm = normalizeSlashes(canonicalPath).replace(/\/+$/, '') || '/';
    if (WIN_DRIVE_ROOT_RE.test(norm) || WIN_PROGRAM_FILES_RE.test(norm) || WIN_USERS_ROOT_RE.test(norm)) {
      return true;
    }
    if (norm === '/') return true;
    return HARD_DENY_PATTERNS.some((re) => re.test(norm));
  }

  isAuthorizedSync(rawPath: string): { ok: boolean; canonicalPath: string; hardDenied: boolean; isSymlink: boolean } {
    const { canonical, isSymlink, adsRejected } = canonicalizePath(rawPath, this.platform);
    if (adsRejected) {
      return { ok: false, canonicalPath: canonical, hardDenied: true, isSymlink };
    }
    if (this.isHardDenied(canonical)) {
      return { ok: false, canonicalPath: canonical, hardDenied: true, isSymlink };
    }

    const roots = this.policy.listAuthorizedRoots().map((r) => canonicalizePath(r, this.platform).canonical);
    if (roots.some((r) => isWithinRoot(canonical, r, this.platform))) {
      return { ok: true, canonicalPath: canonical, hardDenied: false, isSymlink };
    }

    const sessions = this.policy.listSessionGrants().map((r) => canonicalizePath(r, this.platform).canonical);
    if (sessions.some((r) => isWithinRoot(canonical, r, this.platform))) {
      return { ok: true, canonicalPath: canonical, hardDenied: false, isSymlink };
    }

    return { ok: false, canonicalPath: canonical, hardDenied: false, isSymlink };
  }

  async authorize(
    req: {
      op: FileOperation;
      rawPath: string;
      actor: string;
      reason: string;
      signal: AbortSignal;
    },
    askElevation?: ElevationPromptFn,
  ): Promise<FirewallResult> {
    let check: ReturnType<CivicFirewall['isAuthorizedSync']>;
    try {
      check = this.isAuthorizedSync(req.rawPath);
    } catch (e) {
      return {
        allowed: false,
        canonicalPath: req.rawPath,
        reason: `Invalid path: ${e instanceof Error ? e.message : String(e)}`,
        hardDenied: true,
      };
    }

    if (check.hardDenied) {
      return {
        allowed: false,
        canonicalPath: check.canonicalPath,
        reason: `Blocked by Civic-Sense hard security boundary (${check.canonicalPath}).`,
        hardDenied: true,
      };
    }

    if (check.ok) {
      return { allowed: true, canonicalPath: check.canonicalPath, isSymlink: check.isSymlink };
    }

    if (this.policy.consumeOnce(check.canonicalPath)) {
      return { allowed: true, canonicalPath: check.canonicalPath, isSymlink: check.isSymlink };
    }

    if (!askElevation) {
      return {
        allowed: false,
        canonicalPath: check.canonicalPath,
        reason: `Path "${check.canonicalPath}" is outside Sourav Sir's authorized folders.`,
        hardDenied: false,
      };
    }

    const decision = await askElevation(
      {
        targetPath: check.canonicalPath,
        operation: req.op,
        requestingAgent: req.actor,
        reason: req.reason,
        scopes: ['once', 'session', 'add_authorized_root'],
      },
      req.signal,
    );

    if (!decision.approved) {
      return {
        allowed: false,
        canonicalPath: check.canonicalPath,
        reason: 'Sourav Sir declined folder elevation.',
        hardDenied: false,
      };
    }

    const scope = decision.scope ?? 'once';
    if (scope === 'add_authorized_root') {
      const targetDir = this.platform === 'win32' ? path.win32.dirname(check.canonicalPath) : path.dirname(check.canonicalPath);
      this.policy.addAuthorizedRoot(existsSync(check.canonicalPath) && lstatSafeIsDir(check.canonicalPath) ? check.canonicalPath : targetDir);
    } else if (scope === 'session') {
      this.policy.grantSession(check.canonicalPath);
    } else {
      // 'once' already authorized for this call directly
    }

    return { allowed: true, canonicalPath: check.canonicalPath, isSymlink: check.isSymlink };
  }

  /**
   * DNS-pinned SSRF protection: validates scheme, rejects literal hex/octal/loopback hosts,
   * and resolves all A/AAAA DNS records before permitting outbound fetches.
   */
  async assertSafePublicUrl(rawUrl: string): Promise<{ url: string; resolvedIps: string[] }> {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Blocked URL scheme: ${parsed.protocol}`);
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
      throw new Error('Blocked internal hostname.');
    }
    // Reject non-decimal IP representations (hex 0x7f000001, integer 2130706433, octal 0177.0.0.1)
    if (/^(0x[0-9a-f]+|\d+)$/i.test(host) || /^0\d+\./.test(host)) {
      throw new Error('Blocked obfuscated IP hostname.');
    }
    if (net.isIP(host)) {
      if (isIpPrivateOrReserved(host)) throw new Error(`Blocked private/loopback IP: ${host}`);
      return { url: parsed.toString(), resolvedIps: [host] };
    }
    const addrs = await dns.lookup(host, { all: true, verbatim: true });
    if (!addrs.length) throw new Error(`DNS resolution returned no records for ${host}`);
    const ips = addrs.map((a) => a.address);
    for (const ip of ips) {
      if (isIpPrivateOrReserved(ip)) {
        throw new Error(`Blocked DNS resolution to internal address (${host} -> ${ip}).`);
      }
    }
    return { url: parsed.toString(), resolvedIps: ips };
  }
}

function lstatSafeIsDir(p: string): boolean {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}
