import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import type { Request, Response, NextFunction } from 'express';
import { fetch as undiciFetch } from 'undici';
import { getProxyAllowUnresolvedDns } from './config.ts';
import {
  getActiveProxy,
  getProxyPoolCount,
  hasOutboundProxyConfigured,
  markProxyFailure,
  markProxySuccess,
  redactSecretsInText,
} from './proxy.ts';

const configuredSessionSecret = process.env.SESSION_SECRET?.trim();
const RUNTIME_HMAC_KEY =
  configuredSessionSecret && configuredSessionSecret.length >= 16
    ? crypto.createHash('sha256').update(configuredSessionSecret).digest()
    : crypto.randomBytes(32);

export type ProxyTokenScope = 'hls' | 'thumb' | 'media';

const STRIPPED_OUTBOUND_HEADERS = new Set([
  'cookie',
  'authorization',
  'proxy-authorization',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
  'host',
]);

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const SAFE_ID_REGEX = /^[A-Za-z0-9_-]{8,32}$/;
export const SAFE_RANGE_REGEX = /^bytes=\d*-\d*$/;

export class UrlValidationError extends Error {
  public readonly statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'UrlValidationError';
    this.statusCode = statusCode;
  }
}

export function isValidId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID_REGEX.test(value);
}

export function generateId(byteLength = 10): string {
  return crypto.randomBytes(byteLength).toString('base64url');
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeFilename(name: string, ext = 'mp4'): string {
  const cleaned = name
    .replace(/[\r\n\t/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  const safeBase = cleaned.length > 0 ? cleaned : 'video';
  const safeExt = ext.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'mp4';
  return `${safeBase}.${safeExt}`;
}

export function resolveConfinedPath(baseDir: string, ...segments: string[]): string {
  const normalizedBase = path.resolve(baseDir);
  const resolved = path.resolve(normalizedBase, ...segments);
  if (resolved !== normalizedBase && !resolved.startsWith(normalizedBase + path.sep)) {
    throw new Error('Path escapes confined base directory.');
  }
  return resolved;
}

function isPrivateOrReservedIPv4(ip: string): boolean {
  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved (224.0.0.0/3)
  return false;
}

function isPrivateOrReservedIPv6(ip: string): boolean {
  const normalized = ip.toLowerCase().split('%')[0];
  if (normalized === '::' || normalized === '::1') return true;

  // IPv4-mapped IPv6 ::ffff:a.b.c.d or ::ffff:xxxx:yyyy
  if (normalized.startsWith('::ffff:')) {
    const tail = normalized.slice(7);
    if (net.isIPv4(tail)) {
      return isPrivateOrReservedIPv4(tail);
    }
    const hexParts = tail.split(':');
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0], 16);
      const lo = Number.parseInt(hexParts[1], 16);
      if (Number.isInteger(hi) && Number.isInteger(lo) && hi >= 0 && hi <= 0xffff && lo >= 0 && lo <= 0xffff) {
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateOrReservedIPv4(ipv4);
      }
    }
    return true;
  }

  // fc00::/7 Unique local address
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  // fe80::/10 Link-local
  if (/^fe[89ab]/.test(normalized)) return true;
  // ff00::/8 Multicast
  if (normalized.startsWith('ff')) return true;
  // 2001:db8::/32 Documentation
  if (normalized.startsWith('2001:db8:') || normalized.startsWith('2001:0db8:')) return true;
  // ::/96 or 64:ff9b::/96 NAT64 well-known prefix
  if (normalized.startsWith('64:ff9b:')) return true;
  if (normalized.startsWith('100::')) return true;
  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) return isPrivateOrReservedIPv4(ip);
  if (version === 6) return isPrivateOrReservedIPv6(ip);
  return true;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'ip6-localhost',
  'ip6-loopback',
]);

export function parseHttpUrlSyntax(raw: string): URL {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096) {
    throw new UrlValidationError('الرابط فارغ أو أطول من الحد المسموح.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new UrlValidationError('صيغة الرابط غير صالحة. يرجى إدخال رابط يبدأ بـ https:// أو http://.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UrlValidationError('يُسمح فقط بروابط http:// أو https://.');
  }
  if (parsed.username || parsed.password) {
    throw new UrlValidationError('لا يُسمح بإدخال بيانات دخول داخل الرابط.');
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new UrlValidationError('اسم النطاق في الرابط غير صالح.');
  }
  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.arpa')
  ) {
    throw new UrlValidationError('لا يمكن فحص عناوين الشبكة الداخلية أو المحلية.');
  }
  // Reject bare single-label hostnames (e.g. http://redis) unless it's an IP literal
  if (net.isIP(hostname) === 0 && !hostname.includes('.')) {
    throw new UrlValidationError('يجب أن يحتوي الرابط على اسم نطاق عام صحيح.');
  }
  if (net.isIP(hostname) !== 0 && isPrivateOrReservedIp(hostname)) {
    throw new UrlValidationError('لا يمكن الوصول إلى عناوين IP الخاصة أو المحلية.');
  }
  return parsed;
}

