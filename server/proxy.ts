import { ProxyAgent } from 'undici';
import type { Dispatcher } from 'undici';
import { socksDispatcher } from 'fetch-socks';
import {
  getAccessCode,
  getAllowDirectFallback,
  getAllowedTelegramIds,
  getPrivacyModeDefault,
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

const COOLDOWN_MS = 60_000;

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
}

let cachedSignature: string | null = null;
let cachedEntries: ProxyEntry[] = [];
let warnedInvalid = false;
let warnedOpenProxy = false;
let lastProbe: {
  ok: boolean;
  checkedAt: number;
  latencyMs: number;
  viaProxy: boolean;
  label: string | null;
} | null = null;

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
  const accessCode = process.env.APP_ACCESS_CODE?.trim();
  if (accessCode && accessCode.length >= 4) {
    out = out.split(accessCode).join('***');
  }
  return out;
}

function buildDispatcher(parsed: URL, port: number): Dispatcher {
  const proto = parsed.protocol.toLowerCase();
  if (proto === 'http:' || proto === 'https:') {
    return new ProxyAgent({
      uri: parsed.toString(),
      connectTimeout: 10_000,
    });
  }
  const type = proto === 'socks4:' || proto === 'socks4a:' ? 4 : 5;
  const userId = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  return socksDispatcher(
    {
      type,
      host: parsed.hostname,
      port,
      ...(userId ? { userId } : {}),
      ...(password ? { password } : {}),
    },
    {
      connect: { timeout: 10_000 },
    }
  );
}

function parseSingleProxy(rawUrl: string, fallbackLabel: string, id: number): ProxyEntry | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const proto = parsed.protocol.toLowerCase();
  if (!SUPPORTED_PROXY_PROTOCOLS.has(proto)) return null;
  if (!parsed.hostname) return null;

  const defaultPort = proto === 'https:' ? 443 : proto === 'http:' ? 8080 : 1080;
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  const dispatcher = buildDispatcher(parsed, port);
  return {
    id,
    label: fallbackLabel.trim().slice(0, 32) || `Proxy #${id + 1}`,
    protocol: proto.replace(':', ''),
    rawUrl: parsed.toString(),
    redactedUrl: redactProxyUrl(parsed.toString()),
    host: parsed.hostname,
    port,
    username,
    password,
    dispatcher,
    failedUntil: 0,
    failureCount: 0,
  };
}

function loadProxyPool(): ProxyEntry[] {
  const primary = process.env.OUTBOUND_PROXY_URL?.trim() || '';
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

  const pushCandidate = (url: string, label: string) => {
    const trimmed = url.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push({ url: trimmed, label });
  };

  if (primary) {
    pushCandidate(primary, 'الرئيسي');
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
      }
    } catch {
      if (!warnedInvalid) {
        warnedInvalid = true;
        console.warn('[proxy] OUTBOUND_PROXIES_JSON is not valid JSON; ignoring list.');
      }
    }
  }

  const nextEntries: ProxyEntry[] = [];
  for (const cand of candidates) {
    const entry = parseSingleProxy(cand.url, cand.label, nextEntries.length);
    if (entry) {
      nextEntries.push(entry);
    } else if (!warnedInvalid) {
      warnedInvalid = true;
      console.warn(`[proxy] Ignored invalid outbound proxy entry (${cand.label}).`);
    }
  }

  cachedSignature = sig;
  cachedEntries = nextEntries;

  if (nextEntries.length > 0 && !warnedOpenProxy) {
    const hasAccessCode = getAccessCode() !== null;
    const hasAllowedTg = getAllowedTelegramIds().size > 0;
    if (!hasAccessCode && !hasAllowedTg) {
      warnedOpenProxy = true;
      console.warn(
        '[security] OUTBOUND_PROXY_URL is configured without APP_ACCESS_CODE or ALLOWED_TELEGRAM_IDS. Set at least one in .env / Secrets to prevent open-proxy abuse.'
      );
    }
  }

  return cachedEntries;
}

export function hasOutboundProxyConfigured(): boolean {
  return loadProxyPool().length > 0;
}

export function getActiveProxy(excludeIds?: Set<number>): ProxyEntry | null {
  const pool = loadProxyPool();
  if (pool.length === 0) return null;

  const now = Date.now();
  const candidates = excludeIds ? pool.filter((p) => !excludeIds.has(p.id)) : pool;
  if (candidates.length === 0) return null;

  const healthy = candidates.find((p) => p.failedUntil <= now);
  if (healthy) return healthy;

  // All candidates are in cooldown: pick the one whose cooldown expires earliest
  return [...candidates].sort((a, b) => a.failedUntil - b.failedUntil)[0];
}

export function getProxyPoolCount(): number {
  return loadProxyPool().length;
}

export function markProxyFailure(entry: ProxyEntry): void {
  entry.failureCount += 1;
  entry.failedUntil = Date.now() + COOLDOWN_MS;
}

export function markProxySuccess(entry: ProxyEntry): void {
  entry.failureCount = 0;
  entry.failedUntil = 0;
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
  envFileLoaded: boolean;
  proxyConfigured: boolean;
  proxyCount: number;
  proxyProtocols: string[];
  activeProxyLabel: string | null;
  healthyProxyCount: number;
  accessCodeEnabled: boolean;
  allowedTelegramCount: number;
  lastProbe: {
    ok: boolean;
    checkedAt: number;
    latencyMs: number;
    viaProxy: boolean;
    label: string | null;
  } | null;
}

/**
 * Safe read-only status summary. Never exposes proxy host, port, username, password, or access codes.
 */
export function getPrivacyRuntimeStatus(): PrivacyRuntimeStatus {
  const pool = loadProxyPool();
  const now = Date.now();
  const active = getActiveProxy();
  const protocols = [...new Set(pool.map((p) => p.protocol))];
  return {
    privacyModeDefault: getPrivacyModeDefault(),
    allowDirectFallback: getAllowDirectFallback(),
    envFileLoaded: isEnvFilePresent(),
    proxyConfigured: pool.length > 0,
    proxyCount: pool.length,
    proxyProtocols: protocols,
    activeProxyLabel: active ? active.label : null,
    healthyProxyCount: pool.filter((p) => p.failedUntil <= now).length,
    accessCodeEnabled: getAccessCode() !== null,
    allowedTelegramCount: getAllowedTelegramIds().size,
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
