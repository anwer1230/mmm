import { ProxyAgent } from 'undici';
import type { Dispatcher } from 'undici';
import { socksDispatcher } from 'fetch-socks';
import {
  getAllowDirectFallback,
  getPrivacyModeDefault,
  getProxyStrict,
  isEnvFilePresent,
  loadEnvFile,
} from './config.ts';

loadEnvFile();

const SUPPORTED_PROXY_PROTOCOLS = new Set([
  'http:',
  'https:',
  'socks4:',
  'socks4a:',
  'socks5:',
  'socks5h:',
]);

const PLACEHOLDER_HOSTS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'proxy.example.com',
  'de.example.com',
  'nl.example.com',
  'proxy-host',
  'proxyhost',
  'your-proxy',
  'your-proxy-host',
  'your_proxy',
  'yourproxy',
  'host',
  'hostname',
  'my-proxy.com',
]);

const CONNECT_TIMEOUT_MS = 5_000;
const COOLDOWN_MS = 120_000;

export type ProxyFailureReason =
  | 'timeout'
  | 'connect-refused'
  | 'dns-error'
  | 'proxy-auth'
  | 'tls-error'
  | 'network-error';

export interface ProxyEntry {
  id: number;
  label: string;
  protocol: string;
  rawUrl: string;
  redactedUrl: string;
  host: string;
  port: number;
  username?: string;
  password?: string;
  dispatcher: Dispatcher;
  failedUntil: number;
  failureCount: number;
  lastFailureReason: ProxyFailureReason | null;
  lastFailureAt: number | null;
}

let cachedSignature: string | null = null;
let cachedEntries: ProxyEntry[] = [];
let cachedIgnoredCount = 0;
let cachedConfigWarning: string | null = null;
let warnedInvalid = false;
let lastFailureWarnAt = 0;
let lastProbe: {
  ok: boolean;
  checkedAt: number;
  latencyMs: number;
  viaProxy: boolean;
  label: string | null;
} | null = null;

function stripWrappingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function isPlaceholderProxy(rawUrl: string, parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    PLACEHOLDER_HOSTS.has(host) ||
    host.endsWith('.example.com') ||
    host.endsWith('.example.org') ||
    host.endsWith('.example.net') ||
    host.endsWith('.example') ||
    host.endsWith('.invalid') ||
    host.endsWith('.test')
  ) {
    return true;
  }
  if (/[<>]/.test(rawUrl) || /\b(?:CHANGE_ME|REPLACE_ME|YOUR_PROXY|MY_PROXY)\b/i.test(rawUrl) || rawUrl.includes('ضع_')) {
    return true;
  }
  const user = (parsed.username || '').toLowerCase();
  const pass = (parsed.password || '').toLowerCase();
  if ((user === 'username' && pass === 'password') || (user === 'user' && pass === 'pass')) {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && !host.includes(':')) {
      return true;
    }
  }
  return false;
}

export function classifyProxyError(err: unknown): ProxyFailureReason {
  const parts: string[] = [];
  if (err instanceof Error) {
    parts.push(err.name, err.message);
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error) {
      parts.push(cause.name, cause.message);
      const code = (cause as { code?: unknown }).code;
      if (typeof code === 'string') parts.push(code);
    } else if (typeof cause === 'string') {
      parts.push(cause);
    }
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') parts.push(code);
  } else if (typeof err === 'string') {
    parts.push(err);
  }
  const combined = parts.join(' ').toLowerCase();
  if (combined.includes('407') || combined.includes('proxy auth') || combined.includes('authentication')) {
    return 'proxy-auth';
  }
  if (combined.includes('abort') || combined.includes('timeout') || combined.includes('etimedout') || combined.includes('timed out')) {
    return 'timeout';
  }
  if (combined.includes('econnrefused') || combined.includes('connection refused')) {
    return 'connect-refused';
  }
  if (combined.includes('enotfound') || combined.includes('eai_again') || combined.includes('getaddrinfo') || combined.includes('name or service not known')) {
    return 'dns-error';
  }
  if (combined.includes('tls') || combined.includes('ssl') || combined.includes('cert') || combined.includes('eof occurred')) {
    return 'tls-error';
  }
  return 'network-error';
}