export async function assertSafePublicUrl(raw: string): Promise<URL> {
  const parsed = parseHttpUrlSyntax(raw);
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (net.isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new UrlValidationError('لا يمكن الوصول إلى عناوين IP الخاصة أو المحلية.');
    }
    return parsed;
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    // Only bypass failed local DNS resolution when explicitly opted in via PROXY_ALLOW_UNRESOLVED_DNS=true
    // AND an outbound proxy (e.g. socks5h) is active. Private IP literals & blocked hostnames remain rejected above.
    const hasProxy =
      hasOutboundProxyConfigured() ||
      Boolean(process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy);
    if (getProxyAllowUnresolvedDns() && hasProxy) {
      return parsed;
    }
    throw new UrlValidationError('تعذر العثور على اسم النطاق المطلوب. تأكد من صحة الرابط.', 502);
  }

  if (!records.length) {
    throw new UrlValidationError('تعذر حل عنوان النطاق المطلوب.', 502);
  }
  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new UrlValidationError('يشير هذا النطاق إلى عنوان شبكة داخلية غير مسموح به.');
    }
  }
  return parsed;
}

export interface SafeFetchOptions {
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
}

function sanitizeOutboundHeaders(extra?: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {
    'User-Agent': DEFAULT_USER_AGENT,
    'Accept-Language': 'ar,en-US;q=0.9,en;q=0.8',
  };
  if (!extra) return clean;
  for (const [key, value] of Object.entries(extra)) {
    const lower = key.toLowerCase().trim();
    if (!lower || STRIPPED_OUTBOUND_HEADERS.has(lower)) continue;
    clean[key] = value;
  }
  return clean;
}

export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {}
): Promise<{ response: globalThis.Response; finalUrl: string; viaProxy: boolean; proxyLabel: string | null }> {
  const maxRedirects = options.maxRedirects ?? 5;
  const timeoutMs = options.timeoutMs ?? 12_000;
  let currentUrl = (await assertSafePublicUrl(rawUrl)).toString();
  const outboundHeaders = sanitizeOutboundHeaders(options.headers);
  let lastViaProxy = false;
  let lastProxyLabel: string | null = null;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const maxAttempts = Math.min(3, Math.max(1, getProxyPoolCount()));
    const triedProxyIds = new Set<number>();
    let response: globalThis.Response | null = null;
    let lastError: unknown = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const proxy = getActiveProxy(triedProxyIds);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const onExternalAbort = () => controller.abort();
      options.signal?.addEventListener('abort', onExternalAbort, { once: true });

      try {
        const res = await undiciFetch(currentUrl, {
          method: options.method ?? 'GET',
          headers: outboundHeaders,
          redirect: 'manual',
          signal: controller.signal,
          ...(proxy ? { dispatcher: proxy.dispatcher } : {}),
        });
        if (proxy) {
          markProxySuccess(proxy);
          lastViaProxy = true;
          lastProxyLabel = proxy.label;
        } else {
          lastViaProxy = false;
          lastProxyLabel = null;
        }
        response = res as unknown as globalThis.Response;
        break;
      } catch (err) {
        lastError = err;
        if (proxy) {
          triedProxyIds.add(proxy.id);
          markProxyFailure(proxy);
        }
        if (options.signal?.aborted) break;
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onExternalAbort);
      }
    }

    if (!response) {
      const safeMsg = redactSecretsInText(lastError instanceof Error ? lastError.message : 'Network error');
      if (hasOutboundProxyConfigured()) {
        console.warn(`[proxy] outbound fetch failed (${safeMsg})`);
      }
      throw new UrlValidationError('تعذر الاتصال بالمصدر المطلوب عبر الشبكة.', 502);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        return { response, finalUrl: currentUrl, viaProxy: lastViaProxy, proxyLabel: lastProxyLabel };
      }
      await response.body?.cancel().catch(() => undefined);
      if (hop === maxRedirects) {
        throw new UrlValidationError('عدد إعادة التوجيه في الرابط كبير جداً.', 502);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = (await assertSafePublicUrl(nextUrl)).toString();
      continue;
    }

    return { response, finalUrl: currentUrl, viaProxy: lastViaProxy, proxyLabel: lastProxyLabel };
  }

  throw new UrlValidationError('تعذر تتبع الرابط بعد عدة إعادة توجيه.', 502);
}

export async function readLimitedBuffer(response: globalThis.Response, maxBytes = 5_000_000): Promise<Buffer | null> {
  const contentLength = response.headers.get('content-length');
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);

  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  }
  return Buffer.concat(chunks, total);
}

export async function readLimitedText(response: globalThis.Response, maxBytes = 2_000_000): Promise<string> {
  const contentLength = response.headers.get('content-length');
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes * 4) {
      throw new UrlValidationError('حجم استجابة الصفحة أكبر من الحد المسموح لفحصها.', 413);
    }
  }
  const reader = response.body?.getReader();
  if (!reader) return '';

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        await reader.cancel().catch(() => undefined);
        break;
      }
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(combined);
}