export function describeProxyFailureAr(reason: ProxyFailureReason | null): string {
  switch (reason) {
    case 'proxy-auth':
      return 'فشل التحقق من اسم المستخدم أو كلمة مرور البروكسي (407)';
    case 'timeout':
      return 'انتهت مهلة الاتصال بالبروكسي الصادر';
    case 'connect-refused':
      return 'رفض خادم البروكسي الصادر الاتصال';
    case 'dns-error':
      return 'تعذر العثور على عنوان خادم البروكسي الصادر';
    case 'tls-error':
      return 'تعذر إتمام الاتصال الآمن (TLS) مع البروكسي الصادر';
    default:
      return 'تعذر الاتصال بالبروكسي الصادر';
  }
}

export function shouldLogProxyFailureWarning(): boolean {
  const now = Date.now();
  if (now - lastFailureWarnAt < 30_000) return false;
  lastFailureWarnAt = now;
  return true;
}

export function redactProxyUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const auth = parsed.username || parsed.password ? '***:***@' : '';
    return `${parsed.protocol}//${auth}${parsed.host}`;
  } catch {
    return '[redacted-proxy]';
  }
}

export function redactSecretsInText(input: string): string {
  if (!input) return input;
  let out = input.replace(
    /\b((?:https?|socks[45][ah]?):\/\/)([^/\s:@]+(?::[^/\s@]*)?)@/gi,
    '$1***:***@'
  );
  for (const entry of cachedEntries) {
    if (entry.password && entry.password.length >= 3) {
      out = out.split(entry.password).join('***');
    }
    if (entry.username && entry.username.length >= 3) {
      out = out.split(entry.username).join('***');
    }
    out = out.split(entry.rawUrl).join(entry.redactedUrl);
  }
  const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (botToken && botToken.length >= 10) {
    out = out.split(botToken).join('***');
  }
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  if (geminiKey && geminiKey.length >= 10) {
    out = out.split(geminiKey).join('***');
  }
  const groqKeysRaw = process.env.GROQ_API_KEY?.trim();
  if (groqKeysRaw) {
    for (const k of groqKeysRaw.split(',').map((s) => s.trim()).filter((s) => s.length >= 10)) {
      out = out.split(k).join('***');
    }
  }
  return out;
}

function buildDispatcher(parsed: URL, port: number): Dispatcher {
  const proto = parsed.protocol.toLowerCase();
  if (proto === 'http:' || proto === 'https:') {
    return new ProxyAgent({
      uri: parsed.toString(),
      connectTimeout: CONNECT_TIMEOUT_MS,
      requestTls: { timeout: CONNECT_TIMEOUT_MS },
    });
  }
  const type = proto === 'socks4:' || proto === 'socks4a:' ? 4 : 5;
  const userId = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '');
  return socksDispatcher(
    {
      type,
      host: cleanHost,
      port,
      ...(userId ? { userId } : {}),
      ...(password ? { password } : {}),
    },
    {
      connect: { timeout: CONNECT_TIMEOUT_MS },
    }
  );
}

type ParseProxyResult =
  | { ok: true; entry: ProxyEntry }
  | { ok: false; reason: 'empty' | 'placeholder' | 'invalid' };

function parseSingleProxy(rawUrl: string, fallbackLabel: string, id: number): ParseProxyResult {
  const trimmed = stripWrappingQuotes(rawUrl);
  if (!trimmed) return { ok: false, reason: 'empty' };
  if (trimmed.length > 1024) return { ok: false, reason: 'invalid' };
  if (/^(?:none|null|false|off|disabled|-|لا يوجد|اختياري)$/i.test(trimmed)) {
    return { ok: false, reason: 'empty' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  const proto = parsed.protocol.toLowerCase();
  if (!SUPPORTED_PROXY_PROTOCOLS.has(proto)) return { ok: false, reason: 'invalid' };
  if (!parsed.hostname) return { ok: false, reason: 'invalid' };

  if (isPlaceholderProxy(trimmed, parsed)) {
    return { ok: false, reason: 'placeholder' };
  }

  const defaultPort = proto === 'https:' ? 443 : proto === 'http:' ? 8080 : 1080;
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: 'invalid' };

  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  const dispatcher = buildDispatcher(parsed, port);
  return {
    ok: true,
    entry: {
      id,
      label: fallbackLabel.trim().slice(0, 32) || `Proxy #${id + 1}`,
      protocol: proto.replace(':', ''),
      rawUrl: parsed.toString(),
      redactedUrl: redactProxyUrl(parsed.toString()),
      host: parsed.hostname.replace(/^\[|\]$/g, ''),
      port,
      username,
      password,
      dispatcher,
      failedUntil: 0,
      failureCount: 0,
      lastFailureReason: null,
      lastFailureAt: null,
    },
  };
}

function loadProxyPool(): ProxyEntry[] {
  const primary = stripWrappingQuotes(process.env.OUTBOUND_PROXY_URL || '');
  const listRaw = process.env.OUTBOUND_PROXIES_JSON?.trim() || '';
  const sig = `${primary}\n${listRaw}`;
  if (cachedSignature === sig) {
    return cachedEntries;
  }

  // Close old dispatchers gracefully
  for (const old of cachedEntries) {
    void old.dispatcher.close().catch(() => undefined);
  }

  const candidates: Array<{ url: string; label: string }> = [];
  const seen = new Set<string>();
  let ignoredPlaceholders = 0;
  let ignoredInvalid = 0;
  let jsonInvalid = false;

  const pushCandidate = (url: string, label: string) => {
    const trimmed = stripWrappingQuotes(url);
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push({ url: trimmed, label });
  };

  if (primary) {
    const parts = primary.includes(',') ? primary.split(',') : [primary];
    parts.slice(0, 10).forEach((part, idx) => {
      pushCandidate(part, idx === 0 ? 'الرئيسي' : `بديل ${idx}`);
    });
  }

  if (listRaw) {
    try {
      const parsed = JSON.parse(listRaw) as unknown;
      if (Array.isArray(parsed)) {
        parsed.slice(0, 20).forEach((item, idx) => {
          if (typeof item === 'string') {
            pushCandidate(item, `بديل ${idx + 1}`);
          } else if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>;
            if (typeof rec.url === 'string') {
              const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : `بديل ${idx + 1}`;
              pushCandidate(rec.url, label);
            }
          }
        });
      } else {
        jsonInvalid = true;
      }
    } catch {
      jsonInvalid = true;
      if (!warnedInvalid) {
        warnedInvalid = true;
        console.warn('[proxy] OUTBOUND_PROXIES_JSON is not valid JSON; ignoring list.');
      }
    }
  }

  const nextEntries: ProxyEntry[] = [];
  for (const cand of candidates) {
    const parsed = parseSingleProxy(cand.url, cand.label, nextEntries.length);
    if (parsed.ok) {
      nextEntries.push(parsed.entry);
    } else if (parsed.reason === 'placeholder') {
      ignoredPlaceholders += 1;
      console.warn(`[proxy] Ignored placeholder proxy entry (${cand.label}).`);
    } else if (parsed.reason === 'invalid') {
      ignoredInvalid += 1;
      if (!warnedInvalid) {
        warnedInvalid = true;
        console.warn(`[proxy] Ignored invalid outbound proxy entry (${cand.label}).`);
      }
    }
  }

  const totalIgnored = ignoredPlaceholders + ignoredInvalid + (jsonInvalid ? 1 : 0);
  let warning: string | null = null;
  if (ignoredPlaceholders > 0) {
    warning =
      'تم تجاهل رابط بروكسي تجريبي/افتراضي (مثل proxy.example.com) داخل متغيرات البيئة حتى لا يتعطل البحث. يعمل الخادم الآن عبر اتصاله المباشر؛ احذف OUTBOUND_PROXY_URL أو استبدله برابط بروكسي حقيقي شغّال.';
  } else if (ignoredInvalid > 0 || jsonInvalid) {
    warning =
      'تم تجاهل إعداد بروكسي غير صالح الصيغة داخل متغيرات البيئة. تأكد من حذف OUTBOUND_PROXY_URL / OUTBOUND_PROXIES_JSON أو كتابته بصيغة صحيحة (مثل socks5h://user:pass@ip:port).';
  }

  cachedSignature = sig;
  cachedEntries = nextEntries;
  cachedIgnoredCount = totalIgnored;
  cachedConfigWarning = warning;

  return cachedEntries;
}

export function hasOutboundProxyConfigured(): boolean {
  return loadProxyPool().length > 0;
}

export function getProxyConfigWarning(): string | null {
  loadProxyPool();
  return cachedConfigWarning;
}

export function getHealthyProxy(excludeIds?: Set<number>): ProxyEntry | null {
  const pool = loadProxyPool();
  if (pool.length === 0) return null;
  const now = Date.now();
  return pool.find((p) => p.failedUntil <= now && (!excludeIds || !excludeIds.has(p.id))) ?? null;
}