export function signProxyToken(
  targetUrl: string,
  referer = '',
  ttlMs = 30 * 60 * 1000,
  scope: ProxyTokenScope = 'hls'
): string {
  const payload = JSON.stringify({
    u: targetUrl,
    r: referer,
    s: scope,
    e: Date.now() + ttlMs,
  });
  const encoded = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', RUNTIME_HMAC_KEY).update(`proxy:${encoded}`).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyProxyToken(
  token: string,
  expectedScope: ProxyTokenScope = 'hls'
): { url: string; referer: string; scope: ProxyTokenScope } | null {
  if (!token || token.length > 8192) return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0 || dotIdx === token.length - 1) return null;
  const encoded = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  const expected = crypto.createHmac('sha256', RUNTIME_HMAC_KEY).update(`proxy:${encoded}`).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      u?: unknown;
      r?: unknown;
      s?: unknown;
      e?: unknown;
    };
    const scope = parsed.s === 'hls' || parsed.s === 'thumb' || parsed.s === 'media' ? parsed.s : null;
    if (typeof parsed.u !== 'string' || typeof parsed.e !== 'number' || parsed.e < Date.now() || scope !== expectedScope) {
      return null;
    }
    return {
      url: parsed.u,
      referer: typeof parsed.r === 'string' ? parsed.r : '',
      scope,
    };
  } catch {
    return null;
  }
}

export interface SessionPayload {
  role: 'owner' | 'telegram';
  userId?: number;
}

export function signSessionToken(subject: SessionPayload, ttlMs = 12 * 60 * 60 * 1000): string {
  const payload = JSON.stringify({
    role: subject.role,
    ...(subject.userId ? { userId: subject.userId } : {}),
    exp: Date.now() + ttlMs,
  });
  const encoded = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', RUNTIME_HMAC_KEY).update(`sess:${encoded}`).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token: string): SessionPayload | null {
  if (!token || token.length > 2048) return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0 || dotIdx === token.length - 1) return null;
  const encoded = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  const expected = crypto.createHmac('sha256', RUNTIME_HMAC_KEY).update(`sess:${encoded}`).digest('base64url');
  if (!timingSafeEqualStr(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      role?: unknown;
      userId?: unknown;
      exp?: unknown;
    };
    if (
      (parsed.role !== 'owner' && parsed.role !== 'telegram') ||
      typeof parsed.exp !== 'number' ||
      parsed.exp < Date.now()
    ) {
      return null;
    }
    return {
      role: parsed.role,
      userId: typeof parsed.userId === 'number' ? parsed.userId : undefined,
    };
  } catch {
    return null;
  }
}

export function verifyAccessCode(candidate: string, configured: string): boolean {
  const hashA = crypto.createHash('sha256').update(candidate).digest();
  const hashB = crypto.createHash('sha256').update(configured).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Verify Telegram WebApp initData signature per https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
export function verifyTelegramInitData(
  initData: string,
  botToken: string,
  maxAgeSeconds = 24 * 60 * 60
): { userId: number; username?: string } | null {
  if (!initData || !botToken || initData.length > 8192) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) return null;
    const authDate = Number.parseInt(params.get('auth_date') || '', 10);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(authDate) || authDate > nowSec + 120 || nowSec - authDate > maxAgeSeconds) {
      return null;
    }

    const pairs: string[] = [];
    for (const [k, v] of params.entries()) {
      if (k !== 'hash') pairs.push(`${k}=${v}`);
    }
    pairs.sort();
    const dataCheckString = pairs.join('\n');

    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const computedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
    if (!timingSafeEqualStr(computedHash.toLowerCase(), hash.toLowerCase())) return null;

    const userRaw = params.get('user');
    if (!userRaw) return null;
    const user = JSON.parse(userRaw) as { id?: unknown; username?: unknown };
    if (typeof user.id !== 'number' || !Number.isSafeInteger(user.id)) return null;
    return {
      userId: user.id,
      username: typeof user.username === 'string' ? user.username : undefined,
    };
  } catch {
    return null;
  }
}

export function deriveWebhookSecret(botToken: string): string {
  const configured = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
  if (configured && configured.length >= 16) {
    return configured.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 128);
  }
  return crypto.createHmac('sha256', botToken).update('anwer-media-telegram-webhook-v1').digest('base64url');
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createRateLimiter(options: { windowMs: number; max: number; message: string }) {
  const hits = new Map<string, number[]>();

  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const cutoff = now - options.windowMs;
    const timestamps = (hits.get(ip) ?? []).filter((t) => t > cutoff);

    if (timestamps.length >= options.max) {
      res.status(429).json({ error: options.message });
      return;
    }
    timestamps.push(now);
    hits.set(ip, timestamps);

    // Periodic lightweight cleanup to keep map bounded
    if (hits.size > 2000) {
      for (const [key, list] of hits.entries()) {
        if (!list.length || list[list.length - 1] <= cutoff) {
          hits.delete(key);
        }
      }
    }
    next();
  };
}