export function areAllProxiesInCooldown(): boolean {
  const pool = loadProxyPool();
  if (pool.length === 0) return false;
  const now = Date.now();
  return pool.every((p) => p.failedUntil > now);
}

export function getActiveProxy(excludeIds?: Set<number>, options?: { skipCooldown?: boolean }): ProxyEntry | null {
  const pool = loadProxyPool();
  if (pool.length === 0) return null;

  const candidates = excludeIds ? pool.filter((p) => !excludeIds.has(p.id)) : pool;
  if (candidates.length === 0) return null;

  if (options?.skipCooldown) {
    return candidates[0];
  }

  const now = Date.now();
  const healthy = candidates.find((p) => p.failedUntil <= now);
  if (healthy) return healthy;

  // All candidates are in cooldown: pick the one whose cooldown expires earliest
  return [...candidates].sort((a, b) => a.failedUntil - b.failedUntil)[0];
}

export function getProxyPoolCount(): number {
  return loadProxyPool().length;
}

export function markProxyFailure(entry: ProxyEntry, reason: ProxyFailureReason = 'network-error'): void {
  entry.failureCount += 1;
  entry.failedUntil = Date.now() + COOLDOWN_MS;
  entry.lastFailureReason = reason;
  entry.lastFailureAt = Date.now();
}

export function markProxySuccess(entry: ProxyEntry): void {
  entry.failureCount = 0;
  entry.failedUntil = 0;
  entry.lastFailureReason = null;
}

export function getActiveYtDlpProxyUrl(): string | null {
  const active = getActiveProxy();
  return active ? active.rawUrl : null;
}

export function recordProxyProbe(result: {
  ok: boolean;
  latencyMs: number;
  viaProxy: boolean;
  label: string | null;
}): void {
  lastProbe = {
    ...result,
    checkedAt: Date.now(),
  };
}

export interface PrivacyRuntimeStatus {
  privacyModeDefault: boolean;
  allowDirectFallback: boolean;
  proxyStrict: boolean;
  envFileLoaded: boolean;
  proxyConfigured: boolean;
  proxyCount: number;
  proxyProtocols: string[];
  activeProxyLabel: string | null;
  healthyProxyCount: number;
  ignoredProxyCount: number;
  proxyConfigWarning: string | null;
  lastFailureReason: ProxyFailureReason | null;
  lastFailureAt: number | null;
  lastProbe: {
    ok: boolean;
    checkedAt: number;
    latencyMs: number;
    viaProxy: boolean;
    label: string | null;
  } | null;
}

/**
 * Safe read-only status summary. Never exposes proxy host, port, username, or password.
 */
export function getPrivacyRuntimeStatus(): PrivacyRuntimeStatus {
  const pool = loadProxyPool();
  const now = Date.now();
  const active = getActiveProxy();
  const protocols = [...new Set(pool.map((p) => p.protocol))];
  let latestFailure: ProxyEntry | null = null;
  for (const entry of pool) {
    if (entry.lastFailureAt && (!latestFailure?.lastFailureAt || entry.lastFailureAt > latestFailure.lastFailureAt)) {
      latestFailure = entry;
    }
  }
  return {
    privacyModeDefault: getPrivacyModeDefault(),
    allowDirectFallback: getAllowDirectFallback(),
    proxyStrict: getProxyStrict(),
    envFileLoaded: isEnvFilePresent(),
    proxyConfigured: pool.length > 0,
    proxyCount: pool.length,
    proxyProtocols: protocols,
    activeProxyLabel: active ? active.label : null,
    healthyProxyCount: pool.filter((p) => p.failedUntil <= now).length,
    ignoredProxyCount: cachedIgnoredCount,
    proxyConfigWarning: cachedConfigWarning,
    lastFailureReason: latestFailure && latestFailure.failedUntil > now ? latestFailure.lastFailureReason : null,
    lastFailureAt: latestFailure && latestFailure.failedUntil > now ? latestFailure.lastFailureAt : null,
    lastProbe,
  };
}

export function maskIpAddress(ip: string): string {
  const trimmed = ip.trim();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(trimmed)) {
    const parts = trimmed.split('.');
    return `${parts[0]}.${parts[1]}.${parts[2]}.*`;
  }
  if (trimmed.includes(':')) {
    const parts = trimmed.split(':').filter(Boolean);
    return parts.length >= 2 ? `${parts[0]}:${parts[1]}:*:*` : '****';
  }
  return 'hidden';
}

// Initialize pool early on boot to surface config warnings cleanly
loadProxyPool();
